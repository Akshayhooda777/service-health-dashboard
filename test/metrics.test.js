import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cleanRecords } from '../src/clean.js';
import { buildDashboard, detectAlerts, filterRecords } from '../src/metrics.js';

const raw = JSON.parse(await readFile(new URL('../data/service-usage.json', import.meta.url), 'utf8'));
const { records } = cleanRecords(raw);

test('error rate is total errors / total requests, not an average of daily rates', () => {
  const rows = [
    { date: '2026-10-01', service: 'a', region: 'x', requests: 100, errors: 10, p95_ms: 50, cost_usd: 1 },
    { date: '2026-10-02', service: 'a', region: 'x', requests: 900, errors: 0, p95_ms: 50, cost_usd: 1 },
  ];
  const d = buildDashboard(rows, {});
  assert.equal(d.kpis.errorRate, 10 / 1000);
});

test('filters by service and date range', () => {
  const rows = filterRecords(records, { service: 'search', from: '2026-10-10', to: '2026-10-12' });
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.service === 'search'));
});

test('flags search as getting worse, and nothing else', () => {
  const alerts = detectAlerts(records);
  assert.deepEqual(alerts.map((a) => a.service), ['search']);
  assert.equal(alerts[0].severity, 'critical');
  assert.equal(alerts[0].since, '2026-10-21');
  assert.deepEqual(alerts[0].signals.map((s) => s.metric).sort(), ['errorRate', 'p95']);
});

test('a service that is always slow is not flagged just for being slow', () => {
  // reports sits near 1 s p95 every day. That is its normal, not a regression.
  const alerts = detectAlerts(records);
  assert.ok(!alerts.some((a) => a.service === 'reports'));
});

test('no alerts in a period before the incident', () => {
  assert.deepEqual(detectAlerts(filterRecords(records, { to: '2026-10-15' })), []);
});

test('a service filter does not hide alerts on other services', () => {
  const d = buildDashboard(records, { service: 'ledger' });
  assert.equal(d.services.length, 1);
  assert.deepEqual(d.alerts.map((a) => a.service), ['search']);
});

test('the alert estimates the impact in failed requests', () => {
  const [search] = detectAlerts(records);
  // Recent 7 days: errors above what the usual rate would give. Search's spike is tens of thousands.
  assert.ok(search.extraFailedRequests > 20000 && search.extraFailedRequests < 40000, String(search.extraFailedRequests));
});

const synth = (n, over = (i) => ({})) =>
  Array.from({ length: n }, (_, i) => ({
    date: `2026-10-${String(i + 1).padStart(2, '0')}`, service: 'svc', region: 'x',
    requests: 10000, errors: 10, p95_ms: 100, cost_usd: 5, ...over(i),
  }));

test('flags a jump in cost per request even when errors and latency are fine', () => {
  const rows = synth(14, (i) => (i >= 7 ? { cost_usd: 12 } : {}));
  const [a] = detectAlerts(rows);
  assert.equal(a.service, 'svc');
  assert.deepEqual(a.signals.map((s) => s.metric), ['costPer1k']);
});

test('a traffic increase alone is not an alert (total cost may rise, cost per request does not)', () => {
  const rows = synth(14, (i) => (i >= 7 ? { requests: 30000, errors: 30, cost_usd: 15 } : {}));
  assert.deepEqual(detectAlerts(rows), []);
});

test('days with zero requests or unknown cost do not break the numbers', () => {
  const rows = synth(14, (i) => (i === 3 ? { requests: 0, errors: 0 } : i === 4 ? { cost_usd: null } : {}));
  const d = buildDashboard(rows, {});
  assert.equal(d.services[0].missingCostDays, 1);
  assert.ok(Number.isFinite(d.kpis.errorRate));
  assert.ok(Number.isFinite(d.kpis.costPer1k));
});

test('an empty date range returns an empty view, not an error', () => {
  const d = buildDashboard(records, { from: '2027-01-01', to: '2027-01-31' });
  assert.equal(d.period.days, 0);
  assert.deepEqual(d.services, []);
});
