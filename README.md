# Service health dashboard

The page an operations lead opens first in the morning. In under a minute it should answer:
**is anything getting worse, how bad is it, and what is it costing?**

![Overview](docs/overview.png)

## Run it

Requires Node.js 18 or newer. There are no dependencies to install.

```bash
npm start        # then open http://localhost:3000
npm test         # 29 tests: cleaning, metrics/alerts, API and startup
```

Set `PORT` to use a different port, or `DATA_FILE` to point at another export.

## What the page shows

1. **Needs attention.** Services that are worse over the last 7 days than over the days before, with when it started, by how much, and the impact. Right now that is **search**: the error rate went from 0.69% to 2.70% and p95 from 253 ms to 1,102 ms, starting around 21 Oct. That is **about 31,400 more failed requests in 7 days** than its usual rate would give. Every other service is flat.
2. **Four numbers**, chosen because each one leads to a decision:
   - *Services needing attention.* Is there anything to act on today?
   - *Overall error rate.* Are users being affected?
   - *Spend in period / per day.* Is the bill where we expect it?
   - *Cost per 1k requests.* Which services are expensive for the work they do? (reports costs about 19x as much per request as web-gateway)
3. **Services table.** Sorted worst first, with a trend marker on error rate and p95. Click a row to focus on that service.
4. **Daily trend.** Error rate, plus cost per day (or p95 when one service is selected). A marker shows where the problem started.
5. **Data notes.** Everything that was changed in the data, and why.

Filters: service, date range, and a search box (service or region). Filters are kept in the URL, so a view can be shared.

**Copy summary** puts a short text version of the page on the clipboard, ready to paste into the team channel:

```
Service health, 1 Oct – 30 Oct (all services)
• CRITICAL: search worse since 21 Oct: error rate 0.69% → 2.70%, p95 latency 253 ms → 1,102 ms (~31,416 extra failed requests in 7 days)
Error rate 0.38% · spend $16,990.56 ($566.35/day) · $0.38 per 1k requests
```

### How "getting worse" is decided

Each service is compared **with its own history**, not with a fixed threshold. reports sits near 1 s p95 every day and that is normal for it; web-gateway sits near 45 ms. A fixed "p95 > 500 ms" rule would flag reports forever and would miss a doubling on web-gateway.

- Window: the last 7 days of the selected range vs the days before it (at least 7 baseline days are needed).
- Warning at 1.5x the usual level, critical at 2.5x. Error rate is request-weighted (total errors / total requests), not an average of daily rates.
- Alerts always look across all services, so filtering to one service never hides a problem somewhere else.
- Three signals are checked: error rate, p95 latency, and **cost per 1k requests**. Total cost is not alerted on, because it rises with traffic, which is expected; cost per request rising means the same work got more expensive.
- Request volume alone is not alerted on, because traffic drops every weekend by design.
- Impact is the number of failed requests in the recent window above what the service's usual error rate would have produced.

## Data issues found and how each was handled

The raw file in `data/` is never modified. Cleaning happens on load in `src/clean.js`, and every change is listed on the page under *Data notes* (also at `GET /api/data-quality`).

| Issue | Where | What I did |
|---|---|---|
| Exact duplicate row | payments-api, 12 Oct | Kept one copy. |
| Service name in a different case | `"Payments-API"`, 19 Oct | Normalised names (trim and lower-case). |
| Mislabelled row | That same 19 Oct row | payments-api already had a normal row for 19 Oct. The extra one (588k requests, 46 ms p95, $147) matches web-gateway's profile, and web-gateway had no row that day, so it was moved to web-gateway. This is a judgement call, so it is flagged on the page. |
| Missing latency | media-resize 5 Oct, auth-api 15 Oct (`p95_ms: null`) | Kept the row and left latency blank. It shows as "no data" and as a gap in the chart, and is left out of latency medians. Treating it as 0 ms would make the service look faster. |
| Negative cost | search, 9 Oct (`-130.28`) | 130.28 is a normal day for search (median $121.68), so it is treated as a sign error and stored as 130.28. This is checked, not assumed: a negative cost that would not be a normal day after flipping (say -99,999) is left out of cost totals instead. Flagged either way. |
| Row out of date order | ledger, 25 Oct appears after 26 Oct | Output is sorted by date. |
| No timezone on dates | Whole file | Dates are treated as calendar days as given. Noted on the page. |

The cleaner also handles things this file does not contain, so a future export does not silently break the numbers: invalid dates, missing service names, negative or fractional counts, errors greater than requests, numbers stored as text (converted), unknown costs (left out of totals, and the table says how many days are missing), conflicting rows that match no other service (the one that fits is kept), and missing days (shown as gaps, never as zero). Each of these has a test.

The server also fails clearly instead of with a stack trace when the data file is missing or the port is taken.

## API

| Endpoint | Returns |
|---|---|
| `GET /api/meta` | Service list, date range, row counts |
| `GET /api/dashboard?service=&from=&to=` | KPIs, alerts, per-service rows, daily series |
| `GET /api/records?service=&from=&to=` | Cleaned rows |
| `GET /api/data-quality` | All cleaning notes |

Bad input (an unknown service, a malformed date, or `from` after `to`) returns `400` with a readable message.

## Project layout

```
src/clean.js     validation and cleaning, records every change
src/metrics.js   summaries, daily series, alert detection
src/server.js    small HTTP server (node:http) and API
public/          the page: plain HTML, CSS and JS, SVG charts
test/            node:test suites
data/            the raw export, unchanged
```

I kept it dependency-free on purpose: one command runs it on any machine with Node, and there is nothing to keep up to date.

## Checking my own work

- I compared the cleaned output with the raw file: 241 rows in, 240 out, exactly 8 services x 30 days, one row per service per day. The test suite asserts this.
- While building the reassignment step I found that a moved row was being counted twice: I was adding to a Map while looping over it. The "8 x 30" test now guards against that.
- I checked that the alert rule flags search and nothing else, that it does not flag reports for being consistently slow, and that it raises nothing for a range that ends before the incident.
- My first version of the negative-cost fix flipped the sign and claimed the result was "in the normal range" without checking. A test with -99,999 caught that, so it now compares against the service's median cost and leaves the value out when flipping does not give a plausible number.
- Edge cases are covered by tests: an empty file, a date range with no data, zero-request days, unknown costs, a traffic spike (which must not alert) and a cost-per-request jump (which must).

## What I would change with more time

- **Confirm the 19 Oct row with whoever owns the export** instead of inferring it. If the export can include a service ID rather than only a name, this kind of mix-up goes away.
- Per-service alert thresholds and a short note field, so the ops lead can mark "known, being handled" and stop seeing the same alert every morning.
- Cost forecasting for the month-end, and an alert when a service's cost per request jumps.
