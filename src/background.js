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
});

async function syncViaApi(msg) {
  const { token } = await chrome.storage.sync.get({ token: '' });
  const pat = typeof token === 'string' ? token.trim() : '';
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
  const branch = repo.default_branch || 'main';

  const res = await fetch(`${API}/repos/${full}/merge-upstream`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch }),
  });

  if (res.ok) return { ok: true, how: 'api', branch };
  if (res.status === 409) return { ok: false, reason: 'conflict' };

  let message = '';
  try {
    const data = await res.json();
    message = (data && data.message) || '';
  } catch (_) { /* ignore */ }
  return { ok: false, reason: message || `HTTP ${res.status}` };
}
