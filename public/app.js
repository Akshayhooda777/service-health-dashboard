// Dashboard front end. Plain JS, no build step.

const $ = (id) => document.getElementById(id);
const els = {
  service: $('service'), from: $('from'), to: $('to'), search: $('search'), reset: $('reset'),
  period: $('period'), error: $('error'), alerts: $('alerts'), kpis: $('kpis'),
  tbody: document.querySelector('#services tbody'), noMatch: $('no-match'),
  chartErrors: $('chart-errors'), chartSecond: $('chart-second'), secondCaption: $('second-caption'),
  dqList: $('dq-list'), dqCount: $('dq-count'),
};

let meta = null;
let dashboard = null;

// ---------- formatting ----------
const pct = (v, dp = 2) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(dp)}%`);
const ms = (v) => (v === null || v === undefined ? 'no data' : `${Math.round(v).toLocaleString('en-US')} ms`);
const usd = (v) => (v === null || v === undefined ? '—' : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const int = (v) => (v === null || v === undefined ? '—' : v.toLocaleString('en-US'));
const short = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}k` : String(v));
const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Build an element safely: text is always set with textContent, never innerHTML. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) el.append(c instanceof Node ? c : String(c));
  return el;
}

function trendText(ratio) {
  if (ratio === null || ratio === undefined) return h('span', { class: 'trend-flat' }, '');
  if (ratio >= 1.5) return h('span', { class: 'trend-up' }, ` ▲ ${ratio.toFixed(1)}×`);
  return h('span', { class: 'trend-flat' }, ratio > 1.1 ? ' ↗' : ratio < 0.9 ? ' ↘' : ' →');
}

// ---------- state <-> URL (so a view can be shared or bookmarked) ----------
function readState() {
  const q = new URLSearchParams(location.search);
  return { service: q.get('service') || '', from: q.get('from') || '', to: q.get('to') || '', search: q.get('q') || '' };
}
function writeState() {
  const q = new URLSearchParams();
  if (els.service.value) q.set('service', els.service.value);
  if (els.from.value && els.from.value !== meta.dateRange.min) q.set('from', els.from.value);
  if (els.to.value && els.to.value !== meta.dateRange.max) q.set('to', els.to.value);
  if (els.search.value.trim()) q.set('q', els.search.value.trim());
  history.replaceState(null, '', q.toString() ? `?${q}` : location.pathname);
}

async function getJSON(url) {
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- rendering ----------
function renderAlerts() {
  els.alerts.replaceChildren();
  if (dashboard.alerts.length === 0 && dashboard.period.days < 14) {
    els.alerts.append(h('p', { class: 'all-clear' }, 'Pick at least 14 days to check trends: the last 7 days are compared with at least 7 days before them.'));
    return;
  }
  if (dashboard.alerts.length === 0) {
    els.alerts.append(h('p', { class: 'all-clear' }, 'All clear. No service is noticeably worse in the last 7 days than in the days before.'));
    return;
  }
  for (const a of dashboard.alerts) {
    const lines = a.signals.map((s) => {
      const fmt = s.metric === 'p95' ? ms : s.metric === 'costPer1k' ? usd : (v) => pct(v);
      return h('p', {}, `${s.label}: ${fmt(s.baseline)} → ${fmt(s.recent)} (${s.ratio}× its usual level)`);
    });
    els.alerts.append(
      h('article', { class: `alert ${a.severity}` },
        h('h3', {}, `${a.service} is getting worse`, a.since ? ` since ${day(a.since)}` : ''),
        lines,
        a.extraFailedRequests > 0
          ? h('p', { class: 'impact' }, `Impact: about ${int(a.extraFailedRequests)} more failed requests in the last ${a.comparedWindow.days} days than its usual error rate would give.`)
          : null,
        h('p', { class: 'hint' }, `Compared: last ${a.comparedWindow.days} days (from ${day(a.comparedWindow.recentFrom)}) vs the days before.`),
        els.service.value === a.service ? null : h('button', { type: 'button', class: 'ghost', onclick: () => selectService(a.service) }, `Look at ${a.service}`),
      ),
    );
  }
}

function kpi(label, value, note) {
  return h('div', { class: 'kpi' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), h('div', { class: 'note' }, note));
}

function renderKpis() {
  const k = dashboard.kpis;
  const svc = els.service.value;
  els.kpis.replaceChildren();
  if (!svc) {
    const total = meta.services.length;
    els.kpis.append(
      kpi('Services needing attention', `${k.servicesNeedingAttention} of ${total}`,
        k.servicesNeedingAttention ? dashboard.alerts.map((a) => a.service).join(', ') : 'Nothing trending worse'),
      kpi('Overall error rate', pct(k.errorRate), `${int(k.requests)} requests in ${dashboard.period.days} days`),
      kpi('Spend in period', usd(k.cost), `${usd(k.costPerDay)} per day on average`),
      kpi('Cost per 1k requests', usd(k.costPer1k), 'All services combined'),
    );
    return;
  }
  const row = dashboard.services[0];
  if (!row) return;
  els.kpis.append(
    kpi('Status', row.status === 'ok' ? 'OK' : row.status === 'critical' ? 'Critical' : 'Warning',
      row.status === 'ok' ? 'No worsening trend' : 'See "Needs attention" above'),
    kpi('Error rate', pct(k.errorRate), row.trend.errorRate ? `Last 7 days: ${row.trend.errorRate}× the days before` : 'Not enough days to compare'),
    kpi('p95 latency (median)', ms(row.p95Median), `Latest day: ${ms(row.p95Latest)}`),
    kpi('Spend in period', usd(k.cost), `${usd(k.costPer1k)} per 1k requests`),
  );
}

function renderTable() {
  const term = els.search.value.trim().toLowerCase();
  const order = { critical: 0, warning: 1, ok: 2 };
  const rows = [...dashboard.services]
    .filter((s) => !term || s.service.includes(term) || s.region.toLowerCase().includes(term))
    .sort((a, b) => order[a.status] - order[b.status] || (b.errorRate ?? 0) - (a.errorRate ?? 0));

  els.tbody.replaceChildren(
    ...rows.map((s) =>
      h('tr', {
        class: s.service === els.service.value ? 'selected' : '',
        tabindex: '0',
        title: 'Click or press Enter to focus on this service',
        onclick: () => selectService(s.service === els.service.value ? '' : s.service),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectService(s.service === els.service.value ? '' : s.service); } },
      },
        h('td', {}, s.service, h('span', { class: 'region' }, s.region)),
        h('td', {}, h('span', { class: `pill ${s.status}` }, s.status === 'ok' ? 'OK' : s.status)),
        h('td', { class: 'num' }, int(s.requests)),
        h('td', { class: 'num' }, pct(s.errorRate), trendText(s.trend.errorRate)),
        h('td', { class: 'num' }, `${ms(s.p95Median)} → ${ms(s.p95Latest)}`, trendText(s.trend.p95)),
        h('td', { class: 'num' }, usd(s.cost)),
        h('td', { class: 'num' }, usd(s.costPer1k), s.missingCostDays ? h('span', { class: 'region' }, `${s.missingCostDays} day(s) without cost`) : null),
      ),
    ),
  );
  els.noMatch.hidden = rows.length > 0;
}

/** Simple SVG line chart. Null values leave a gap instead of dropping to zero. */
function lineChart(container, points, { format, markerDate }) {
  const W = 560, H = 190, P = { l: 52, r: 12, t: 10, b: 26 };
  const vals = points.map((p) => p.value).filter((v) => v !== null);
  container.replaceChildren();
  if (vals.length === 0) {
    container.append(h('p', { class: 'empty' }, 'No data for this range.'));
    return;
  }
  const max = Math.max(...vals) * 1.1 || 1;
  const x = (i) => P.l + (points.length === 1 ? 0 : (i / (points.length - 1)) * (W - P.l - P.r));
  const y = (v) => H - P.b - (v / max) * (H - P.t - P.b);
  const NS = 'http://www.w3.org/2000/svg';
  const s = (tag, attrs, text) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });

  for (const f of [0, 0.5, 1]) {
    const v = max * f;
    svg.append(s('line', { x1: P.l, x2: W - P.r, y1: y(v), y2: y(v), class: 'axis' }));
    svg.append(s('text', { x: P.l - 6, y: y(v) + 3, 'text-anchor': 'end' }, format(v)));
  }
  const step = Math.max(1, Math.ceil(points.length / 6));
  const lastI = points.length - 1;
  points.forEach((p, i) => {
    const isLast = i === lastI;
    const crowdsLast = !isLast && lastI - i <= step / 2; // skip a label that would overlap the last one
    if ((i % step === 0 && !crowdsLast) || isLast) {
      const anchor = isLast && lastI > 0 ? 'end' : i === 0 ? 'start' : 'middle';
      svg.append(s('text', { x: x(i), y: H - 8, 'text-anchor': anchor }, day(p.date)));
    }
  });

  const mi = markerDate ? points.findIndex((p) => p.date === markerDate) : -1;
  if (mi >= 0) {
    svg.append(s('line', { x1: x(mi), x2: x(mi), y1: P.t, y2: H - P.b, class: 'marker' }));
    svg.append(s('text', { x: x(mi) + 4, y: P.t + 10 }, 'started getting worse'));
  }

  let d = '';
  points.forEach((p, i) => {
    if (p.value === null) { d += ' '; return; }
    const prevNull = i === 0 || points[i - 1].value === null;
    d += `${prevNull ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)} `;
  });
  svg.append(s('path', { d: d.trim(), class: 'line' }));
  points.forEach((p, i) => {
    if (p.value === null) return;
    const dot = s('circle', { cx: x(i), cy: y(p.value), r: 2.5, class: 'dot' });
    dot.append(s('title', {}, `${day(p.date)}: ${format(p.value)}`));
    svg.append(dot);
  });
  container.append(svg);
}

function renderCharts() {
  const svc = els.service.value;
  const alert = svc ? dashboard.alerts.find((a) => a.service === svc) : null;
  const daily = dashboard.daily;
  lineChart(els.chartErrors, daily.map((d) => ({ date: d.date, value: d.errorRate })), { format: (v) => pct(v, 1), markerDate: alert?.since });
  if (svc) {
    els.secondCaption.textContent = 'p95 latency';
    lineChart(els.chartSecond, daily.map((d) => ({ date: d.date, value: d.p95 })), { format: (v) => `${Math.round(v)} ms`, markerDate: alert?.since });
  } else {
    els.secondCaption.textContent = 'Cost per day (all services)';
    lineChart(els.chartSecond, daily.map((d) => ({ date: d.date, value: d.cost })), { format: (v) => `$${short(Math.round(v))}` });
  }
}

async function renderDataQuality() {
  const dq = await getJSON('/api/data-quality');
  els.dqCount.textContent = `${dq.issues.length} notes · ${dq.rawRows} rows in the file, ${dq.cleanRows} used`;
  els.dqList.replaceChildren(
    ...dq.issues.map((i) =>
      h('li', {}, h('span', { class: 'tag' }, `${[i.date, i.service].filter(Boolean).join(' · ')}: ${i.action}. `), i.detail),
    ),
  );
}

function render() {
  const p = dashboard.period;
  els.period.textContent = p.from
    ? `${day(p.from)} – ${day(p.to)} ${p.to?.slice(0, 4)} · ${p.days} days · ${els.service.value || 'all services'} · data through ${day(dashboard.dataThrough)} (dates are calendar days; the export gives no timezone)`
    : 'No data in this range. Try a wider date range.';
  renderAlerts();
  renderKpis();
  renderTable();
  renderCharts();
}

/** Plain-text morning summary, ready to paste into a chat channel. */
function summaryText() {
  const k = dashboard.kpis;
  const p = dashboard.period;
  const lines = [`Service health, ${day(p.from)} – ${day(p.to)} (${els.service.value || 'all services'})`];
  if (dashboard.alerts.length === 0) lines.push('No service is trending worse.');
  for (const a of dashboard.alerts) {
    const parts = a.signals.map((s) => {
      const fmt = s.metric === 'p95' ? ms : s.metric === 'costPer1k' ? usd : (v) => pct(v);
      return `${s.label.toLowerCase()} ${fmt(s.baseline)} → ${fmt(s.recent)}`;
    });
    lines.push(`• ${a.severity.toUpperCase()}: ${a.service} worse${a.since ? ` since ${day(a.since)}` : ''}: ${parts.join(', ')}` +
      (a.extraFailedRequests > 0 ? ` (~${int(a.extraFailedRequests)} extra failed requests in 7 days)` : ''));
  }
  lines.push(`Error rate ${pct(k.errorRate)} · spend ${usd(k.cost)} (${usd(k.costPerDay)}/day) · ${usd(k.costPer1k)} per 1k requests`);
  return lines.join('\n');
}

async function copySummary() {
  const btn = $('copy');
  try {
    await navigator.clipboard.writeText(summaryText());
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Copy failed';
  }
  setTimeout(() => { btn.textContent = 'Copy summary'; }, 1500);
}

// ---------- data loading ----------
async function load() {
  writeState();
  const q = new URLSearchParams();
  for (const k of ['service', 'from', 'to']) if (els[k].value) q.set(k, els[k].value);
  try {
    els.error.hidden = true;
    dashboard = await getJSON(`/api/dashboard?${q}`);
    render();
  } catch (err) {
    els.error.textContent = err.message;
    els.error.hidden = false;
  }
}

function selectService(name) {
  els.service.value = name;
  load();
}

async function init() {
  meta = await getJSON('/api/meta');
  els.service.append(...meta.services.map((s) => h('option', { value: s }, s)));
  for (const el of [els.from, els.to]) {
    el.min = meta.dateRange.min;
    el.max = meta.dateRange.max;
  }
  const st = readState();
  els.service.value = meta.services.includes(st.service) ? st.service : '';
  els.from.value = st.from || meta.dateRange.min;
  els.to.value = st.to || meta.dateRange.max;
  els.search.value = st.search;

  els.service.addEventListener('change', load);
  els.from.addEventListener('change', load);
  els.to.addEventListener('change', load);
  els.search.addEventListener('input', () => { writeState(); renderTable(); });
  $('copy').addEventListener('click', copySummary);
  els.reset.addEventListener('click', () => {
    els.service.value = '';
    els.from.value = meta.dateRange.min;
    els.to.value = meta.dateRange.max;
    els.search.value = '';
    load();
  });

  await Promise.all([load(), renderDataQuality()]);
}

init().catch((err) => {
  els.error.textContent = `Could not load the dashboard: ${err.message}`;
  els.error.hidden = false;
});
