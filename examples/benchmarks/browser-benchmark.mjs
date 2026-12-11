#!/usr/bin/env node
/**
 * Real-browser benchmark (follow-up item 4): measures, inside headless
 * Chromium driven over CDP, how long one Cesium imagery tile takes to
 * become a drawable bitmap for the `test_imagery.cog.tif` fixture, in
 * four modes:
 *   - cold, main thread  (no worker, no caches beyond a fresh provider)
 *   - cold, worker       (real `dist/cog-worker.js`, compose in worker)
 *   - warm repeat        (same provider again: final-RGBA cache hit)
 *   - persistent reload  (fresh provider + fresh worker over a warm
 *                         real-IndexedDB sample cache: the tile must be
 *                         served with zero COG requests)
 *
 * What "time" means here — and what it does not: the clock wraps
 * `CogImageryProvider.requestImage(x, y, level)` only (provider init /
 * metadata is reported separately as `initMs`), and stops when the
 * returned `ImageBitmap` has been drawn into an `OffscreenCanvas` and
 * read back non-empty. It is therefore *time-to-first-tile-bitmap* in
 * a real browser engine (real Worker, real IndexedDB, real
 * `createImageBitmap`), NOT time-to-first-rendered-frame of a Cesium
 * Viewer: no WebGL scene, camera or GPU upload is involved (headless
 * rendering would also be software rasterisation, so frame times
 * would measure the emulator, not the library). The Node comparison
 * (`compare.mjs`) covers the decoder-level numbers; this script adds
 * the browser-only links of the chain (worker thread, bitmap
 * transfer, IndexedDB).
 *
 * The robust signals are the server-side COG request/byte counts per
 * phase (every fetcher, worker included, hits the same local Range
 * server): cold modes must use the network, warm/persistent modes
 * must not. Absolute milliseconds are localhost + this machine, so
 * treat them as indicative. Each scenario runs 3 times (fresh
 * provider/worker per run); the median is reported. The script exits
 * 1 if any invariant regresses (a tile stops producing opaque pixels,
 * a cold mode makes no request, or a warm/persistent phase touches
 * the network).
 *
 * Usage:
 *   npm run build
 *   node examples/benchmarks/browser-benchmark.mjs [--json]
 * Env: CHROMIUM_PATH=/path/to/chromium (auto-detected otherwise)
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../..');
const cogDir = join(repoRoot, 'examples/COG');
const distDir = join(repoRoot, 'dist');
const cesiumDir = join(repoRoot, 'node_modules/cesium/Build/Cesium');

if (!existsSync(join(distDir, 'cog-worker.js')) || !existsSync(join(distDir, 'cesium/index.js'))) {
  console.error('dist/ build not found. Run `npm run build` first.');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.css': 'text/css',
  '.png': 'image/png',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

/** Server-side COG traffic counters (all fetchers, worker included). */
const cogTraffic = { requests: 0, bytes: 0 };

/** Minimal range-capable static server (same shape as the validation). */
function startServer() {
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (urlPath === '/benchmark.html') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(benchmarkPage());
      return;
    }
    if (urlPath === '/__count' || urlPath === '/__reset') {
      if (urlPath === '/__reset') {
        cogTraffic.requests = 0;
        cogTraffic.bytes = 0;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(cogTraffic));
      return;
    }
    let filePath = null;
    if (urlPath.startsWith('/dist/')) filePath = join(distDir, urlPath.slice(6));
    else if (urlPath.startsWith('/cog/')) filePath = join(cogDir, urlPath.slice(5));
    else if (urlPath.startsWith('/cesium/')) filePath = join(cesiumDir, urlPath.slice(8));
    if (!filePath || !filePath.startsWith(repoRoot)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    let st;
    try {
      st = statSync(filePath);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.setHeader('Content-Type', MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');
    // ETag matters: persistent entries are keyed/invalidated by it.
    res.setHeader('ETag', `"${st.size}-${Math.floor(st.mtimeMs)}"`);
    const isCog = urlPath.startsWith('/cog/');
    const range = /bytes=(\d+)-(\d+)?/.exec(req.headers.range ?? '');
    if (range) {
      const start = Number(range[1]);
      const end = range[2] !== undefined ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (isCog) {
        cogTraffic.requests++;
        cogTraffic.bytes += end - start + 1;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': end - start + 1,
      });
      createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    if (isCog) {
      cogTraffic.requests++;
      cogTraffic.bytes += st.size;
    }
    res.writeHead(200, { 'Content-Length': st.size });
    createReadStream(filePath).pipe(res);
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port }));
  });
}

/**
 * Generated benchmark page: imports the built library + real Cesium,
 * runs the scenarios sequentially and exposes
 * `window.__benchmarkPromise` resolving to the raw per-run records.
 * (Plain string concatenation inside — the page is a template literal
 * in this driver, so backticks/${} must not appear in it.)
 */
function benchmarkPage() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>COG browser benchmark</title>
<script>window.CESIUM_BASE_URL = '/cesium/';</script>
<script src="/cesium/Cesium.js"></script>
</head><body>
<script type="module">
import { RangeFetcher, readCogMetadata, getCogLonLatBounds, CogIdbCache } from '/dist/core/index.js';
import { CogImageryProvider } from '/dist/cesium/index.js';

const COG = '/cog/test_imagery.cog.tif';
const LEVEL = 9;
const rad = (d) => (d * Math.PI) / 180;
function lonLatToTile(lon, lat, level) {
  const n = 2 ** level;
  const latRad = rad(Math.max(-85.0511, Math.min(85.0511, lat)));
  return {
    x: Math.floor(((lon + 180) / 360) * n),
    y: Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n),
  };
}
async function traffic(reset) {
  const res = await fetch(reset ? '/__reset' : '/__count');
  return res.json();
}
/** Time requestImage -> drawable, non-empty bitmap. */
async function timedTile(provider, tile) {
  const t0 = performance.now();
  const bitmap = await provider.requestImage(tile.x, tile.y, LEVEL);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
  let opaque = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] === 255) opaque++;
  bitmap.close?.();
  return { ms: performance.now() - t0, ok: opaque > 0, opaque };
}
async function runScenario(worker, dbName, tile) {
  await traffic(true);
  const fetcher = new RangeFetcher();
  const t0 = performance.now();
  const provider = new CogImageryProvider({
    url: COG, cesium: window.Cesium, rangeFetcher: fetcher,
    tileWidth: 256, tileHeight: 256,
    ...(worker ? { cogWorkerUrl: '/dist/cog-worker.js' } : {}),
    ...(dbName ? { idbCache: new CogIdbCache({ dbName: dbName }) } : {}),
  });
  await provider.readyPromise;
  const run = { initMs: performance.now() - t0, initTraffic: await traffic(false) };
  await traffic(true);
  const first = await timedTile(provider, tile);
  run.tileMs = first.ms;
  run.tileOk = first.ok;
  run.tileTraffic = await traffic(false);
  run.mainHttp = fetcher.httpCallCount;
  provider.dispose();
  return run;
}
async function run() {
  const meta = await readCogMetadata(COG, new RangeFetcher());
  const bounds = getCogLonLatBounds(meta);
  const tile = lonLatToTile((bounds.west + bounds.east) / 2, (bounds.south + bounds.north) / 2, LEVEL);
  const out = { tile: tile, level: LEVEL, coldMain: [], coldWorker: [], persistent: [] };
  for (let i = 0; i < 3; i++) out.coldMain.push(await runScenario(false, null, tile));
  for (let i = 0; i < 3; i++) out.coldWorker.push(await runScenario(true, null, tile));
  // Persistent: one seeding load (worker + real IndexedDB), then three
  // fresh-provider reloads over the same database.
  const dbName = 'cesium-pmtiles-browser-bench-' + Date.now();
  await runScenario(true, dbName, tile);
  for (let i = 0; i < 3; i++) out.persistent.push(await runScenario(true, dbName, tile));
  // Warm repeats on the last cold-worker provider shape: fresh provider,
  // first tile cold, second identical request timed (RGBA cache hit).
  const warmRuns = [];
  for (let i = 0; i < 3; i++) {
    const fetcher = new RangeFetcher();
    const provider = new CogImageryProvider({
      url: COG, cesium: window.Cesium, rangeFetcher: fetcher,
      cogWorkerUrl: '/dist/cog-worker.js',
    });
    await provider.readyPromise;
    await timedTile(provider, tile); // prime the final-RGBA cache
    await traffic(true);
    const warm = await timedTile(provider, tile);
    warmRuns.push({ ms: warm.ms, ok: warm.ok, traffic: await traffic(false) });
    provider.dispose();
  }
  out.warmRepeat = warmRuns;
  return out;
}
window.__benchmarkPromise = run();
</script>
</body></html>`;
}

/** Find a Chromium/Chrome binary (CHROMIUM_PATH wins). */
function chromiumCandidates() {
  return [process.env.CHROMIUM_PATH, 'chromium', 'google-chrome-stable', 'chrome'].filter(Boolean);
}

/** Launch headless Chromium with a random DevTools port; resolve its WS URL. */
function launchChromium() {
  const attempts = chromiumCandidates();
  return new Promise((resolvePromise, rejectPromise) => {
    let index = 0;
    const tryNext = () => {
      if (index >= attempts.length) {
        rejectPromise(new Error('No Chromium binary found (tried ' + attempts.join(', ') + '). Set CHROMIUM_PATH.'));
        return;
      }
      const bin = attempts[index++];
      const child = spawn(bin, [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        '--user-data-dir=/tmp/opencode/chromium-cesium-benchmark',
        'about:blank',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let buffer = '';
      const onData = (chunk) => {
        buffer += chunk.toString();
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
        if (match) {
          child.stdout.off('data', onData);
          child.stderr.off('data', onData);
          resolvePromise({ child, wsUrl: match[1], bin });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (err) => {
        if (err.code === 'ENOENT') tryNext();
        else rejectPromise(err);
      });
    };
    tryNext();
  });
}

/** Tiny CDP client over the browser WebSocket (flattened target sessions). */
class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolvePromise, rejectPromise) => {
      this.ws.addEventListener('open', resolvePromise);
      this.ws.addEventListener('error', rejectPromise);
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolvePromise, rejectPromise } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rejectPromise(new Error(msg.error.message));
        else resolvePromise(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolvePromise, rejectPromise });
      this.ws.send(JSON.stringify(payload));
    });
  }
  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtMs(ms) {
  return `${ms.toFixed(1)} ms`;
}

async function main() {
  const json = process.argv.includes('--json');
  const { server, port } = await startServer();
  let child = null;
  let client = null;
  try {
    const launched = await launchChromium();
    child = launched.child;
    client = new CdpClient(launched.wsUrl);
    await client.ready;
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    await client.send('Page.navigate', { url: `http://127.0.0.1:${port}/benchmark.html` }, sessionId);

    const deadline = Date.now() + 240_000;
    let results = null;
    while (Date.now() < deadline) {
      const probe = await client.send('Runtime.evaluate', {
        expression: 'typeof window.__benchmarkPromise !== "undefined"',
        returnByValue: true,
      }, sessionId);
      if (probe.result?.value === true) {
        const evaluated = await client.send('Runtime.evaluate', {
          expression: 'window.__benchmarkPromise',
          awaitPromise: true,
          returnByValue: true,
          timeout: 240_000,
        }, sessionId);
        if (evaluated.exceptionDetails) {
          throw new Error('Benchmark page threw: ' + JSON.stringify(evaluated.exceptionDetails).slice(0, 500));
        }
        results = evaluated.result?.value ?? null;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!results) throw new Error('Timed out waiting for the benchmark page results.');

    const rows = [
      ['cold, main thread', results.coldMain.map((r) => r.tileMs), results.coldMain],
      ['cold, worker', results.coldWorker.map((r) => r.tileMs), results.coldWorker],
      ['warm repeat (RGBA cache)', results.warmRepeat.map((r) => r.ms), results.warmRepeat],
      ['persistent reload (IndexedDB)', results.persistent.map((r) => r.tileMs), results.persistent],
    ];

    // Invariants: pixels produced everywhere; cold phases really use
    // the network; warm/persistent phases never touch the COG server.
    const invariants = [];
    const check = (name, ok, detail) => invariants.push({ name, ok, detail });
    for (const [label, , runs] of rows) {
      const oks = runs.map((r) => r.tileOk ?? r.ok);
      check(`${label}: every run produced opaque pixels`, oks.every(Boolean), oks.join(','));
    }
    for (const label of ['coldMain', 'coldWorker']) {
      const reqs = results[label].map((r) => r.tileTraffic.requests);
      check(`${label}: cold tile fetched over the network`, reqs.every((n) => n > 0), `requests=${reqs.join(',')}`);
    }
    const warmReqs = results.warmRepeat.map((r) => r.traffic.requests);
    check('warm repeat: zero COG requests', warmReqs.every((n) => n === 0), `requests=${warmReqs.join(',')}`);
    const persistInit = results.persistent.map((r) => r.initTraffic.requests);
    const persistTile = results.persistent.map((r) => r.tileTraffic.requests);
    check(
      'persistent reload: zero COG requests (init + tile)',
      [...persistInit, ...persistTile].every((n) => n === 0),
      `init=${persistInit.join(',')} tile=${persistTile.join(',')}`,
    );

    if (json) {
      console.log(JSON.stringify({ rows: Object.fromEntries(rows.map(([l, ms]) => [l, ms])), invariants, results }, null, 2));
    } else {
      console.log(`Browser benchmark — test_imagery.cog.tif, tile (${results.tile.x}, ${results.tile.y}, level ${results.level}), 256x256`);
      console.log('Metric: requestImage() -> drawable non-empty bitmap (provider init reported separately).');
      console.log('Not a Cesium Viewer frame time (no WebGL scene/GPU upload). Localhost fixture: request/byte counts are the robust signal.\n');
      console.log(`${'scenario'.padEnd(34)} ${'median tile'.padStart(14)}  ${'runs'.padEnd(28)}  detail`);
      for (const [label, times] of rows) {
        console.log(`${label.padEnd(34)} ${fmtMs(median(times)).padStart(14)}  ${times.map((t) => t.toFixed(1)).join(', ').padEnd(28)}`);
      }
      const initOf = (runs) => runs.map((r) => r.initMs.toFixed(1)).join(', ');
      console.log(
        `\ninit (metadata): cold main [${initOf(results.coldMain)}] ms, cold worker [${initOf(results.coldWorker)}] ms, ` +
        `persistent reload [${initOf(results.persistent)}] ms (all runs)`,
      );
      const bytesOf = (runs) => runs.map((r) => r.tileTraffic.bytes).join(', ');
      console.log(
        `COG bytes for first tile: cold main [${bytesOf(results.coldMain)}], cold worker [${bytesOf(results.coldWorker)}], ` +
        `persistent reload [${bytesOf(results.persistent)}]`,
      );
      console.log('\nInvariants:');
      for (const inv of invariants) {
        console.log(`${inv.ok ? 'PASS' : 'FAIL'}  ${inv.name} — ${inv.detail}`);
      }
    }
    const failures = invariants.filter((i) => !i.ok).length;
    console.log(`\n${invariants.length - failures}/${invariants.length} benchmark invariants held.`);
    if (failures > 0) process.exitCode = 1;
  } finally {
    client?.close();
    child?.kill('SIGKILL');
    await new Promise((r) => server.close(() => r()));
  }
}

main().catch((err) => {
  console.error('Browser benchmark failed to run:', err.message);
  process.exit(1);
});
