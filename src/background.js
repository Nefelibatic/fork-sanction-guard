/* ForkSanctionGuard — service worker：设置页入口 + 用 PAT 走 merge-upstream 同步。 */

const API = 'https://api.github.com';

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'fsg:open-options') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'fsg:sync') {
    syncViaApi(msg)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }
  if (msg.type === 'fsg:sync-web') {
    syncViaWeb(msg)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }
  if (msg.type === 'fsg:open-sync-tab') {
    openSyncTab(msg)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }
});

/* 列表页没有页面 CSRF，也没有 PAT 时：开一个仓库标签页，由页面内的原生 Sync fork 完成同步。 */
async function openSyncTab(msg) {
  const full = `${msg.owner}/${msg.repo}`;
  const url = `https://github.com/${full}?fsg_auto_sync=1`;
  await chrome.tabs.create({ url, active: true });
  return { ok: true, how: 'tab', url };
}

async function getToken() {
  const { token } = await chrome.storage.sync.get({ token: '' });
  return typeof token === 'string' ? token.trim() : '';
}

async function syncViaApi(msg) {
  const pat = await getToken();
  if (!pat) return { ok: false, reason: 'no-token' };

  const full = `${msg.owner}/${msg.repo}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${pat}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const repoRes = await fetch(`${API}/repos/${full}`, { headers });
  if (!repoRes.ok) return { ok: false, reason: `读取仓库信息失败（HTTP ${repoRes.status}）` };
  const repo = await repoRes.json();
  const branch = msg.branch || repo.default_branch || 'main';

  const res = await fetch(`${API}/repos/${full}/merge-upstream`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch }),
  });

  if (res.ok) {
    let data = null;
    try { data = await res.json(); } catch (_) { /* ignore */ }
    return {
      ok: true,
      how: 'api',
      branch,
      merged: !!(data && data.merge_type === 'fast-forward') || !!(data && data.merge_type === 'none'),
      mergeType: data && data.merge_type ? data.merge_type : '',
      baseBranch: data && data.base_branch ? data.base_branch : '',
      message: data && data.message ? data.message : '',
    };
  }
  if (res.status === 409) return { ok: false, reason: 'conflict' };
  if (res.status === 404) return { ok: false, reason: '上游不可访问或仓库不存在（HTTP 404）' };

  let message = '';
  try {
    const data = await res.json();
    message = (data && data.message) || '';
  } catch (_) { /* ignore */ }
  return { ok: false, reason: message || `HTTP ${res.status}` };
}

/* 页面同源路线：用当前 GitHub 登录会话 POST /{owner}/{repo}/merge-upstream。
 * GitHub 网页版 “Sync fork” 走的就是这个端点（X-CSRF-Token + branch）。
 * 不需要 PAT；content script 先把页面里的 csrf-token 传进来。 */
async function syncViaWeb(msg) {
  const full = `${msg.owner}/${msg.repo}`;
  const token = String(msg.csrf || '').trim();
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers['X-CSRF-Token'] = token;
  const res = await fetch(`https://github.com/${full}/merge-upstream`, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({ branch: msg.branch || undefined }),
  });
  if (res.status === 200 || res.status === 201) {
    let data = null;
    try { data = await res.json(); } catch (_) { /* ignore */ }
    return { ok: true, how: 'web', status: res.status, data };
  }
  if (res.status === 409) return { ok: false, reason: 'conflict', status: 409 };
  if (res.status === 404) return { ok: false, reason: 'not-found', status: 404 };
  if (res.status === 401 || res.status === 403) return { ok: false, reason: `auth (HTTP ${res.status})`, status: res.status };
  let text = '';
  try { text = (await res.text()).slice(0, 200); } catch (_) { /* ignore */ }
  return { ok: false, reason: `HTTP ${res.status} ${text}`.trim(), status: res.status };
}
