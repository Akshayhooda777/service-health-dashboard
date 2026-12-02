import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, loadData } from '../src/server.js';

const SERVER = fileURLToPath(new URL('../src/server.js', import.meta.url));

let server;
let base;

before(async () => {
  server = createServer(await loadData());
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

test('GET /api/meta lists the 8 services and the date range', async () => {
  const body = await (await fetch(`${base}/api/meta`)).json();
  assert.equal(body.services.length, 8);
  assert.deepEqual(body.dateRange, { min: '2026-10-01', max: '2026-10-30' });
});

test('GET /api/dashboard returns numbers for one service', async () => {
  const res = await fetch(`${base}/api/dashboard?service=search&from=2026-10-20`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.services.length, 1);
  assert.equal(body.period.from, '2026-10-20');
});

test('bad filters get a clear 400, not a crash', async () => {
  for (const q of ['service=nope', 'from=yesterday', 'from=2026-10-20&to=2026-10-01']) {
    const res = await fetch(`${base}/api/dashboard?${q}`);
    assert.equal(res.status, 400, q);
    assert.ok((await res.json()).error);
  }
});

test('the page is served', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Service health/);
});

test('a missing data file stops with a clear message', () => {
  const r = spawnSync(process.execPath, [SERVER], { env: { ...process.env, DATA_FILE: '/no/such/file.json' }, encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Could not load data .*file not found/);
});

test('a busy port stops with a clear message', async () => {
  const port = server.address().port;
  const r = spawnSync(process.execPath, [SERVER], { env: { ...process.env, PORT: String(port) }, encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already in use/);
});
