// @ts-check
/**
 * Turns cleaned usage records into the numbers the dashboard shows.
 * @typedef {import('./clean.js').UsageRecord} UsageRecord
 */

/** @param {number[]} values */
export function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** @param {UsageRecord[]} rows */
function errorRate(rows) {
  const req = rows.reduce((n, r) => n + r.requests, 0);
  const err = rows.reduce((n, r) => n + r.errors, 0);
  return req === 0 ? null : err / req;
}

/** @param {UsageRecord[]} rows */
function medianP95(rows) {
  return median(rows.map((r) => r.p95_ms).filter((v) => v !== null).map(Number));
}

const round = (/** @type {number} */ n, /** @type {number} */ dp) => Math.round(n * 10 ** dp) / 10 ** dp;

/** Total cost, ignoring rows whose cost is unknown. @param {UsageRecord[]} rows */
const totalCost = (rows) => rows.reduce((n, r) => n + (r.cost_usd ?? 0), 0);

/** Cost per 1,000 requests, using only rows where the cost is known. @param {UsageRecord[]} rows */
function costPer1k(rows) {
  const known = rows.filter((r) => r.cost_usd !== null);
  const req = known.reduce((n, r) => n + r.requests, 0);
  return req ? (totalCost(known) / req) * 1000 : null;
}

/**
 * @param {UsageRecord[]} records
 * @param {{ service?: string, from?: string, to?: string }} f
 */
export function filterRecords(records, { service, from, to } = {}) {
  return records.filter(
    (r) => (!service || r.service === service) && (!from || r.date >= from) && (!to || r.date <= to),
  );
}

/**
 * Split a service's days into a "recent" window and the baseline before it.
 * @param {UsageRecord[]} rows rows for one service, any order
 * @param {number} windowDays
 */
function splitRecent(rows, windowDays) {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const dates = [...new Set(sorted.map((r) => r.date))];
  if (dates.length < windowDays * 2) return null; // not enough history to compare fairly
  const cut = dates[dates.length - windowDays];
  return { recent: sorted.filter((r) => r.date >= cut), baseline: sorted.filter((r) => r.date < cut), from: cut };
}

export const ALERT_RULES = {
  windowDays: 7,
  /** Recent value must be at least this many times the baseline to raise a warning. */
  warnRatio: 1.5,
  criticalRatio: 2.5,
};

/**
 * Find services that are getting worse: the last 7 days compared with the days before.
 * Each service is compared with its own history, because "normal" differs a lot
 * (reports always sits near 1 s p95; web-gateway near 45 ms).
 * @param {UsageRecord[]} records
 * @param {Partial<typeof ALERT_RULES>} [rules]
 */
export function detectAlerts(records, rules = {}) {
  const { windowDays, warnRatio, criticalRatio } = { ...ALERT_RULES, ...rules };
  /** @type {any[]} */
  const alerts = [];
  const services = [...new Set(records.map((r) => r.service))].sort();

  for (const service of services) {
    const rows = records.filter((r) => r.service === service);
    const split = splitRecent(rows, windowDays);
    if (!split) continue;

    /** @type {{ metric: string, label: string, baseline: number, recent: number, ratio: number }[]} */
    const signals = [];

    const erBase = errorRate(split.baseline);
    const erRecent = errorRate(split.recent);
    if (erBase && erRecent !== null && erRecent / erBase >= warnRatio) {
      signals.push({ metric: 'errorRate', label: 'Error rate', baseline: erBase, recent: erRecent, ratio: erRecent / erBase });
    }

    const p95Base = medianP95(split.baseline);
    const p95Recent = medianP95(split.recent);
    if (p95Base && p95Recent !== null && p95Recent / p95Base >= warnRatio) {
      signals.push({ metric: 'p95', label: 'p95 latency', baseline: p95Base, recent: p95Recent, ratio: p95Recent / p95Base });
    }

    // Cost per request, not total cost: total cost moves with traffic, which is expected.
    const cBase = costPer1k(split.baseline);
    const cRecent = costPer1k(split.recent);
    if (cBase && cRecent !== null && cRecent / cBase >= warnRatio) {
      signals.push({ metric: 'costPer1k', label: 'Cost per 1k requests', baseline: cBase, recent: cRecent, ratio: cRecent / cBase });
    }

    if (signals.length === 0) continue;

    // When did it start? The first day from which every later day is above the warning level.
    const daily = [...rows].sort((a, b) => a.date.localeCompare(b.date));
    const dayRate = (/** @type {UsageRecord} */ r) => (r.requests ? r.errors / r.requests : 0);
    const baseDailyEr = median(split.baseline.map(dayRate)) ?? 0;
    let since = null;
    for (let i = daily.length - 1; i >= 0; i--) {
      const r = daily[i];
      const erBad = dayRate(r) >= baseDailyEr * warnRatio;
      const p95Bad = r.p95_ms !== null && p95Base !== null && r.p95_ms >= p95Base * warnRatio;
      if (erBad || p95Bad) since = r.date;
      else break;
    }

    // Impact: failed requests above what the usual error rate would have produced.
    let extraFailedRequests = null;
    if (erBase !== null && erRecent !== null && erRecent > erBase) {
      const recentRequests = split.recent.reduce((n, r) => n + r.requests, 0);
      const recentErrors = split.recent.reduce((n, r) => n + r.errors, 0);
      extraFailedRequests = Math.round(recentErrors - recentRequests * erBase);
    }

    const worst = Math.max(...signals.map((s) => s.ratio));
    alerts.push({
      service,
      severity: worst >= criticalRatio ? 'critical' : 'warning',
      since,
      extraFailedRequests,
      comparedWindow: { recentFrom: split.from, days: windowDays },
      signals: signals.map((s) => ({ ...s, ratio: round(s.ratio, 2) })),
    });
  }

  return alerts.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
}

/**
 * Per-service rows for the main table.
 * @param {UsageRecord[]} records
 * @param {any[]} alerts
 */
export function serviceSummaries(records, alerts) {
  const services = [...new Set(records.map((r) => r.service))].sort();
  return services.map((service) => {
    const rows = records.filter((r) => r.service === service).sort((a, b) => a.date.localeCompare(b.date));
    const requests = rows.reduce((n, r) => n + r.requests, 0);
    const errors = rows.reduce((n, r) => n + r.errors, 0);
    const cost = totalCost(rows);
    const per1k = costPer1k(rows);
    const latest = rows[rows.length - 1];
    const alert = alerts.find((a) => a.service === service);
    // Last 7 days vs the days before, so the table shows direction, not just level.
    const split = splitRecent(rows, ALERT_RULES.windowDays);
    const erB = split && errorRate(split.baseline);
    const erR = split && errorRate(split.recent);
    const pB = split && medianP95(split.baseline);
    const pR = split && medianP95(split.recent);
    return {
      service,
      region: rows[0].region,
      days: rows.length,
      requests,
      errors,
      errorRate: requests ? errors / requests : null,
      p95Median: medianP95(rows),
      p95Latest: latest?.p95_ms ?? null,
      latestDate: latest?.date ?? null,
      cost: round(cost, 2),
      costPer1k: per1k === null ? null : round(per1k, 4),
      missingCostDays: rows.filter((r) => r.cost_usd === null).length,
      status: alert ? alert.severity : 'ok',
      trend: {
        errorRate: erB && erR !== null && erR !== undefined ? round(erR / erB, 2) : null,
        p95: pB && pR !== null && pR !== undefined ? round(pR / pB, 2) : null,
      },
    };
  });
}

/**
 * Totals per day, for the charts.
 * @param {UsageRecord[]} records
 */
export function dailySeries(records) {
  const dates = [...new Set(records.map((r) => r.date))].sort();
  const single = new Set(records.map((r) => r.service)).size === 1;
  return dates.map((date) => {
    const rows = records.filter((r) => r.date === date);
    const requests = rows.reduce((n, r) => n + r.requests, 0);
    const errors = rows.reduce((n, r) => n + r.errors, 0);
    return {
      date,
      requests,
      errors,
      errorRate: requests ? errors / requests : null,
      // p95 values cannot be added up across services, so only show it for one service.
      p95: single ? rows[0].p95_ms : null,
      cost: round(totalCost(rows), 2),
    };
  });
}

/**
 * Everything the dashboard needs for one view.
 * @param {UsageRecord[]} allRecords cleaned records
 * @param {{ service?: string, from?: string, to?: string }} filters
 */
export function buildDashboard(allRecords, filters) {
  // Alerts look at the chosen date range across all services, so a service filter
  // never hides a problem somewhere else.
  const inRange = filterRecords(allRecords, { from: filters.from, to: filters.to });
  const alerts = detectAlerts(inRange);
  const view = filterRecords(inRange, { service: filters.service });

  const services = serviceSummaries(view, alerts);
  const requests = view.reduce((n, r) => n + r.requests, 0);
  const cost = round(totalCost(view), 2);
  const days = new Set(view.map((r) => r.date)).size;
  const per1k = costPer1k(view);

  return {
    filters,
    period: { from: view[0]?.date ?? null, to: view[view.length - 1]?.date ?? null, days },
    kpis: {
      requests,
      errorRate: errorRate(view),
      cost,
      costPerDay: days ? round(cost / days, 2) : null,
      costPer1k: per1k === null ? null : round(per1k, 4),
      p95Median: filters.service ? medianP95(view) : null,
      servicesNeedingAttention: alerts.length,
    },
    alerts,
    services,
    daily: dailySeries(view),
    dataThrough: allRecords.length ? allRecords[allRecords.length - 1].date : null,
  };
}
