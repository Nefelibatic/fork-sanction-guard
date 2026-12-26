/* ForkSanctionGuard — 判定核心：上游可达性 / 停更 / 文件清空 三项判定。
 * 挂在 window.FSG 上，供 content script 调用；无 UI 依赖。
 * 判定顺序与题面一致：stale（停更）→ stub（文件被清空）→ unreachable（404/451）。
 */
(function (global) {
  'use strict';

  const GH = 'https://github.com';
  const API = 'https://api.github.com';
  const CACHE_PREFIX = 'fsg:v1:';
  const DAY = 86400000;

  const DEFAULTS = {
    staleDays: 365,
    stubMaxFiles: 3,
    cacheTtlMs: 600000,
    token: '',
    scanListPage: true,
    scanDelayMs: 700,
    syncDelayMs: 1200,
  };

  // API 全局最小请求间隔（毫秒）：所有 apiGet 串行排队，避免瞬间并发触发二级限流
  const API_MIN_INTERVAL_MS = 400;
  let apiQueue = Promise.resolve();
  let lastApiAt = 0;

  function apiThrottle() {
    const run = () => new Promise((resolve) => {
      const wait = API_MIN_INTERVAL_MS - (Date.now() - lastApiAt);
      const go = () => { lastApiAt = Date.now(); resolve(); };
      if (wait > 0) setTimeout(go, wait); else go();
    });
    const p = apiQueue.then(run, run);
    apiQueue = p.catch(() => {});
    return p;
  }

  // 声明类文本文件：README / LICENSE / NOTICE / COPYING / DISCLAIMER / 声明 ...
  const DECLARATION_PREFIX = /^(?:readme|license|licence|licensing|copying|copyright|notice|disclaimer|legal|trademark|security|code[_-]?of[_-]?conduct|contributing|changelog|声明|说明|法律|商标|许可|免责|版权)/i;
  const DECLARATION_EXT = /^(?:md|markdown|txt|rst|adoc|org|html?)$/i;

  // 仅当 HTTP 403/451 时用于识别“被封禁”页面
  const BLOCKED_PAGE_RE = /(repository\s+access\s+blocked|has\s+been\s+disabled|unavailable\s+for\s+legal\s+reasons|government\s+restrictions?|dmca|takedown|access\s+to\s+this\s+repository\s+has\s+been\s+blocked)/i;

  const RESERVED_FIRST = new Set([
    'settings', 'notifications', 'explore', 'marketplace', 'pulls', 'issues', 'sponsors',
    'login', 'signup', 'logout', 'join', 'new', 'organizations', 'topics', 'collections',
    'codespaces', 'search', 'orgs', 'users', 'features', 'enterprise', 'pricing', 'about',
    'security', 'site', 'contact', 'trending', 'apps', 'templates', 'readme', 'dashboard',
    'account', 'gists', 'stars', 'watching', 'customer-stories', 'events', 'home', 'team',
    'solutions', 'resources', 'premium-support', 'nonprofit', 'education', 'mobile',
    'open-source', 'github', 'copilot', 'models', 'audit', 'sessions', 'codespaces',
  ]);

  /* ---------- 配置 / 缓存 ---------- */

  function readConfig() {
    return new Promise((resolve) => {
      let raw = {};
      try {
        chrome.storage.sync.get(DEFAULTS, (v) => {
          raw = v || {};
          resolve(normalizeConfig(raw));
        });
      } catch (e) {
        resolve(normalizeConfig(DEFAULTS));
      }
    });
  }

  function normalizeConfig(raw) {
    const cfg = Object.assign({}, DEFAULTS, raw || {});
    cfg.staleDays = Number(cfg.staleDays) > 0 ? Number(cfg.staleDays) : DEFAULTS.staleDays;
    cfg.stubMaxFiles = Number(cfg.stubMaxFiles) >= 0 ? Number(cfg.stubMaxFiles) : DEFAULTS.stubMaxFiles;
    cfg.cacheTtlMs = Number(cfg.cacheTtlMs) > 0 ? Number(cfg.cacheTtlMs) : DEFAULTS.cacheTtlMs;
    cfg.token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
    cfg.scanDelayMs = Number(cfg.scanDelayMs) >= 0 ? Number(cfg.scanDelayMs) : DEFAULTS.scanDelayMs;
    cfg.syncDelayMs = Number(cfg.syncDelayMs) >= 0 ? Number(cfg.syncDelayMs) : DEFAULTS.syncDelayMs;
    return cfg;
  }

  function cacheKey(full, cfg) {
    return `${CACHE_PREFIX}${full.toLowerCase()}:${cfg.staleDays}:${cfg.stubMaxFiles}`;
  }

  function readCache(full, cfg) {
    try {
      const raw = sessionStorage.getItem(cacheKey(full, cfg));
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || !o.generatedAt) return null;
      if (Date.now() - o.generatedAt > cfg.cacheTtlMs) return null;
      return o;
    } catch (_) {
      return null;
    }
  }

  function writeCache(full, cfg, report) {
    try {
      sessionStorage.setItem(cacheKey(full, cfg), JSON.stringify(report));
    } catch (_) { /* 忽略配额错误 */ }
  }

  /* ---------- 网络 ---------- */

  const RATE_KEY = CACHE_PREFIX + 'ratelimit-until';

  function apiRateExhausted() {
    try {
      const until = Number(sessionStorage.getItem(RATE_KEY) || 0);
      return until > Date.now();
    } catch (_) {
      return false;
    }
  }

  function markApiRateExhausted() {
    try {
      sessionStorage.setItem(RATE_KEY, String(Date.now() + 15 * 60 * 1000));
    } catch (_) { /* ignore */ }
  }

  function apiHeaders(token) {
    const h = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }

  async function apiGet(path, token) {
    if (!token && apiRateExhausted()) {
      return { status: 0, data: null, remaining: '0', skipped: true, error: 'anonymous rate limit exhausted (cached)' };
    }
    await apiThrottle();
    try {
      const res = await fetch(API + path, {
        headers: apiHeaders(token),
        credentials: 'omit',
        cache: 'no-store',
      });
      let data = null;
      try { data = await res.json(); } catch (_) { data = null; }
      const remaining = res.headers.get('x-ratelimit-remaining');
      const msg = (data && data.message) || '';
      // 匿名限额快用尽时提前进入保守模式，剩余仓库改走页面 / Atom 回退而不是继续撞 403
      if (!token && remaining !== null && remaining !== '' && Number(remaining) <= 2) {
        markApiRateExhausted();
      }
      if (!token && (res.status === 403 || res.status === 429) && /rate limit/i.test(msg)) {
        markApiRateExhausted();
      }
      return {
        status: res.status,
        data,
        remaining,
      };
    } catch (err) {
      return { status: 0, data: null, error: String(err) };
    }
  }

  // 同源抓上游仓库页：带会话 cookie，可拿到 404 / 451 / 封禁页
  async function fetchUpstreamPage(full) {
    try {
      const res = await fetch(`${GH}/${full}`, {
        credentials: 'include',
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml' },
        cache: 'no-store',
      });
      let text = '';
      if (res.status === 200 || res.status === 403 || res.status === 451) {
        text = await res.text();
      }
      return { status: res.status, url: res.url || `${GH}/${full}`, text };
    } catch (err) {
      return { status: 0, url: `${GH}/${full}`, text: '', error: String(err) };
    }
  }

  /* ---------- 页面解析 ---------- */

  function parseEmbeddedPayload(doc) {
    const scripts = doc.querySelectorAll('script[type="application/json"]');
    for (const s of scripts) {
      const raw = s.textContent || '';
      if (raw.length < 50 || raw.indexOf('"payload"') === -1) continue;
      let json = null;
      try { json = JSON.parse(raw); } catch (_) { continue; }
      const p = json && json.payload;
      if (!p) continue;
      // 2024+ React 仓库页：payload.codeViewRepoRoute / payload.codeViewLayoutRoute
      if (p.codeViewRepoRoute && p.codeViewLayoutRoute) {
        const layout = p.codeViewLayoutRoute;
        const route = p.codeViewRepoRoute;
        const repo = layout.repo || null;
        const parentRepo = (p.sidebarAbout && p.sidebarAbout.repo && p.sidebarAbout.repo.parentRepo) || null;
        return {
          repo: repo ? {
            name: repo.name,
            owner: repo.ownerLogin,
            ownerLogin: repo.ownerLogin,
            defaultBranch: repo.defaultBranch,
            isFork: !!repo.isFork,
            isEmpty: !!repo.isEmpty,
            isArchived: !!repo.isArchived,
            private: !!repo.private,
            parentRepo,
          } : null,
          tree: route.tree || null,
          refInfo: route.refInfo || layout.refInfo || null,
          csrf: p.csrf_tokens || null,
          currentUser: layout.currentUser || null,
        };
      }
      // 旧版仓库页：payload.repo / payload.tree
      if (p.repo) return p;
    }
    return null;
  }

  function treeFromPayload(payload) {
    const tree = payload && payload.tree;
    if (!tree || !Array.isArray(tree.items)) return null;
    const items = tree.items.map((i) => ({
      name: i.name,
      path: i.path || i.name,
      type: (i.contentType === 'directory' || i.type === 'tree') ? 'dir' : 'file',
    }));
    const total = typeof tree.totalCount === 'number' ? tree.totalCount : items.length;
    return {
      showMore: !!tree.showMore || total > items.length,
      totalCount: total,
      items,
    };
  }

  function latestCommitFromDoc(doc) {
    const els = doc.querySelectorAll('relative-time[datetime], time[datetime], time-ago[datetime]');
    let max = 0;
    for (const el of els) {
      const t = Date.parse(el.getAttribute('datetime') || '');
      if (Number.isFinite(t) && t > max) max = t;
    }
    return max ? new Date(max) : null;
  }

  /* ---------- commits Atom 源：HTML 页面不渲染时间时的可靠回退 ---------- */

  function parseAtom(text) {
    const entries = String(text || '').match(/<entry\b[\s\S]*?<\/entry>/g) || [];
    let last = 0;
    let sha = null;
    let title = '';
    for (const e of entries) {
      const um = e.match(/<updated>\s*([^<]+?)\s*<\/updated>/);
      if (um) {
        const t = Date.parse(um[1]);
        if (Number.isFinite(t) && t > last) last = t;
      }
    }
    if (entries.length) {
      const first = entries[0];
      const idm = first.match(/Grit::Commit\/([0-9a-f]{7,40})/i) || first.match(/\/commit\/([0-9a-f]{7,40})/i);
      if (idm) sha = idm[1];
      const tm = first.match(/<title>\s*([\s\S]*?)\s*<\/title>/);
      if (tm) title = tm[1].replace(/\s+/g, ' ').trim();
    }
    return { lastCommitAt: last ? new Date(last) : null, latestSha: sha, latestTitle: title, entryCount: entries.length };
  }

  async function fetchCommitsAtom(full, branch) {
    const url = `${GH}/${full}/commits/${encodeURIComponent(branch || 'HEAD')}.atom`;
    try {
      const res = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/atom+xml,application/xml,text/xml' },
      });
      if (res.status !== 200) return { status: res.status, url, lastCommitAt: null, latestSha: null, latestTitle: '', entryCount: 0 };
      const text = await res.text();
      const parsed = parseAtom(text);
      return Object.assign({ status: 200, url }, parsed);
    } catch (err) {
      return { status: 0, url, lastCommitAt: null, latestSha: null, latestTitle: '', entryCount: 0, error: String(err) };
    }
  }

  function isDeclarationName(name) {
    const base = String(name || '').split('/').pop();
    if (!DECLARATION_PREFIX.test(base)) return false;
    const dot = base.lastIndexOf('.');
    if (dot === -1) return true;
    return DECLARATION_EXT.test(base.slice(dot + 1));
  }

  function upstreamFromDom(currentFull) {
    const links = document.querySelectorAll('a[href]');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/^\/([^/]+)\/([^/?#]+)\/?$/);
      if (!m) continue;
      const full = `${m[1]}/${m[2]}`;
      if (full.toLowerCase() === String(currentFull).toLowerCase()) continue;
      const parent = a.parentElement;
      const parentText = parent ? (parent.textContent || '') : '';
      if (parentText.length > 160) continue;
      if (/forked from/i.test(parentText)) {
        return { owner: m[1], repo: m[2], full };
      }
    }
    return null;
  }

  /* ---------- 上下文识别：当前仓库是不是 fork，上游是谁 ---------- */

  async function detectContext(owner, repo, cfg) {
    const current = `${owner}/${repo}`;
    const ctx = { isFork: false, upstream: null, via: null, note: '' };

    // 1) API：/repos/{owner}/{repo} 的 fork / parent 字段最准
    const res = await apiGet(`/repos/${current}`, cfg.token);
    if (res.status === 200 && res.data) {
      if (res.data.fork) {
        ctx.isFork = true;
        if (res.data.parent && res.data.parent.full_name) {
          const [o, r] = res.data.parent.full_name.split('/');
          ctx.upstream = { owner: o, repo: r, full: `${o}/${r}` };
          ctx.via = 'api-parent';
        } else {
          ctx.note = 'API 显示这是 fork，但 parent 为空（上游可能已被删除）';
        }
        return ctx;
      }
      ctx.isFork = false;
      ctx.via = 'api';
      return ctx;
    }
    if (res.status === 403 || res.status === 429) {
      ctx.note = 'GitHub API 限流，改用页面信息判断';
    }

    // 2) 页面内嵌 JSON（React 仓库页）：sidebarAbout.repo.parentRepo 最准
    try {
      const embedded = parseEmbeddedPayload(document);
      const pr = embedded && embedded.repo && embedded.repo.parentRepo;
      if (embedded && embedded.repo && embedded.repo.isFork && pr && pr.ownerLogin && pr.name) {
        ctx.isFork = true;
        ctx.upstream = { owner: pr.ownerLogin, repo: pr.name, full: `${pr.ownerLogin}/${pr.name}` };
        ctx.via = 'embedded';
        return ctx;
      }
      if (embedded && embedded.repo && embedded.repo.isFork === false) {
        ctx.isFork = false;
        ctx.via = 'embedded';
        return ctx;
      }
    } catch (_) { /* 继续回退 */ }

    // 3) 页面 meta：octolytics-dimension-repository_network_root_nwo
    const forkMeta = document.querySelector('meta[name="octolytics-dimension-repository_is_fork"]');
    const rootMeta = document.querySelector('meta[name="octolytics-dimension-repository_network_root_nwo"]');
    const isForkMeta = !!(forkMeta && forkMeta.content === 'true');
    const root = rootMeta && rootMeta.content;
    if (isForkMeta && root && root.toLowerCase() !== current.toLowerCase()) {
      const [o, r] = root.split('/');
      ctx.isFork = true;
      ctx.upstream = { owner: o, repo: r, full: `${o}/${r}` };
      ctx.via = 'meta';
      return ctx;
    }

    // 4) 页面 DOM："forked from owner/repo"（含 data-testid="fork-parent"）
    const domUp = upstreamFromDom(current);
    if (domUp) {
      ctx.isFork = true;
      ctx.upstream = domUp;
      ctx.via = 'dom';
      return ctx;
    }

    if (isForkMeta) {
      ctx.isFork = true;
      ctx.via = 'meta';
    }
    return ctx;
  }

  /* ---------- 三项判定 ---------- */

  function fmtDate(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  async function judgeUpstream(upstream, cfg, fork, opts) {
    const full = `${upstream.owner}/${upstream.repo}`;
    const force = !!(opts && opts.force);

    if (!force) {
      const cached = readCache(full, cfg);
      if (cached) return cached;
    }

    const report = {
      upstream: { owner: upstream.owner, repo: upstream.repo, full, url: `${GH}/${full}` },
      fork: fork || null,
      generatedAt: Date.now(),
      checks: [],
      status: 'normal',
      notes: [],
      rateLimited: false,
      sources: [],
    };

    // ---- 抓取：上游页面（同源） + GitHub API ----
    const page = await fetchUpstreamPage(full);
    let doc = null;
    let payload = null;
    if (page.status === 200 && page.text) {
      doc = new DOMParser().parseFromString(page.text, 'text/html');
      payload = parseEmbeddedPayload(doc);
      report.sources.push('html');
    }

    let repoApi = null;
    let commitsApi = null;
    let contentsApi = null;
    let contentsStatus = 0;

    const repoRes = await apiGet(`/repos/${full}`, cfg.token);
    const apiStatus = repoRes.status;
    const apiMsg = (repoRes.data && repoRes.data.message) || '';

    if (apiStatus === 200 && repoRes.data) {
      repoApi = repoRes.data;
      report.sources.push('api');
      const branch = encodeURIComponent(repoApi.default_branch || '');
      const [c, t] = await Promise.all([
        apiGet(`/repos/${full}/commits?per_page=1&sha=${branch}`, cfg.token),
        apiGet(`/repos/${full}/contents?ref=${branch}`, cfg.token),
      ]);
      if (c.status === 200 && Array.isArray(c.data)) commitsApi = c.data;
      if (t.status === 200 && Array.isArray(t.data)) contentsApi = t.data;
      contentsStatus = t.status;
      if ([c.status, t.status].includes(403) || [c.status, t.status].includes(429)) {
        report.rateLimited = true;
      }
    } else if (apiStatus === 403 || apiStatus === 429) {
      if (/rate limit/i.test(apiMsg)) report.rateLimited = true;
    }

    // commits Atom 源：页面不渲染时间元素时（2024+ React 仓库页）唯一可靠的回退
    const pageBranch = (payload && payload.refInfo && payload.refInfo.name) ||
      (repoApi && repoApi.default_branch) || 'HEAD';
    const needAtom = !(commitsApi && commitsApi[0]) && (page.status === 200 || apiStatus === 200);
    const atom = needAtom ? await fetchCommitsAtom(full, pageBranch) : null;
    if (atom && atom.status === 200) report.sources.push('atom');

    /* ---------- 判定 3：上游返回 404 / 451 ---------- */
    const unreachable = {
      id: 'unreachable',
      label: '上游返回 404 / 451',
      state: 'clear',
      reason: '',
      evidence: [],
    };

    let blockReason = '';
    if (page.status === 451) {
      blockReason = '上游页面返回 HTTP 451（因法律原因不可用）';
    } else if (page.status === 404) {
      blockReason = '上游页面返回 HTTP 404（仓库不存在或已不可见）';
    } else if (page.status === 410) {
      blockReason = '上游页面返回 HTTP 410（已永久移除）';
    } else if (page.status === 403 && BLOCKED_PAGE_RE.test(page.text || '')) {
      blockReason = '上游页面返回 HTTP 403 且页面提示访问被封锁';
    } else if (apiStatus === 451) {
      blockReason = 'GitHub API 返回 HTTP 451（因法律原因不可用）';
    } else if (apiStatus === 404 && page.status === 404) {
      blockReason = 'GitHub API 与仓库页面均返回 HTTP 404';
    } else if (apiStatus === 403 && /blocked|disabled|unavailable/i.test(apiMsg)) {
      blockReason = `GitHub API 403：${apiMsg}`;
    }

    if (blockReason) {
      unreachable.state = 'hit';
      unreachable.reason = blockReason;
      unreachable.evidence = [
        { label: `${full}（HTTP ${page.status || apiStatus}）`, url: `${GH}/${full}` },
      ];
    } else if (page.status === 200 || apiStatus === 200) {
      unreachable.state = 'clear';
      unreachable.reason = `上游可访问（页面 HTTP ${page.status || '-'}，API HTTP ${apiStatus || '-'}）`;
      unreachable.evidence = [{ label: full, url: `${GH}/${full}` }];
    } else {
      unreachable.state = 'unknown';
      unreachable.reason = `无法确认上游可达性（页面 HTTP ${page.status || '网络错误'}，API HTTP ${apiStatus || '网络错误'}）`;
      unreachable.evidence = [{ label: full, url: `${GH}/${full}` }];
    }

    /* ---------- 判定 1：上游长期无新提交 ---------- */
    const stale = {
      id: 'stale',
      label: '上游长期无新提交（停更）',
      state: 'unknown',
      reason: '',
      evidence: [],
    };

    let lastCommit = null;
    let lastSource = '';
    let latestSha = null;
    if (commitsApi && commitsApi[0]) {
      const c = commitsApi[0].commit || {};
      const iso = (c.committer && c.committer.date) || (c.author && c.author.date);
      if (iso) {
        lastCommit = new Date(iso);
        lastSource = 'api';
        latestSha = commitsApi[0].sha || null;
      }
    }
    if (!lastCommit && atom && atom.lastCommitAt) {
      lastCommit = atom.lastCommitAt;
      lastSource = 'atom';
      latestSha = atom.latestSha || null;
    }
    if (!lastCommit && doc) {
      const t = latestCommitFromDoc(doc);
      if (t) {
        lastCommit = t;
        lastSource = 'html';
      }
    }
    if (!lastCommit && repoApi && repoApi.pushed_at) {
      lastCommit = new Date(repoApi.pushed_at);
      lastSource = 'pushed_at';
    }

    if (lastCommit && Number.isFinite(lastCommit.getTime())) {
      const ageDays = Math.floor((Date.now() - lastCommit.getTime()) / DAY);
      const sha = latestSha;
      stale.ageDays = ageDays;
      stale.lastCommitAt = lastCommit.toISOString();
      stale.lastCommitSha = sha;
      if (ageDays >= cfg.staleDays) {
        stale.state = 'hit';
        stale.reason = `上游最后提交于 ${fmtDate(lastCommit)}，距今 ${ageDays} 天（阈值 ${cfg.staleDays} 天）`;
      } else {
        stale.state = 'clear';
        stale.reason = `上游最后提交于 ${fmtDate(lastCommit)}，距今 ${ageDays} 天（阈值 ${cfg.staleDays} 天）`;
      }
      if (lastSource === 'atom') stale.reason += '（时间取自 commits Atom 源）';
      if (lastSource === 'html') stale.reason += '（时间取自页面时间元素）';
      if (lastSource === 'pushed_at') stale.reason += '（时间取自仓库 pushed_at）';
      stale.evidence = [
        sha
          ? { label: `提交 ${sha.slice(0, 7)}`, url: `${GH}/${full}/commit/${sha}` }
          : { label: '提交历史', url: `${GH}/${full}/commits` },
        lastSource === 'atom'
          ? { label: 'commits Atom 源', url: atom.url }
          : { label: '提交历史', url: `${GH}/${full}/commits` },
      ];
    } else {
      stale.reason = '无法取得上游最后提交时间（API 限流或页面结构变化）';
      stale.evidence = [{ label: '提交历史', url: `${GH}/${full}/commits` }];
    }

    /* ---------- 判定 2：上游文件被清空，仅剩声明类文本文件 ---------- */
    const stub = {
      id: 'stub',
      label: '上游文件被清空（仅剩声明类文本文件）',
      state: 'unknown',
      reason: '',
      evidence: [],
    };

    let entries = null;
    let entrySource = '';
    if (contentsApi) {
      entries = contentsApi.map((e) => ({
        name: e.name,
        type: e.type === 'dir' ? 'dir' : 'file',
      }));
      entrySource = 'api';
    } else if (repoApi && repoApi.size === 0) {
      entries = [];
      entrySource = 'api-empty';
    } else if (payload) {
      const tree = treeFromPayload(payload);
      if (tree) {
        entries = tree.items;
        entrySource = tree.showMore ? 'html-truncated' : 'html';
      }
    }

    if (entries) {
      const files = entries.filter((e) => e.type === 'file');
      const dirs = entries.filter((e) => e.type === 'dir');
      const nonDecl = files.filter((f) => !isDeclarationName(f.name));
      stub.entries = {
        files: files.length,
        dirs: dirs.length,
        nonDeclaration: nonDecl.length,
        source: entrySource,
      };

      if (entrySource === 'html-truncated') {
        stub.state = 'clear';
        stub.reason = '上游顶层条目较多（页面已截断显示），不属于被清空状态';
      } else {
        const empty = entries.length === 0;
        const declOnly = dirs.length === 0 && files.length > 0 && files.length <= cfg.stubMaxFiles && nonDecl.length === 0;
        if (empty || declOnly) {
          stub.state = 'hit';
          stub.reason = empty
            ? '上游仓库顶层为空（没有任何文件或目录）'
            : `上游顶层仅剩 ${files.length} 个声明类文本文件：${files.map((f) => f.name).join('、')}（无目录、无代码文件）`;
        } else {
          stub.state = 'clear';
          stub.reason = `上游顶层含 ${files.length} 个文件、${dirs.length} 个目录` +
            (nonDecl.length ? `，其中 ${nonDecl.length} 个非声明类文件` : '');
        }
      }

      stub.evidence = [{ label: '上游文件列表', url: `${GH}/${full}` }];
      if (repoApi && typeof repoApi.size === 'number') {
        stub.evidence.push({ label: `仓库体积 ${repoApi.size} KB`, url: `${GH}/${full}` });
      }
      for (const f of files.slice(0, 5)) {
        stub.evidence.push({ label: f.name, url: `${GH}/${full}/blob/HEAD/${encodeURIComponent(f.name)}` });
      }
      if (entrySource === 'html' || entrySource === 'html-truncated') {
        stub.reason += '（依据页面内嵌文件树）';
      }
    } else {
      stub.reason = '无法取得上游顶层文件列表（API 限流或页面结构变化）';
      stub.evidence = [{ label: '上游文件列表', url: `${GH}/${full}` }];
    }

    report.checks = [stale, stub, unreachable];
    const hits = report.checks.filter((c) => c.state === 'hit');
    report.hitIds = hits.map((h) => h.id);
    // 三项任一命中 → 被制裁；只有三项都明确未命中才放行同步；有未知项 → 无法判定（不提供同步）
    report.status = hits.length
      ? 'sanctioned'
      : (report.checks.every((c) => c.state === 'clear') ? 'normal' : 'unknown');

    writeCache(full, cfg, report);
    return report;
  }

  /* ---------- 仓库列表页：读取已 fork 的仓库 ---------- */

  function parseRepoListHtml(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const out = [];
    const seen = new Set();
    const items = doc.querySelectorAll('li[itemprop="owns"], li.fork, li.source');
    for (const li of items) {
      const a = li.querySelector('a[itemprop="name codeRepository"]') ||
        li.querySelector('a[href]');
      if (!a) continue;
      const href = a.getAttribute('href') || '';
      const m = href.match(/^\/([^/]+)\/([^/?#]+)\/?$/);
      if (!m) continue;
      const full = `${m[1]}/${m[2]}`;
      if (seen.has(full)) continue;
      const isFork = li.classList.contains('fork') ||
        /(^|\s)fork(\s|$)/i.test(li.getAttribute('class') || '') ||
        !!li.querySelector('span[title*="forked" i]') ||
        /forked\s+from/i.test(li.textContent || '');
      if (!isFork) continue;
      // 上游链接：优先 a[href] 且文本形如 owner/repo，且在 "Forked from" 之后
      let up = null;
      const text = (li.textContent || '').replace(/\s+/g, ' ');
      const fm = text.match(/forked\s+from\s+([A-Za-z0-9_.-]+)\s*\/\s*([A-Za-z0-9_.-]+)/i);
      if (fm) {
        up = { owner: fm[1], repo: fm[2], full: `${fm[1]}/${fm[2]}` };
      } else {
        for (const x of li.querySelectorAll('a[href]')) {
          const xh = x.getAttribute('href') || '';
          const xm = xh.match(/^\/([^/]+)\/([^/?#]+)\/?$/);
          if (!xm) continue;
          const xf = `${xm[1]}/${xm[2]}`;
          if (xf.toLowerCase() === full.toLowerCase()) continue;
          up = { owner: xm[1], repo: xm[2], full: xf };
          break;
        }
      }
      if (!up) continue;
      seen.add(full);
      out.push({ owner: m[1], repo: m[2], full, upstream: up });
    }
    return out;
  }

  function parseRepoListHtmlPaging(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const next = doc.querySelector('a.next_page[rel="next"], a[rel="next"].next_page, a.next_page');
    let nextUrl = null;
    if (next) {
      const href = next.getAttribute('href') || '';
      if (href) nextUrl = href.startsWith('http') ? href : `${GH}${href}`;
    }
    return { nextUrl };
  }

  async function fetchUserReposPages(user, maxPages) {
    const out = [];
    const seen = new Set();
    const limit = Math.max(1, Math.min(50, maxPages || 20));
    let page = 1;
    let nextUrl = null;
    while (page <= limit) {
      const url = nextUrl || `${GH}/${encodeURIComponent(user)}?tab=repositories&page=${page}`;
      let html = '';
      let status = 0;
      try {
        const res = await fetch(url, {
          credentials: 'include',
          cache: 'no-store',
          headers: { Accept: 'text/html,application/xhtml+xml' },
        });
        status = res.status;
        if (status === 200) html = await res.text();
      } catch (_) { status = 0; }
      if (status !== 200 || !html) break;
      const rows = parseRepoListHtml(html);
      for (const r of rows) {
        if (seen.has(r.full.toLowerCase())) continue;
        seen.add(r.full.toLowerCase());
        out.push(r);
      }
      const paging = parseRepoListHtmlPaging(html);
      if (!paging.nextUrl) break;
      nextUrl = paging.nextUrl;
      page++;
    }
    return out;
  }

  async function listForkRepos(user, cfg) {
    // 1) 带 PAT 时用 REST API 一次拿全（分页 100/页，filter=owner 只要自己的）
    if (cfg && cfg.token) {
      const all = [];
      const seen = new Set();
      for (let page = 1; page <= 20; page++) {
        const r = await apiGet(`/user/repos?per_page=100&page=${page}&affiliation=owner&visibility=all`, cfg.token);
        if (r.status !== 200 || !Array.isArray(r.data)) break;
        for (const repo of r.data) {
          if (!repo || !repo.fork || !repo.parent || !repo.parent.full_name) continue;
          const full = repo.full_name;
          if (seen.has(full.toLowerCase())) continue;
          seen.add(full.toLowerCase());
          const [uo, ur] = repo.parent.full_name.split('/');
          all.push({
            owner: repo.owner.login,
            repo: repo.name,
            full,
            upstream: { owner: uo, repo: ur, full: `${uo}/${ur}` },
          });
        }
        if (r.data.length < 100) break;
      }
      if (all.length) return { repos: all, source: 'api' };
    }

    // 2) 匿名/无 token：抓账号仓库列表页全部分页（?tab=repositories&page=N）
    const repos = await fetchUserReposPages(user, 20);
    return { repos, source: 'html' };
  }

  function collectForkReposFromListPage() {
    const out = [];
    const seen = new Set();
    const anchors = document.querySelectorAll('a[itemprop="name codeRepository"]');
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/^\/([^/]+)\/([^/?#]+)\/?$/);
      if (!m) continue;
      const full = `${m[1]}/${m[2]}`;
      if (seen.has(full)) continue;
      let container = a.closest('li');
      if (!container) container = a.parentElement ? a.parentElement.parentElement : null;
      if (!container) continue;
      const text = (container.textContent || '').replace(/\s+/g, ' ');
      const fm = text.match(/forked\s+from\s+([A-Za-z0-9_.-]+)\s*\/\s*([A-Za-z0-9_.-]+)/i);
      if (!fm) continue;
      seen.add(full);
      out.push({
        owner: m[1],
        repo: m[2],
        full,
        upstream: { owner: fm[1], repo: fm[2], full: `${fm[1]}/${fm[2]}` },
      });
    }
    return out;
  }

  global.FSG = {
    DEFAULTS,
    RESERVED_FIRST,
    readConfig,
    detectContext,
    judgeUpstream,
    collectForkReposFromListPage,
    parseRepoListHtml,
    parseRepoListHtmlPaging,
    fetchUserReposPages,
    listForkRepos,
    parseAtom,
    upstreamFromDom,
    isDeclarationName,
    fmtDate,
  };
})(window);
