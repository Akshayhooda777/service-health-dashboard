import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cleanRecords } from '../src/clean.js';

const row = (over = {}) => ({
  date: '2026-10-01', service: 'auth-api', region: 'ap-south-1',
  requests: 1000, errors: 2, p95_ms: 90, cost_usd: 10, ...over,
});

test('exact duplicate rows are kept once', () => {
  const { records, issues } = cleanRecords([row(), row()]);
  assert.equal(records.length, 1);
  assert.ok(issues.some((i) => i.type === 'duplicate'));
});

test('service names are trimmed and lower-cased', () => {
  const { records, issues } = cleanRecords([row({ service: ' Auth-API ' })]);
  assert.equal(records[0].service, 'auth-api');
  assert.ok(issues.some((i) => i.type === 'service-name-format'));
});

test('a null p95 stays null instead of becoming 0', () => {
  const { records, issues } = cleanRecords([row({ p95_ms: null })]);
  assert.equal(records[0].p95_ms, null);
  assert.ok(issues.some((i) => i.type === 'missing-latency'));
});

const week = (over = {}) => ['01', '02', '03', '04', '05'].map((d) => row({ date: `2026-10-${d}`, cost_usd: 10, ...over }));

test('a negative cost that looks like a normal day is treated as a sign error', () => {
  const { records, issues } = cleanRecords([...week(), row({ date: '2026-10-06', cost_usd: -12.5 })]);
  assert.equal(records.find((r) => r.date === '2026-10-06').cost_usd, 12.5);
  assert.ok(issues.some((i) => i.type === 'negative-cost' && i.action === 'sign corrected'));
});

test('a negative cost that does not look like a normal day is left out, not guessed', () => {
  const { records, issues } = cleanRecords([...week(), row({ date: '2026-10-06', cost_usd: -99999 })]);
  assert.equal(records.find((r) => r.date === '2026-10-06').cost_usd, null);
  assert.ok(issues.some((i) => i.type === 'negative-cost' && i.action === 'kept, cost left blank'));
});

test('numbers stored as text are converted', () => {
  const { records, issues } = cleanRecords([row({ requests: '1000', errors: '2', p95_ms: '90', cost_usd: '10.5' })]);
  assert.equal(records[0].requests, 1000);
  assert.equal(records[0].cost_usd, 10.5);
  assert.ok(issues.some((i) => i.type === 'numeric-text'));
});

test('empty file and wrong shape', () => {
  assert.deepEqual(cleanRecords([]).records, []);
  assert.throws(() => cleanRecords({ rows: [] }), /JSON array/);
});

test('a conflicting row that matches no other service is dropped, keeping the one that fits', () => {
  const input = [...week({ requests: 1000 }), row({ date: '2026-10-05', requests: 900000, cost_usd: 10 })];
  const { records, issues } = cleanRecords(input);
  assert.equal(records.filter((r) => r.date === '2026-10-05').length, 1);
  assert.equal(records.find((r) => r.date === '2026-10-05').requests, 1000);
  assert.ok(issues.some((i) => i.type === 'conflicting-row'));
});

test('rows with unusable values are dropped, not guessed', () => {
  const { records, issues } = cleanRecords([
    row({ date: '2026-13-40' }),
    row({ errors: 5000 }), // more errors than requests
    row({ requests: -1 }),
    row({ requests: 10.5 }), // not a whole number
    'not a row',
  ]);
  assert.equal(records.length, 0);
  assert.equal(issues.filter((i) => i.action === 'dropped').length, 5);
});

test('output is sorted by date even when the input is not', () => {
  const { records, issues } = cleanRecords([row({ date: '2026-10-02' }), row({ date: '2026-10-01' })]);
  assert.deepEqual(records.map((r) => r.date), ['2026-10-01', '2026-10-02']);
  assert.ok(issues.some((i) => i.type === 'out-of-order'));
});

test('a second row for a service is moved to the service it really matches', () => {
  // Two services with clearly different shapes over several days.
  const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'];
  const small = (date) => row({ date, service: 'small-api', requests: 1000, p95_ms: 200, cost_usd: 1 });
  const big = (date) => row({ date, service: 'big-gateway', requests: 500000, p95_ms: 40, cost_usd: 120 });
  const input = [...days.map(small), ...days.slice(0, 3).map(big)];
  // On day 4, big-gateway's row was exported under the wrong name.
  input.push({ ...big('2026-10-04'), service: 'small-api' });

  const { records, issues } = cleanRecords(input);
  const day4 = records.filter((r) => r.date === '2026-10-04');
  assert.deepEqual(day4.map((r) => r.service).sort(), ['big-gateway', 'small-api']);
  assert.equal(day4.find((r) => r.service === 'small-api').requests, 1000);
  assert.ok(issues.some((i) => i.type === 'mislabelled-row' && i.service === 'big-gateway'));
});

test('real export: every known issue is handled', async () => {
  const raw = JSON.parse(await readFile(new URL('../data/service-usage.json', import.meta.url), 'utf8'));
  const { records, issues } = cleanRecords(raw);

  assert.equal(raw.length, 241);
  assert.equal(records.length, 240, '8 services x 30 days');

  // One row per service per day.
  const keys = new Set(records.map((r) => `${r.date}|${r.service}`));
  assert.equal(keys.size, records.length);
  const services = [...new Set(records.map((r) => r.service))];
  assert.equal(services.length, 8);
  for (const s of services) assert.equal(records.filter((r) => r.service === s).length, 30, s);

  assert.ok(records.every((r) => r.service === r.service.toLowerCase()));
  assert.ok(records.every((r) => r.cost_usd >= 0));

  const wg = records.find((r) => r.service === 'web-gateway' && r.date === '2026-10-19');
  assert.equal(wg.requests, 588035, 'mislabelled "Payments-API" row moved to web-gateway');
  const pay = records.find((r) => r.service === 'payments-api' && r.date === '2026-10-19');
  assert.equal(pay.requests, 95398, 'the real payments-api row is kept');

  const types = new Set(issues.map((i) => i.type));
  for (const t of ['duplicate', 'service-name-format', 'mislabelled-row', 'missing-latency', 'negative-cost', 'out-of-order']) {
    assert.ok(types.has(t), `expected a ${t} note`);
  }
});
