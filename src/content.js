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
    if (state.listRunning) {
      return `<div class="fsg-loading">正在扫描 ${state.listTotal} 个 fork（${state.listDone}/${state.listTotal}）…</div>` + listRows();
    }
    if (!state.list.length) {
      return `<div class="fsg-empty">当前页未识别到 fork 仓库。<br>请打开你的仓库列表页：<code>github.com/&lt;你&gt;?tab=repositories</code>，翻到 fork 所在页再点 ↻。</div>`;
    }
    return `<div class="fsg-list-head">已识别 ${state.list.length} 个 fork</div>` + listRows();
  }

  function listRows() {
    const rows = state.list.map((item, idx) => {
      let badge;
      let ev = '';
      if (item.phase === 'pending') badge = `<span class="fsg-badge fsg-badge--unknown">排队</span>`;
      else if (item.phase === 'running') badge = `<span class="fsg-badge fsg-badge--unknown">判定中…</span>`;
      else if (item.phase === 'error') badge = `<span class="fsg-badge fsg-badge--bad">失败</span>`;
      else {
        const r = item.report;
        if (r.status === 'sanctioned') {
          badge = `<span class="fsg-badge fsg-badge--bad">被制裁</span>`;
          ev = r.hitIds.map((id) => {
            const c = r.checks.find((x) => x.id === id);
            return `<div class="fsg-list-ev">${esc(c.label)}：${esc(c.reason)}</div>`;
          }).join('');
        } else if (r.status === 'normal') {
          badge = `<span class="fsg-badge fsg-badge--ok">正常</span>`;
        } else {
          badge = `<span class="fsg-badge fsg-badge--unknown">无法判定</span>`;
        }
      }
      return `<li class="fsg-list-row">
        <div class="fsg-list-main">
          <a class="fsg-list-repo" href="/${esc(item.full)}" target="_blank" rel="noopener">${esc(item.full)}</a>
          ${badge}
        </div>
        <div class="fsg-list-up">上游 ${esc(item.upstream.full)}</div>
        ${ev}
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
    const repos = FSG.collectForkReposFromListPage();
    state.list = repos.map((r) => ({ ...r, report: null, phase: 'pending' }));
    state.listDone = 0;
    state.listTotal = repos.length;
    if (!repos.length) {
      render();
      return;
    }
    state.listRunning = true;
    render();

    const cfg = await FSG.readConfig();
    const queue = state.list.slice();
    const workers = Array.from({ length: 2 }, () => (async () => {
      while (queue.length && state.key === myKey) {
        const item = queue.shift();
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
      }
    })());
    await Promise.all(workers);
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

  async function syncViaBackground() {
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'fsg:sync',
        owner: state.route.owner,
        repo: state.route.repo,
      });
      return resp || { ok: false, reason: 'no-response' };
    } catch (err) {
      return { ok: false, reason: String(err) };
    }
  }

  function describeSync(result) {
    if (result && result.ok) {
      return result.how === 'api'
        ? `已通过 merge-upstream 接口同步分支 ${result.branch || ''}`.trim()
        : '已触发 GitHub 原生 Sync fork（并确认 Update branch），页面会自动刷新分支状态';
    }
    const reason = result && result.reason ? result.reason : '未知错误';
    if (reason === 'no-native-button') return '未找到原生 Sync fork 按钮（可能已是最新或页面结构变化），且未配置 PAT。可在设置页填入 PAT 后重试。';
    if (reason === 'no-token') return '未找到原生 Sync fork 按钮；设置页未配置 PAT，无法通过 API 同步。';
    if (reason === 'conflict') return '同步被拒绝：fork 与上游存在冲突，需要手动解决。';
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
    } catch (err) {
      result = { ok: false, reason: String(err) };
    }

    state.syncing = false;
    state.syncNote = describeSync(result);
    render();
  }

  /* ---------- 事件 ---------- */

  function onPanelClick(ev) {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'refresh') {
      if (state.route.kind === 'repo') runRepoAnalysis(true);
      else if (state.route.kind === 'list') runListScan();
    } else if (act === 'collapse') {
      state.collapsed = !state.collapsed;
      render();
    } else if (act === 'settings') {
      try { chrome.runtime.sendMessage({ type: 'fsg:open-options' }); } catch (_) { /* ignore */ }
    } else if (act === 'sync') {
      doSync();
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
      if (route.kind === 'repo') runRepoAnalysis(false);
      else runListScan();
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
