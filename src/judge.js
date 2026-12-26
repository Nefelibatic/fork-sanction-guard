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
  };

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

  function apiHeaders(token) {
    const h = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }

  async function apiGet(path, token) {
    try {
      const res = await fetch(API + path, {
        headers: apiHeaders(token),
        credentials: 'omit',
        cache: 'no-store',
      });
      let data = null;
      try { data = await res.json(); } catch (_) { data = null; }
      return {
        status: res.status,
        data,
        remaining: res.headers.get('x-ratelimit-remaining'),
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
      try {
        const json = JSON.parse(raw);
        if (json && json.payload && json.payload.repo) return json.payload;
      } catch (_) { /* 继续找下一个 */ }
    }
    return null;
  }

  function treeFromPayload(payload) {
    const tree = payload && payload.tree;
    if (!tree || !Array.isArray(tree.items)) return null;
    return {
      showMore: !!tree.showMore,
      items: tree.items.map((i) => ({
        name: i.name,
        path: i.path || i.name,
        type: (i.contentType === 'directory' || i.type === 'tree') ? 'dir' : 'file',
      })),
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

    // 2) 页面 meta：octolytics-dimension-repository_network_root_nwo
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

    // 3) 页面 DOM："forked from owner/repo"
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
        apiGet(`/repos/${full}/contents/?ref=${branch}`, cfg.token),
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
    if (commitsApi && commitsApi[0]) {
      const c = commitsApi[0].commit || {};
      const iso = (c.committer && c.committer.date) || (c.author && c.author.date);
      if (iso) {
        lastCommit = new Date(iso);
        lastSource = 'api';
      }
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
      const sha = commitsApi && commitsApi[0] ? commitsApi[0].sha : null;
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
      if (lastSource === 'html') stale.reason += '（时间取自页面时间元素）';
      if (lastSource === 'pushed_at') stale.reason += '（时间取自仓库 pushed_at）';
      stale.evidence = [
        sha
          ? { label: `提交 ${sha.slice(0, 7)}`, url: `${GH}/${full}/commit/${sha}` }
          : { label: '提交历史', url: `${GH}/${full}/commits` },
        { label: '提交历史', url: `${GH}/${full}/commits` },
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
    report.status = hits.length
      ? 'sanctioned'
      : (report.checks.every((c) => c.state === 'unknown') ? 'unknown' : 'normal');

    writeCache(full, cfg, report);
    return report;
  }

  /* ---------- 仓库列表页：读取已 fork 的仓库 ---------- */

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
    upstreamFromDom,
    isDeclarationName,
    fmtDate,
  };
})(window);
