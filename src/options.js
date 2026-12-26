/* ForkSanctionGuard — 设置页逻辑 */

const DEFAULTS = {
  staleDays: 365,
  stubMaxFiles: 3,
  cacheTtlMs: 600000,
  token: '',
  scanListPage: true,
  scanDelayMs: 700,
  syncDelayMs: 1200,
};

const $ = (id) => document.getElementById(id);

function load() {
  chrome.storage.sync.get(DEFAULTS, (v) => {
    const cfg = Object.assign({}, DEFAULTS, v || {});
    $('staleDays').value = cfg.staleDays;
    $('stubMaxFiles').value = cfg.stubMaxFiles;
    $('cacheTtlMs').value = Math.max(1, Math.round(cfg.cacheTtlMs / 60000));
    $('token').value = cfg.token || '';
    $('scanListPage').checked = !!cfg.scanListPage;
    $('scanDelayMs').value = cfg.scanDelayMs;
    $('syncDelayMs').value = cfg.syncDelayMs;
  });
}

function save() {
  const staleDays = Math.max(1, parseInt($('staleDays').value, 10) || DEFAULTS.staleDays);
  const stubMaxFiles = Math.max(0, parseInt($('stubMaxFiles').value, 10));
  const cacheMinutes = Math.max(1, parseInt($('cacheTtlMs').value, 10) || 10);
  const token = $('token').value.trim();
  const scanListPage = $('scanListPage').checked;
  const scanDelayMs = Math.max(200, parseInt($('scanDelayMs').value, 10) || DEFAULTS.scanDelayMs);
  const syncDelayMs = Math.max(200, parseInt($('syncDelayMs').value, 10) || DEFAULTS.syncDelayMs);

  chrome.storage.sync.set({
    staleDays,
    stubMaxFiles: Number.isFinite(stubMaxFiles) ? stubMaxFiles : DEFAULTS.stubMaxFiles,
    cacheTtlMs: cacheMinutes * 60000,
    token,
    scanListPage,
    scanDelayMs,
    syncDelayMs,
  }, () => {
    $('status').textContent = '已保存';
    setTimeout(() => { $('status').textContent = ''; }, 1800);
  });
}

document.addEventListener('DOMContentLoaded', load);
$('save').addEventListener('click', save);

