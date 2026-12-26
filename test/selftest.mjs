/* 自测：在 Node 里用桩 fetch / 桩 DOM 跑 judge.js 的三项判定。
 * 运行：node test/selftest.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const code = fs.readFileSync(path.join(root, 'src', 'judge.js'), 'utf8');

function makeSandbox(routes) {
  const store = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    setTimeout,
    URLSearchParams,
    encodeURIComponent,
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    chrome: {
      storage: {
        sync: {
          get: (defaults, cb) => cb({ ...defaults }),
        },
      },
    },
    DOMParser: class {
      parseFromString() {
        return { querySelectorAll: () => [] };
      }
    },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    fetch: async (url) => {
      const key = Object.keys(routes).find((k) => url.startsWith(k));
      if (!key) return { status: 404, ok: false, headers: new Map(), json: async () => ({ message: 'not found' }) };
      const r = routes[key];
      return {
        status: r.status,
        ok: r.status >= 200 && r.status < 300,
        url,
        headers: new Map(),
        text: async () => r.text || '',
        json: async () => r.json,
      };
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.FSG;
}

const DAY = 86400000;
const now = Date.now();
const iso = (daysAgo) => new Date(now - daysAgo * DAY).toISOString();
const GH = 'https://github.com/';
const API = 'https://api.github.com';

const cfg = {
  staleDays: 365, stubMaxFiles: 3, cacheTtlMs: 600000, token: '', scanListPage: true,
};

const files = [
  { name: 'src', type: 'dir' },
  { name: 'package.json', type: 'file' },
  { name: 'README.md', type: 'file' },
];

async function run(name, routes, upstream) {
  const FSG = makeSandbox(routes);
  const report = await FSG.judgeUpstream(
    { owner: 'up', repo: name, full: `up/${name}` },
    cfg,
    { owner: 'me', repo: name },
    { force: true }
  );
  return report;
}

function routesFor(name, { pageStatus = 200, pageText = '', repoStatus = 200, commits = [], contents = files, size = 1000 }) {
  const base = `${API}/repos/up/${name}`;
  return {
    [`${GH}up/${name}`]: { status: pageStatus, text: pageText },
    [`${base}/commits`]: { status: 200, json: commits },
    [`${base}/contents`]: { status: 200, json: contents },
    [`${base}`]: { status: repoStatus, json: { default_branch: 'main', size, pushed_at: iso(1) } },
  };
}

// 1) 正常
{
  const r = await run('normal', routesFor('normal', { commits: [{ sha: 'a'.repeat(40), commit: { committer: { date: iso(3) } } }] }));
  assert.equal(r.status, 'normal');
  assert.equal(JSON.stringify(r.hitIds), JSON.stringify([]));
  console.log('ok normal:', r.checks.map((c) => `${c.id}=${c.state}`).join(' '));
}

// 2) 停更
{
  const r = await run('stale', routesFor('stale', { commits: [{ sha: 'b'.repeat(40), commit: { committer: { date: iso(500) } } }] }));
  assert.equal(r.status, 'sanctioned');
  assert.equal(JSON.stringify(r.hitIds), JSON.stringify(['stale']));
  console.log('ok stale:', r.checks[0].reason);
}

// 3) 文件清空，仅剩声明类文本
{
  const r = await run('stub', routesFor('stub', {
    commits: [{ sha: 'c'.repeat(40), commit: { committer: { date: iso(3) } } }],
    contents: [
      { name: 'README.md', type: 'file' },
      { name: 'LICENSE', type: 'file' },
      { name: 'NOTICE.txt', type: 'file' },
    ],
    size: 2,
  }));
  assert.equal(r.status, 'sanctioned');
  assert.equal(JSON.stringify(r.hitIds), JSON.stringify(['stub']));
  console.log('ok stub:', r.checks[1].reason);
}

// 4) 上游 404
{
  const r = await run('gone', routesFor('gone', { pageStatus: 404, repoStatus: 404 }));
  assert.equal(r.status, 'sanctioned');
  assert.ok(r.hitIds.includes('unreachable'));
  console.log('ok 404:', r.checks[2].reason);
}

// 5) 上游 451
{
  const r = await run('legal', routesFor('legal', { pageStatus: 451, pageText: 'Repository unavailable for legal reasons', repoStatus: 451 }));
  assert.equal(r.status, 'sanctioned');
  assert.ok(r.hitIds.includes('unreachable'));
  console.log('ok 451:', r.checks[2].reason);
}

// 6) 声明类文件识别
{
  const FSG = makeSandbox({});
  const yes = ['README.md', 'LICENSE', 'LICENSE-APACHE', 'NOTICE.txt', 'DISCLAIMER', 'COPYING', '声明.md'];
  const no = ['main.c', 'src', 'package.json', 'LICENSE.py', 'README.png', 'index.html'];
  for (const n of yes) assert.ok(FSG.isDeclarationName(n), `${n} 应识别为声明类`);
  for (const n of no) assert.ok(!FSG.isDeclarationName(n), `${n} 不应识别为声明类`);
  console.log('ok isDeclarationName');
}

// 7) 只有可达性有数据、其余两项未知 → 无法判定（不能当作正常放行同步）
{
  const base = `${API}/repos/up/mixed`;
  const routes = {
    [`${GH}up/mixed`]: { status: 200, text: '<html><body>no payload here</body></html>' },
    [`${base}`]: { status: 200, json: { default_branch: 'main', size: 1000, pushed_at: iso(1) } },
    [`${base}/commits`]: { status: 500, json: { message: 'boom' } },
    [`${base}/contents`]: { status: 500, json: { message: 'boom' } },
    [`${GH}up/mixed/commits/`]: { status: 500, text: '' },
  };
  const r = await run('mixed', routes);
  assert.equal(r.checks[2].state, 'clear');
  assert.equal(r.checks[1].state, 'unknown');
  assert.equal(r.status, 'unknown');
  assert.equal(JSON.stringify(r.hitIds), JSON.stringify([]));
  console.log('ok mixed:', r.status, r.checks.map((c) => `${c.id}=${c.state}`).join(' '));
}

console.log('ALL SELFTESTS PASSED');
