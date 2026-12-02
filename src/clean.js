// @ts-check
/**
 * Data cleaning for the raw service usage export.
 *
 * The raw file is never changed. Every correction made here is recorded as an
 * "issue" so the dashboard can show exactly what was fixed and why.
 *
 * @typedef {{ date: string, service: string, region: string, requests: number,
 *             errors: number, p95_ms: number | null, cost_usd: number | null }} UsageRecord
 * @typedef {{ type: string, action: string, detail: string, date?: string, service?: string }} DataIssue
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Accept numbers, and numbers that arrived as text ("1200"), which exports often produce.
 * @param {unknown} v
 * @returns {number | null}
 */
function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** @param {number | null} v */
const isNonNegativeInt = (v) => v !== null && Number.isInteger(v) && v >= 0;

/** Plausible band for a sign-flipped cost, relative to the service's median daily cost. */
const COST_BAND = { low: 0.5, high: 2 };

/** @param {string} s */
function isRealDate(s) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** @param {number[]} values */
function median(values) {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Normalise and validate one raw row. Returns null when the row cannot be used.
 * @param {any} raw
 * @param {number} index
 * @param {DataIssue[]} issues
 * @returns {UsageRecord | null}
 */
function normaliseRow(raw, index, issues) {
  const where = `row ${index + 1}`;
  if (raw === null || typeof raw !== 'object') {
    issues.push({ type: 'invalid-row', action: 'dropped', detail: `${where} is not an object` });
    return null;
  }

  const date = typeof raw.date === 'string' ? raw.date.trim() : '';
  if (!isRealDate(date)) {
    issues.push({ type: 'invalid-date', action: 'dropped', detail: `${where} has an invalid date (${JSON.stringify(raw.date)})` });
    return null;
  }

  const rawService = typeof raw.service === 'string' ? raw.service : '';
  const service = rawService.trim().toLowerCase();
  if (!service) {
    issues.push({ type: 'missing-service', action: 'dropped', detail: `${where} has no service name`, date });
    return null;
  }
  if (service !== rawService) {
    issues.push({
      type: 'service-name-format',
      action: 'normalised',
      detail: `"${rawService}" normalised to "${service}"`,
      date,
      service,
    });
  }

  const requests = toNumber(raw.requests);
  const errors = toNumber(raw.errors);
  if (typeof raw.requests === 'string' || typeof raw.errors === 'string') {
    issues.push({ type: 'numeric-text', action: 'converted', detail: 'requests/errors were stored as text and converted to numbers', date, service });
  }
  if (!isNonNegativeInt(requests) || !isNonNegativeInt(errors) || /** @type {number} */ (errors) > /** @type {number} */ (requests)) {
    issues.push({
      type: 'invalid-counts',
      action: 'dropped',
      detail: `${where}: requests/errors are missing, negative, not whole numbers, or errors exceed requests`,
      date,
      service,
    });
    return null;
  }

  /** @type {number | null} */
  let p95 = null;
  const p95Raw = raw.p95_ms === null || raw.p95_ms === undefined ? null : toNumber(raw.p95_ms);
  if (raw.p95_ms === null || raw.p95_ms === undefined) {
    issues.push({
      type: 'missing-latency',
      action: 'kept, latency left blank',
      detail: 'p95_ms is null. Shown as "no data" and left out of latency figures instead of being treated as 0 ms.',
      date,
      service,
    });
  } else if (p95Raw !== null && p95Raw >= 0) {
    p95 = p95Raw;
  } else {
    issues.push({ type: 'invalid-latency', action: 'kept, latency left blank', detail: `p95_ms is invalid (${JSON.stringify(raw.p95_ms)})`, date, service });
  }

  const cost = toNumber(raw.cost_usd);
  if (cost === null) {
    issues.push({ type: 'invalid-cost', action: 'kept, cost left blank', detail: `cost_usd is not a number (${JSON.stringify(raw.cost_usd)}). Left out of cost totals.`, date, service });
  }

  return {
    date,
    service,
    region: typeof raw.region === 'string' ? raw.region.trim() : 'unknown',
    requests: /** @type {number} */ (requests),
    errors: /** @type {number} */ (errors),
    p95_ms: p95,
    // Negative costs are checked later, once each service's normal cost is known.
    cost_usd: cost === null ? null : Math.round(cost * 100) / 100,
  };
}

/**
 * A rough "shape" of a row, used to tell which service a mislabelled row really belongs to.
 * Values are in log space so a 10x difference counts the same at any scale.
 * @param {UsageRecord} r
 */
function profile(r) {
  return {
    requests: Math.log10(Math.max(r.requests, 1)),
    costPer1k: r.cost_usd === null ? null : Math.log10(Math.max((Math.abs(r.cost_usd) / Math.max(r.requests, 1)) * 1000, 1e-6)),
    p95: r.p95_ms === null ? null : Math.log10(Math.max(r.p95_ms, 1)),
  };
}

/**
 * @param {ReturnType<typeof profile>} a
 * @param {ReturnType<typeof profile>} b
 */
function distance(a, b) {
  let d = Math.abs(a.requests - b.requests);
  if (a.costPer1k !== null && b.costPer1k !== null) d += Math.abs(a.costPer1k - b.costPer1k);
  if (a.p95 !== null && b.p95 !== null) d += Math.abs(a.p95 - b.p95);
  return d;
}

/** How far a row may sit from a service's typical profile and still count as "matching". */
const MATCH_THRESHOLD = 0.35;

/**
 * Clean the raw export.
 * @param {unknown} raw parsed JSON from the export
 * @returns {{ records: UsageRecord[], issues: DataIssue[], rawCount: number }}
 */
export function cleanRecords(raw) {
  if (!Array.isArray(raw)) throw new Error('Expected the usage file to be a JSON array');

  /** @type {DataIssue[]} */
  const issues = [];

  // 1. Validate and normalise each row.
  /** @type {UsageRecord[]} */
  const rows = [];
  raw.forEach((r, i) => {
    const row = normaliseRow(r, i, issues);
    if (row) rows.push(row);
  });

  // 1b. Negative costs: correct the sign only when the absolute value looks like a normal
  //     day for that service. Otherwise leave the cost out rather than guess.
  /** @type {Map<string, number[]>} */
  const normalCosts = new Map();
  for (const r of rows) {
    if (r.cost_usd !== null && r.cost_usd >= 0) normalCosts.set(r.service, [...(normalCosts.get(r.service) ?? []), r.cost_usd]);
  }
  for (const r of rows) {
    if (r.cost_usd === null || r.cost_usd >= 0) continue;
    const typicalCost = median(normalCosts.get(r.service) ?? []);
    const flipped = Math.abs(r.cost_usd);
    const plausible = Number.isFinite(typicalCost) && flipped >= typicalCost * COST_BAND.low && flipped <= typicalCost * COST_BAND.high;
    if (plausible) {
      issues.push({
        type: 'negative-cost',
        action: 'sign corrected',
        detail: `cost_usd was ${r.cost_usd}. ${flipped} is a normal day for ${r.service} (median $${typicalCost.toFixed(2)}), so this is treated as a sign error.`,
        date: r.date,
        service: r.service,
      });
      r.cost_usd = flipped;
    } else {
      issues.push({
        type: 'negative-cost',
        action: 'kept, cost left blank',
        detail: `cost_usd was ${r.cost_usd}, and ${flipped} is not a normal day for ${r.service} either. Left out of cost totals rather than guessed.`,
        date: r.date,
        service: r.service,
      });
      r.cost_usd = null;
    }
  }

  // 2. Drop exact duplicates.
  const seen = new Set();
  /** @type {UsageRecord[]} */
  const unique = [];
  for (const r of rows) {
    const key = JSON.stringify(r);
    if (seen.has(key)) {
      issues.push({ type: 'duplicate', action: 'dropped', detail: 'Exact duplicate of another row (same day, service and values). Kept one copy.', date: r.date, service: r.service });
      continue;
    }
    seen.add(key);
    unique.push(r);
  }

  // 3. Resolve rows that collide on (date, service) but carry different values.
  /** @type {Map<string, UsageRecord[]>} */
  const byKey = new Map();
  for (const r of unique) {
    const k = `${r.date}|${r.service}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }

  // Typical profile of each service, built only from rows that do not collide.
  /** @type {Map<string, UsageRecord[]>} */
  const clean = new Map();
  for (const group of byKey.values()) {
    if (group.length === 1) {
      const r = group[0];
      clean.set(r.service, [...(clean.get(r.service) ?? []), r]);
    }
  }
  /** @type {Map<string, ReturnType<typeof profile>>} */
  const typical = new Map();
  for (const [svc, list] of clean) {
    const ps = list.map(profile);
    const p95s = ps.map((p) => p.p95).filter((v) => v !== null);
    typical.set(svc, {
      requests: median(ps.map((p) => p.requests)),
      costPer1k: median(/** @type {number[]} */ (ps.map((p) => p.costPer1k).filter((v) => v !== null))),
      p95: p95s.length ? median(/** @type {number[]} */ (p95s)) : null,
    });
  }

  const allServices = [...typical.keys()];
  /** @type {UsageRecord[]} */
  const resolved = [];
  // Iterate over a snapshot: reassigned rows are added to byKey inside the loop.
  for (const group of [...byKey.values()]) {
    if (group.length === 1) {
      resolved.push(group[0]);
      continue;
    }
    const svc = group[0].service;
    const own = typical.get(svc);
    // Keep the row that looks most like this service; the others are suspects.
    const ranked = [...group].sort((a, b) => (own ? distance(profile(a), own) - distance(profile(b), own) : 0));
    resolved.push(ranked[0]);

    for (const suspect of ranked.slice(1)) {
      const p = profile(suspect);
      // Candidates: services that have no row for that day and match this row's profile.
      const candidates = allServices
        .filter((s) => s !== svc && !byKey.has(`${suspect.date}|${s}`))
        .map((s) => ({ s, d: distance(p, /** @type {any} */ (typical.get(s))) }))
        .sort((a, b) => a.d - b.d);
      const best = candidates[0];
      if (best && best.d <= MATCH_THRESHOLD) {
        issues.push({
          type: 'mislabelled-row',
          action: `reassigned to ${best.s}`,
          detail: `A second "${svc}" row on ${suspect.date} (${suspect.requests.toLocaleString('en-US')} requests, p95 ${suspect.p95_ms} ms) does not look like ${svc}. It matches ${best.s}, which has no row for that day, so it was moved there. Worth confirming with whoever owns the export.`,
          date: suspect.date,
          service: best.s,
        });
        const moved = { ...suspect, service: best.s };
        byKey.set(`${suspect.date}|${best.s}`, [moved]);
        resolved.push(moved);
      } else {
        issues.push({
          type: 'conflicting-row',
          action: 'dropped',
          detail: `Two different "${svc}" rows on ${suspect.date} and the extra one matches no other service. Kept the row that fits ${svc}'s usual pattern.`,
          date: suspect.date,
          service: svc,
        });
      }
    }
  }

  // 4. Note rows that were out of date order in the file (the output is always sorted).
  let latest = '';
  for (const r of raw) {
    const d = r && typeof r.date === 'string' ? r.date : '';
    if (d && latest && d < latest) {
      issues.push({ type: 'out-of-order', action: 'sorted', detail: `Row dated ${d} appears after rows dated ${latest}. Output is sorted by date.`, date: d, service: String(r.service ?? '').toLowerCase() });
    }
    if (d > latest) latest = d;
  }

  // 5. Note services with missing days, so gaps are not mistaken for zero traffic.
  const dates = [...new Set(resolved.map((r) => r.date))].sort();
  for (const svc of allServices) {
    const have = new Set(resolved.filter((r) => r.service === svc).map((r) => r.date));
    for (const d of dates) {
      if (!have.has(d)) {
        issues.push({ type: 'missing-day', action: 'left as a gap', detail: `No row for ${svc} on ${d}. Charts show a gap rather than zero.`, date: d, service: svc });
      }
    }
  }

  resolved.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
  return { records: resolved, issues, rawCount: raw.length };
}
