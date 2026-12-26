/* ForkSanctionGuard — 内容脚本：面板 UI + 判定编排 + 触发同步。
 * 依赖 window.FSG（src/judge.js 先注入）。
 */
(function () {
  'use strict';
  if (window.top !== window.self) return;

  const FSG = window.FSG;
  if (!FSG) return;

  const HOST_ID = 'fsg-host';
  const RESERVED_FIRST = FSG.RESERVED_FIRST;

  let state = newState();
  let lastHref = '';
  let bootTimer = 0;

  function newState() {
    return {
      key: '',
      route: null,
      ctx: null,
      report: null,
      loading: false,
      error: '',
      syncing: false,
      syncNote: '',
      collapsed: false,
      list: [],
      listRunning: false,
      listDone: 0,
      listTotal: 0,
      listNote: '',
      listSource: '',
      autoSync: false,
      bulkRunning: false,
      bulkDone: 0,
      bulkTotal: 0,
      bulkNote: '',
      scanDelayMs: 0,
      syncDelayMs: 0,
    };
  }

  /* ---------- 工具 ---------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function isVisible(el) {
    if (!el || !el.getClientRects) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /* ---------- 路由 ---------- */

  function parseRoute() {
    const segs = location.pathname.split('/').filter(Boolean);
    const q = new URLSearchParams(location.search);
    if (segs.length === 1 && q.get('tab') === 'repositories') {
      return { kind: 'list', key: `list:${segs[0].toLowerCase()}`, user: segs[0] };
    }
    if (segs.length >= 2 && !RESERVED_FIRST.has(segs[0].toLowerCase())) {
      return { kind: 'repo', key: `repo:${segs[0].toLowerCase()}/${segs[1].toLowerCase()}`, owner: segs[0], repo: segs[1] };
    }
    return null;
  }

  function readAutoSyncFlag() {
    try {
      const q = new URLSearchParams(location.search);
      if (q.get('fsg_auto_sync') !== '1') return false;
      const k = 'fsg:autosync:' + location.pathname.toLowerCase();
      if (sessionStorage.getItem(k) === '1') return false;
      sessionStorage.setItem(k, '1');
      q.delete('fsg_auto_sync');
      const rest = q.toString();
      history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
      return true;
    } catch (_) {
      return false;
    }
  }

  /* ---------- Shadow DOM 宿主 ---------- */

  function ensureShadow() {
    let host = document.getElementById(HOST_ID);
    if (host && host.shadowRoot) return host.shadowRoot;
    host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL('src/panel.css');
    shadow.appendChild(link);
    const wrap = document.createElement('div');
    wrap.id = 'fsg-panel';
    shadow.appendChild(wrap);
    document.documentElement.appendChild(host);
    return shadow;
  }

  function render() {
    const shadow = ensureShadow();
    const host = document.getElementById(HOST_ID);
    const wrap = shadow.getElementById('fsg-panel');
    if (!wrap) return;
    host.dataset.collapsed = state.collapsed ? 'true' : 'false';
    wrap.innerHTML = panelHtml();
  }

  /* ---------- 渲染 ---------- */

  function panelHtml() {
    const head = `<div class="fsg-head">
      <span class="fsg-brand"><span class="fsg-logo"></span>ForkSanctionGuard</span>
      <span class="fsg-head-actions">
        <button class="fsg-icon-btn" data-act="refresh" title="重新判定">↻</button>
        <button class="fsg-icon-btn" data-act="settings" title="设置">⚙</button>
        <button class="fsg-icon-btn" data-act="collapse" title="${state.collapsed ? '展开' : '折叠'}">${state.collapsed ? '▸' : '▾'}</button>
      </span>
    </div>`;
    if (state.collapsed || !state.route) return head;
    const body = state.route.kind === 'repo' ? repoBody() : listBody();
    return head + `<div class="fsg-body">${body}</div>`;
  }

  function renderCheck(c) {
    const flag = c.state === 'hit' ? '命中' : c.state === 'clear' ? '未命中' : '未知';
    const ev = (c.evidence || [])
      .map((e) => `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.label)}</a>`)
      .join(' · ');
    return `<li class="fsg-check fsg-check--${c.state}">
      <div class="fsg-check-head">
        <span class="fsg-dot"></span>
        <span class="fsg-check-label">${esc(c.label)}</span>
        <span class="fsg-flag">${flag}</span>
      </div>
      <div class="fsg-check-reason">${esc(c.reason)}</div>
      ${ev ? `<div class="fsg-check-ev">证据：${ev}</div>` : ''}
    </li>`;
  }

  function repoBody() {
    if (state.loading) return `<div class="fsg-loading">正在判定上游状态…</div>`;
    if (state.error) {
      return `<div class="fsg-error">${esc(state.error)}</div>
        <div class="fsg-actions"><button class="fsg-btn" data-act="refresh">重试</button></div>`;
    }
    const r = state.report;
    if (!r) return `<div class="fsg-loading">…</div>`;

    const up = r.upstream;
    const badge = r.status === 'sanctioned'
      ? `<span class="fsg-badge fsg-badge--bad">被制裁 · 保留旧版本</span>`
      : r.status === 'normal'
        ? `<span class="fsg-badge fsg-badge--ok">正常 · 可同步</span>`
        : `<span class="fsg-badge fsg-badge--unknown">无法判定</span>`;

    let actions = '';
    if (r.status === 'sanctioned') {
      actions = `<div class="fsg-keep">已禁用同步 · 保留当前旧版本 fork</div>`;
    } else if (r.status === 'normal') {
      actions = `<button class="fsg-btn fsg-btn--primary" data-act="sync" ${state.syncing ? 'disabled' : ''}>${state.syncing ? '同步中…' : '一键同步 fork'}</button>`;
    } else {
      actions = `<div class="fsg-keep fsg-keep--muted">数据不足，未提供同步按钮</div>`;
    }

    return `
      <div class="fsg-row"><span class="fsg-k">当前 fork</span><span class="fsg-v">${esc(state.route.owner)}/${esc(state.route.repo)}</span></div>
      <div class="fsg-row"><span class="fsg-k">上游</span><span class="fsg-v"><a href="${esc(up.url)}" target="_blank" rel="noopener">${esc(up.full)}</a></span></div>
      <div class="fsg-status">${badge}${r.rateLimited ? '<span class="fsg-warn">API 限流，部分数据来自页面</span>' : ''}</div>
      <ul class="fsg-checks">${r.checks.map(renderCheck).join('')}</ul>
      <div class="fsg-actions">${actions}</div>
      ${state.syncNote ? `<div class="fsg-note">${esc(state.syncNote)}</div>` : ''}
      <div class="fsg-foot">判定时间 ${fmtTime(r.generatedAt)} · 点击 ↻ 重新判定</div>
    `;
  }

  function listBody() {
    const n = (fn) => state.list.filter(fn).length;
    const normalCount = n((x) => x.phase === 'done' && x.report && x.report.status === 'normal');
    const badCount = n((x) => x.phase === 'done' && x.report && x.report.status === 'sanctioned');
    const unknownCount = n((x) => x.phase === 'done' && x.report && x.report.status === 'unknown');
    const pct = state.listTotal ? Math.round((state.listDone / state.listTotal) * 100) : 0;
    const bpct = state.bulkTotal ? Math.round((state.bulkDone / state.bulkTotal) * 100) : 0;
    const head = `<div class="fsg-list-head">
      <span>已识别 <b>${state.list.length}</b> 个 fork</span>
      <span class="fsg-list-meta">${state.listRunning
        ? `判定中 ${state.listDone}/${state.listTotal}`
        : `正常 ${normalCount} · 被制裁 ${badCount} · 无法判定 ${unknownCount}`}</span>
    </div>
    ${state.listRunning ? `<div class="fsg-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div class="fsg-progress-bar" style="width:${pct}%"></div></div>
      <div class="fsg-progress-txt">逐个限速判定中 ${state.listDone}/${state.listTotal}（${pct}%）· 每仓间隔 ${state.scanDelayMs || 700}ms，避免触发 API 限流</div>` : ''}`;
    if (state.listRunning && !state.list.length) {
      return `<div class="fsg-loading">正在读取全部 fork 列表…</div>`;
    }
    if (!state.list.length) {
      return `<div class="fsg-empty">未读取到 fork 仓库。<br>请确认当前登录账号即仓库所有者，或打开你的仓库列表页：<code>github.com/&lt;你&gt;?tab=repositories</code> 再点 ↻。</div>`;
    }
    const toolbar = state.listRunning ? '' : `<div class="fsg-list-toolbar">
      <button class="fsg-btn fsg-btn--primary fsg-btn--sm" data-act="sync-all" ${state.bulkRunning || normalCount === 0 ? 'disabled' : ''}>${state.bulkRunning ? `同步中 ${state.bulkDone}/${state.bulkTotal}` : `一键同步全部可同步（${normalCount}）`}</button>
      <span class="fsg-list-hint">${state.bulkRunning ? '串行同步，每条间隔 ' + (state.syncDelayMs || 1200) + 'ms' : '只同步「正常 · 可同步」的行'}</span>
    </div>
    ${state.bulkRunning ? `<div class="fsg-progress fsg-progress--bulk" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${bpct}"><div class="fsg-progress-bar" style="width:${bpct}%"></div></div>
      <div class="fsg-progress-txt">批量同步 ${state.bulkDone}/${state.bulkTotal}（${bpct}%）${state.bulkNote ? ' · ' + esc(state.bulkNote) : ''}</div>` : ''}`;
    return head + toolbar + listRows() + (state.listNote ? `<div class="fsg-note">${esc(state.listNote)}</div>` : '');
  }

  function listEvidence(item) {
    const r = item.report;
    if (!r || !r.checks) return '';
    const want = r.status === 'sanctioned' ? r.hitIds : (r.status === 'normal' ? [] : r.checks.filter((c) => c.state === 'unknown').map((c) => c.id));
    return want.map((id) => {
      const c = r.checks.find((x) => x.id === id);
      if (!c) return '';
      const links = (c.evidence || []).slice(0, 3)
        .map((e) => `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.label)}</a>`)
        .join(' · ');
      return `<div class="fsg-list-ev"><b>${esc(c.label)}</b>：${esc(c.reason)}${links ? `<div class="fsg-list-ev-links">${links}</div>` : ''}</div>`;
    }).join('');
  }

  function listRows() {
    const rows = state.list.map((item, idx) => {
      let badge;
      let actions = '';
      if (item.phase === 'pending') badge = `<span class="fsg-badge fsg-badge--unknown">排队</span>`;
      else if (item.phase === 'running') badge = `<span class="fsg-badge fsg-badge--unknown">判定中…</span>`;
      else if (item.phase === 'error') badge = `<span class="fsg-badge fsg-badge--bad">失败</span>`;
      else {
        const r = item.report;
        if (r.status === 'sanctioned') {
          badge = `<span class="fsg-badge fsg-badge--bad">被制裁 · 保留旧版本</span>`;
          actions = `<span class="fsg-keep fsg-keep--inline">已禁用同步 · 保留旧版本</span>`;
        } else if (r.status === 'normal') {
          badge = `<span class="fsg-badge fsg-badge--ok">正常 · 可同步</span>`;
          actions = `<button class="fsg-btn fsg-btn--primary fsg-btn--sm" data-act="sync-row" data-idx="${idx}" ${item.syncing ? 'disabled' : ''}>${item.syncing ? '同步中…' : '一键同步'}</button>`;
        } else {
          badge = `<span class="fsg-badge fsg-badge--unknown">无法判定</span>`;
          actions = `<span class="fsg-keep fsg-keep--muted fsg-keep--inline">数据不足，不提供同步</span>`;
        }
      }
      return `<li class="fsg-list-row" data-idx="${idx}">
        <div class="fsg-list-main">
          <a class="fsg-list-repo" href="/${esc(item.full)}" target="_blank" rel="noopener">${esc(item.full)}</a>
          ${badge}
        </div>
        <div class="fsg-list-up">上游 <a href="/${esc(item.upstream.full)}" target="_blank" rel="noopener">${esc(item.upstream.full)}</a></div>
        ${listEvidence(item)}
        ${item.syncNote ? `<div class="fsg-note fsg-note--row">${esc(item.syncNote)}</div>` : ''}
        ${actions ? `<div class="fsg-list-actions">${actions}</div>` : ''}
      </li>`;
    }).join('');
    return `<ul class="fsg-list">${rows}</ul>`;
  }

  /* ---------- 判定编排 ---------- */

  async function runRepoAnalysis(force) {
    if (state.loading) return;
    const myKey = state.key;
    const route = state.route;
    state.loading = true;
    state.error = '';
    state.syncNote = '';
    render();

    try {
      const cfg = await FSG.readConfig();
      if (state.key !== myKey) return;
      const ctx = await FSG.detectContext(route.owner, route.repo, cfg);
      if (state.key !== myKey) return;
      state.ctx = ctx;

      if (!ctx.isFork) {
        state.error = '当前仓库不是 fork（或无法识别 fork 关系），无需判定。';
        state.loading = false;
        render();
        return;
      }
      if (!ctx.upstream) {
        state.error = '无法确定上游仓库' + (ctx.note ? '：' + ctx.note : '。');
        state.loading = false;
        render();
        return;
      }

      const report = await FSG.judgeUpstream(
        ctx.upstream,
        cfg,
        { owner: route.owner, repo: route.repo },
        { force: !!force }
      );
      if (state.key !== myKey) return;
      state.report = report;
    } catch (err) {
      if (state.key !== myKey) return;
      state.error = '判定失败：' + (err && err.message ? err.message : String(err));
    }
    state.loading = false;
    render();
  }

  async function runListScan() {
    const myKey = state.key;
    const cfg = await FSG.readConfig();
    if (state.key !== myKey) return;

    // 先显示当前页已能看到的 fork（即时反馈），再拉全量列表
    const domRepos = FSG.collectForkReposFromListPage();
    state.list = domRepos.map((r) => ({ ...r, report: null, phase: 'pending', syncing: false, syncNote: '' }));
    state.listDone = 0;
    state.listTotal = domRepos.length;
    state.listRunning = true;
    state.listNote = '正在读取全部 fork 列表…';
    render();

    let all = domRepos;
    let source = 'dom';
    try {
      const res = await FSG.listForkRepos(state.route.user, cfg);
      if (state.key !== myKey) return;
      if (res && res.repos && res.repos.length) {
        all = res.repos;
        source = res.source;
      }
    } catch (_) { /* 保留 DOM 结果 */ }
    state.listSource = source;
    state.list = all.map((r) => ({ ...r, report: null, phase: 'pending', syncing: false, syncNote: '' }));
    state.listTotal = all.length;
    state.listDone = 0;
    state.listNote = source === 'api' ? `来源：GitHub API 全量列表（${all.length} 个 fork）`
      : `来源：仓库列表页全部分页（${all.length} 个 fork）`;
    if (!all.length) {
      state.listRunning = false;
      render();
      return;
    }
    render();

    // 串行 + 间隔：每个仓库判定完停 scanDelayMs 再下一个，配合 judge.js 内的 API 节流，
    // 避免瞬间并发打爆匿名限额（60 次/小时）。
    state.scanDelayMs = cfg.scanDelayMs;
    for (const item of state.list) {
      if (state.key !== myKey) return;
      item.phase = 'running';
      render();
      try {
        item.report = await FSG.judgeUpstream(item.upstream, cfg, { owner: item.owner, repo: item.repo }, { force: false });
        item.phase = 'done';
      } catch (err) {
        item.phase = 'error';
        item.error = String(err);
      }
      state.listDone++;
      render();
      if (state.listDone < state.listTotal) await sleep(cfg.scanDelayMs);
    }
    if (state.key !== myKey) return;
    state.listRunning = false;
    render();
  }

  /* ---------- 同步 ---------- */

  function findSyncForkButton() {
    const nodes = document.querySelectorAll('button, a, [role="button"]');
    for (const el of nodes) {
      if (el.closest('#' + HOST_ID)) continue;
      const label = [el.getAttribute('aria-label'), el.textContent, el.getAttribute('data-testid')]
        .filter(Boolean).join(' ');
      if (!/sync\s+fork/i.test(label)) continue;
      if (!isVisible(el)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      return el;
    }
    return null;
  }

  function findConfirmButton() {
    const roots = [];
    const dlg = document.querySelector('dialog[open]');
    if (dlg) roots.push(dlg);
    for (const el of document.querySelectorAll('[role="dialog"], [aria-modal="true"], details[open]')) roots.push(el);
    if (!roots.length) roots.push(document);
    for (const root of roots) {
      for (const el of root.querySelectorAll('button, [role="button"]')) {
        const label = [el.textContent, el.getAttribute('aria-label')].filter(Boolean).join(' ');
        if (!/update\s+branch|discard\s+\d+\s+commit/i.test(label)) continue;
        if (!isVisible(el)) continue;
        return el;
      }
    }
    return null;
  }

  async function triggerNativeSync() {
    const btn = findSyncForkButton();
    if (!btn) return { ok: false, reason: 'no-native-button' };
    btn.click();
    await sleep(900);
    const confirm = findConfirmButton();
    if (confirm) {
      confirm.click();
      await sleep(400);
    }
    return { ok: true, how: 'native-ui', confirmed: !!confirm };
  }

  function readPageCsrf(owner, repo) {
    try {
      const embedded = FSG.parseEmbeddedPayload(document);
      const tokens = embedded && embedded.csrf;
      if (!tokens || typeof tokens !== 'object') return '';
      const want = `/${owner}/${repo}/branches`.toLowerCase();
      for (const key of Object.keys(tokens)) {
        if (key.toLowerCase() === want && tokens[key] && tokens[key].post) return String(tokens[key].post);
      }
      for (const key of Object.keys(tokens)) {
        if (key.toLowerCase().indexOf(`/${owner}/${repo}/`.toLowerCase()) === 0 && tokens[key] && tokens[key].post) {
          return String(tokens[key].post);
        }
      }
      for (const key of Object.keys(tokens)) {
        if (tokens[key] && tokens[key].post) return String(tokens[key].post);
      }
    } catch (_) { /* ignore */ }
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? String(meta.getAttribute('content') || '') : '';
  }

  function readPageBranch() {
    try {
      const embedded = FSG.parseEmbeddedPayload(document);
      if (embedded && embedded.refInfo && embedded.refInfo.name) return embedded.refInfo.name;
      if (embedded && embedded.repo && embedded.repo.defaultBranch) return embedded.repo.defaultBranch;
    } catch (_) { /* ignore */ }
    return '';
  }

  async function syncViaBackground(owner, repo) {
    const o = owner || state.route.owner;
    const r = repo || state.route.repo;
    const onRepoPage = (o === state.route.owner && r === state.route.repo && state.route.kind === 'repo');
    const csrf = onRepoPage ? readPageCsrf(o, r) : '';
    const branch = onRepoPage ? readPageBranch() : '';

    // 1) 网页同源接口：POST /{owner}/{repo}/merge-upstream（需要页面 CSRF，仅在仓库页可用）
    if (csrf) {
      try {
        const webResp = await chrome.runtime.sendMessage({
          type: 'fsg:sync-web', owner: o, repo: r, branch, csrf,
        });
        if (webResp && webResp.ok) return webResp;
        // 409/404/401 等明确业务结果直接返回，不再尝试别的路径
        if (webResp && (webResp.status === 409 || webResp.status === 404 || webResp.status === 401 || webResp.status === 403)) return webResp;
      } catch (_) { /* 继续 PAT */ }
    }

    // 2) PAT 路线：GitHub 官方 REST merge-upstream
    try {
      const apiResp = await chrome.runtime.sendMessage({
        type: 'fsg:sync', owner: o, repo: r, branch,
      });
      if (apiResp && apiResp.ok) return apiResp;
      if (apiResp && apiResp.reason && apiResp.reason !== 'no-token') return apiResp;
    } catch (_) { /* 继续 */ }

    // 3) 两条路都不通（列表页无 CSRF 且未配 PAT）
    return { ok: false, reason: 'need-tab' };
  }

  async function openSyncTab(owner, repo) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'fsg:open-sync-tab', owner, repo });
      return resp || { ok: false, reason: 'no-response' };
    } catch (err) {
      return { ok: false, reason: String(err) };
    }
  }

  function describeSync(result) {
    if (result && result.ok) {
      if (result.how === 'api') return `已通过 merge-upstream 接口同步分支 ${result.branch || ''}`.trim();
      if (result.how === 'web') return `已通过 GitHub 网页同步接口 merge-upstream 同步分支（HTTP ${result.status || 200}）`;
      if (result.how === 'tab') return '已打开该仓库页面，正在用页面内的原生 Sync fork 同步…';
      return '已触发 GitHub 原生 Sync fork（并确认 Update branch），页面会自动刷新分支状态';
    }
    const reason = result && result.reason ? result.reason : '未知错误';
    if (reason === 'need-tab') return '已打开该仓库页面，将在新标签页内触发原生 Sync fork。';
    if (reason === 'no-native-button') return '未找到原生 Sync fork 按钮（可能已是最新或页面结构变化），且未配置 PAT。可在设置页填入 PAT 后重试。';
    if (reason === 'no-token') return '未找到原生 Sync fork 按钮；设置页未配置 PAT，且网页同步接口不可用。';
    if (reason === 'conflict') return '同步被拒绝：fork 与上游存在冲突，需要手动解决。';
    if (reason === 'not-found') return '同步被拒绝：上游不可访问或仓库不存在（HTTP 404）。';
    if (String(reason).indexOf('auth') === 0) return '同步被拒绝：当前登录会话无权同步该仓库（' + reason + '）。';
    return `同步失败：${reason}`;
  }

  async function doSync() {
    if (!state.report || state.report.status !== 'normal' || state.syncing) return;
    state.syncing = true;
    state.syncNote = '';
    render();

    let result;
    try {
      result = await triggerNativeSync();
      if (!result.ok) result = await syncViaBackground();
      if (!result.ok && result.reason === 'need-tab') {
        result = await openSyncTab(state.route.owner, state.route.repo);
      }
    } catch (err) {
      result = { ok: false, reason: String(err) };
    }

    state.syncing = false;
    state.syncNote = describeSync(result);
    if (result && result.ok) state.autoSync = true;
    render();
  }

  async function doSyncRow(idx) {
    const item = state.list[idx];
    if (!item || item.syncing) return;
    const r = item.report;
    if (!r || r.status !== 'normal') return;
    item.syncing = true;
    item.syncNote = '';
    render();

    let result;
    try {
      result = await syncViaBackground(item.owner, item.repo);
      if (!result.ok && result.reason === 'need-tab') {
        result = await openSyncTab(item.owner, item.repo);
      }
    } catch (err) {
      result = { ok: false, reason: String(err) };
    }
    item.syncing = false;
    item.syncNote = describeSync(result);
    item.synced = !!(result && result.ok);
    render();
  }

  /* 批量同步：只处理状态为「正常 · 可同步」的行，串行 + 间隔，带进度条。 */
  async function syncAllNormal() {
    if (state.bulkRunning || state.listRunning) return;
    const myKey = state.key;
    const cfg = await FSG.readConfig();
    if (state.key !== myKey) return;
    const targets = state.list.filter((it) => it.phase === 'done' && it.report && it.report.status === 'normal');
    if (!targets.length) {
      state.listNote = '没有可同步的仓库（只有状态为「正常 · 可同步」的行会被同步）。';
      render();
      return;
    }
    state.syncDelayMs = cfg.syncDelayMs;
    state.bulkRunning = true;
    state.bulkDone = 0;
    state.bulkTotal = targets.length;
    state.bulkNote = '';
    render();

    for (const item of targets) {
      if (state.key !== myKey) break;
      item.syncing = true;
      item.syncNote = '';
      render();
      let result;
      try {
        result = await syncViaBackground(item.owner, item.repo);
        if (!result.ok && result.reason === 'need-tab') {
          result = await openSyncTab(item.owner, item.repo);
        }
      } catch (err) {
        result = { ok: false, reason: String(err) };
      }
      item.syncing = false;
      item.synced = !!(result && result.ok);
      item.syncNote = describeSync(result);
      state.bulkDone++;
      state.bulkNote = `${item.full}：${item.synced ? '已同步' : '失败 — ' + item.syncNote}`;
      render();
      if (state.bulkDone < state.bulkTotal) await sleep(cfg.syncDelayMs);
    }
    state.bulkRunning = false;
    if (state.key === myKey) render();
  }

  /* ---------- 事件 ---------- */

  function onPanelClick(ev) {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'refresh') {
      if (state.bulkRunning) return;
      if (state.route.kind === 'repo') runRepoAnalysis(true);
      else if (state.route.kind === 'list') runListScan();
    } else if (act === 'collapse') {
      state.collapsed = !state.collapsed;
      render();
    } else if (act === 'settings') {
      try { chrome.runtime.sendMessage({ type: 'fsg:open-options' }); } catch (_) { /* ignore */ }
    } else if (act === 'sync') {
      doSync();
    } else if (act === 'sync-row') {
      doSyncRow(Number(btn.getAttribute('data-idx')));
    } else if (act === 'sync-all') {
      syncAllNormal();
    }
  }

  function bindOnce() {
    const shadow = ensureShadow();
    const wrap = shadow.getElementById('fsg-panel');
    if (wrap && !wrap.dataset.bound) {
      wrap.dataset.bound = '1';
      wrap.addEventListener('click', onPanelClick);
    }
  }

  /* ---------- 启动 ---------- */

  async function maybeAutoSync() {
    if (state.route.kind !== 'repo') return;
    if (!readAutoSyncFlag()) return;
    if (!state.report || state.report.status !== 'normal') return;
    // 等原生 Sync fork 按钮渲染出来（最多 ~4.5s）
    for (let i = 0; i < 15; i++) {
      if (findSyncForkButton()) break;
      await sleep(300);
    }
    if (state.report && state.report.status === 'normal') await doSync();
  }

  function boot() {
    const shadow = ensureShadow();
    bindOnce();
    const route = parseRoute();
    const wrap = shadow.getElementById('fsg-panel');
    if (!route) {
      if (wrap) wrap.innerHTML = '';
      state.key = '';
      return;
    }
    if (route.key !== state.key) {
      const collapsed = state.collapsed;
      state = newState();
      state.collapsed = collapsed;
      state.route = route;
      state.key = route.key;
      render();
      if (route.kind === 'repo') {
        runRepoAnalysis(false).then(() => maybeAutoSync());
      } else runListScan();
    } else {
      render();
    }
  }

  function onUrlMaybeChanged() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    clearTimeout(bootTimer);
    bootTimer = setTimeout(boot, 350);
  }

  window.addEventListener('turbo:load', onUrlMaybeChanged);
  window.addEventListener('turbo:render', onUrlMaybeChanged);
  window.addEventListener('popstate', onUrlMaybeChanged);
  setInterval(onUrlMaybeChanged, 700);

  lastHref = location.href;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
