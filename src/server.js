// @ts-check
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { cleanRecords } from './clean.js';
import { buildDashboard, filterRecords } from './metrics.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_DATA = path.join(ROOT, 'data', 'service-usage.json');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

/** @param {string} file */
export async function loadData(file = DEFAULT_DATA) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  return cleanRecords(raw);
}

/**
 * Read and validate the filters from the query string.
 * @param {URLSearchParams} q
 * @param {string[]} services
 */
function parseFilters(q, services) {
  const service = q.get('service') || undefined;
  const from = q.get('from') || undefined;
  const to = q.get('to') || undefined;
  if (service && !services.includes(service)) return { error: `Unknown service "${service}"` };
  if (from && !DATE_RE.test(from)) return { error: '"from" must be YYYY-MM-DD' };
  if (to && !DATE_RE.test(to)) return { error: '"to" must be YYYY-MM-DD' };
  if (from && to && from > to) return { error: '"from" is after "to"' };
  return { filters: { service, from, to } };
}

/**
 * @param {Awaited<ReturnType<typeof loadData>>} data
 */
export function createServer(data) {
  const services = [...new Set(data.records.map((r) => r.service))].sort();
  const dates = data.records.map((r) => r.date);
  const meta = {
    services,
    dateRange: { min: dates[0], max: dates[dates.length - 1] },
    rawRows: data.rawCount,
    cleanRows: data.records.length,
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    /** @param {number} status @param {unknown} body */
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    try {
      if (req.method !== 'GET') return json(405, { error: 'Only GET is supported' });

      if (url.pathname === '/api/meta') return json(200, meta);

      if (url.pathname === '/api/data-quality') {
        return json(200, { rawRows: data.rawCount, cleanRows: data.records.length, issues: data.issues });
      }

      if (url.pathname === '/api/records' || url.pathname === '/api/dashboard') {
        const parsed = parseFilters(url.searchParams, services);
        if ('error' in parsed) return json(400, { error: parsed.error });
        if (url.pathname === '/api/records') return json(200, filterRecords(data.records, parsed.filters));
        return json(200, buildDashboard(data.records, parsed.filters));
      }

      const asset = STATIC[/** @type {keyof typeof STATIC} */ (url.pathname)];
      if (asset) {
        res.writeHead(200, { 'content-type': asset[1] });
        return res.end(await readFile(path.join(PUBLIC_DIR, asset[0])));
      }

      return json(404, { error: 'Not found' });
    } catch (err) {
      console.error(err);
      return json(500, { error: 'Something went wrong on the server' });
    }
  });
}

// Start the server when run directly (npm start), not when imported by tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT) || 3000;
  const file = process.env.DATA_FILE || DEFAULT_DATA;
  let data;
  try {
    data = await loadData(file);
  } catch (err) {
    const reason = /** @type {any} */ (err).code === 'ENOENT' ? 'file not found' : /** @type {Error} */ (err).message;
    console.error(`Could not load data from ${file}: ${reason}`);
    process.exit(1);
  }
  const server = createServer(data);
  server.on('error', (err) => {
    if (/** @type {any} */ (err).code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use. Try: PORT=3001 npm start`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(port, () => {
    console.log(`Loaded ${data.rawCount} rows, ${data.records.length} after cleaning (${data.issues.length} data notes).`);
    console.log(`Dashboard running at http://localhost:${port}`);
  });
}
