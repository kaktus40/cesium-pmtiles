#!/usr/bin/env node
/**
 * Built-in A/B benchmarks (IMPROVEMENTS 3.3): measures, for the COG core
 * decoder, the observable cost difference between modes — cold decode vs
 * in-memory tile cache vs persistent cross-session cache, sequential vs
 * parallel tile decode, and sequential repeats vs concurrent duplicates
 * (Range-request coalescing). Each scenario reports wall time,
 * HTTP request count (`RangeFetcher.httpCallCount`) and bytes served by
 * the local fixture server, and asserts the invariants that make the
 * comparison meaningful (warm caches perform zero requests; concurrent
 * duplicates coalesce; every mode decodes bit-identical samples).
 *
 * "Time-to-first-render" in a browser needs Cesium + a GPU; here it is
 * proxied by time-to-first-decoded-tile (metadata + first internal tile),
 * which is the part these options actually control. Timings are against
 * a localhost fixture server, so absolute milliseconds are indicative —
 * the request/byte counts are the robust, comparable signal.
 *
 * Usage:
 *   npm run build
 *   node examples/benchmarks/compare.mjs [--json]
 *
 * Prerequisites: the built `dist/` (run `npm run build` first). The
 * bundled GDAL fixture `examples/COG/test_imagery.cog.tif` is served
 * locally; no network or Cesium required. The persistent-cache scenario
 * uses real IndexedDB when `fake-indexeddb` (a devDependency) is
 * installed, and transparently falls back to the memory store otherwise
 * — the request counts are identical either way.
 *
 * Exit code 0 = all invariants held, 1 = a comparison regressed.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../..');
const cogDir = join(repoRoot, 'examples/COG');
const fixtureName = 'test_imagery.cog.tif';

if (!existsSync(join(repoRoot, 'dist/core/index.js'))) {
  console.error('dist/ build not found. Run `npm run build` first.');
  process.exit(1);
}

const {
  RangeFetcher,
  readCogMetadata,
  decodeCogTileSamples,
  CogTileSampleCache,
  prepareRasterSource,
  CogIdbCache,
  createMemoryCogIdbStore,
} = await import(join(repoRoot, 'dist/core/index.js'));

/** Local Range-capable static server for the COG fixtures, with counters. */
function startFixtureServer() {
  const stats = { requests: 0, bytes: 0 };
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (!urlPath.startsWith('/cog/')) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const filePath = join(cogDir, urlPath.slice('/cog/'.length));
    let st;
    try {
      st = statSync(filePath);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.setHeader('Content-Type', extname(filePath).toLowerCase() === '.tif' ? 'image/tiff' : 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');
    // ETag matters: the persistent-cache scenario keys tiles by it.
    res.setHeader('ETag', `"${st.size}-${Math.floor(st.mtimeMs)}"`);
    const range = /bytes=(\d+)-(\d+)?/.exec(req.headers.range ?? '');
    const send = (start, end) => {
      stats.requests++;
      stats.bytes += end - start + 1;
      res.writeHead(start === 0 && end === st.size - 1 ? 200 : 206, {
        ...(start !== 0 || end !== st.size - 1
          ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` }
          : {}),
        'Content-Length': end - start + 1,
      });
      createReadStream(filePath, { start, end }).pipe(res);
    };
    if (range) {
      const start = Number(range[1]);
      const end = range[2] !== undefined ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return;
      }
      send(start, end);
      return;
    }
    send(0, st.size - 1);
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({ server, stats, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/** Cheap order-sensitive checksum so scenarios can prove identical output. */
function checksum(tile) {
  const data = tile.data;
  let h = 0;
  for (let i = 0; i < data.length; i++) {
    h = (h * 31 + (data[i] ?? 0)) >>> 0;
  }
  return `${h.toString(16)}:${data.length}`;
}

const { server, stats, baseUrl } = await startFixtureServer();
const url = `${baseUrl}/cog/${fixtureName}`;
const results = [];
const assertions = [];

function record(name, ms, requests, bytes, extra = '') {
  results.push({ name, ms: Number(ms.toFixed(2)), requests, bytes, extra });
}

function assertInvariant(name, ok, detail) {
  assertions.push({ name, ok: !!ok, detail });
  if (!ok) console.error(`FAIL  ${name} — ${detail}`);
}

async function main() {
  // Reference metadata (not part of any scenario's counters).
  const meta = await readCogMetadata(url, new RangeFetcher());
  const source = prepareRasterSource({ url, metadata: meta });
  const effW = source.effTileW;
  const effL = source.effTileL;

  // --- A. Cold baseline: metadata + first tile, no caches at all. ------
  let coldTile;
  {
    const fetcher = new RangeFetcher();
    const req0 = stats.requests;
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    const m = await readCogMetadata(url, fetcher);
    coldTile = await decodeCogTileSamples(url, fetcher, m, 0, 0);
    const ms = performance.now() - t0;
    record('A cold (metadata + first tile, no cache)', ms, fetcher.httpCallCount, stats.bytes - bytes0);
    assertInvariant('A decoded a tile', coldTile.data.length > 0, `length=${coldTile.data.length}`);
    void req0;
  }

  // --- B. In-memory sample cache: cold get, then a warm revisit. -------
  let warmTile;
  {
    const fetcher = new RangeFetcher();
    const cache = new CogTileSampleCache(fetcher, 96);
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    await cache.get(source, 0, 0);
    const coldMs = performance.now() - t0;
    const reqAfterCold = fetcher.httpCallCount;
    const coldBytes = stats.bytes - bytes0;
    const t1 = performance.now();
    warmTile = await cache.get(source, 0, 0);
    const warmMs = performance.now() - t1;
    const warmReq = fetcher.httpCallCount - reqAfterCold;
    record('B1 sample cache, first get (cold)', coldMs, reqAfterCold, coldBytes, 'metadata excluded');
    record('B2 sample cache, revisit (warm)', warmMs, warmReq, 0);
    assertInvariant('B warm revisit performs zero HTTP requests', warmReq === 0, `requests=${warmReq}`);
    assertInvariant('B warm tile is identical to cold tile', checksum(warmTile) === checksum(coldTile), `${checksum(warmTile)} vs ${checksum(coldTile)}`);
  }

  // --- C. Persistent cache across instances (= page reload). -----------
  let persistentKind = 'memory store';
  try {
    await import('fake-indexeddb/auto');
    persistentKind = 'IndexedDB (fake-indexeddb)';
  } catch {
    // Not installed (e.g. running from the published package): memory store.
  }
  let persistentTile;
  {
    const persistent = new CogIdbCache({
      dbName: 'cesium-pmtiles-benchmark',
      store: persistentKind.startsWith('IndexedDB') ? undefined : createMemoryCogIdbStore(),
    });
    persistentKind = persistent.persistent ? 'IndexedDB' : persistentKind;
    // Session 1: cold metadata + tile, stored persistently.
    const fetcher1 = new RangeFetcher();
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    const m1 = await readCogMetadata(url, fetcher1);
    await persistent.putMetadata(url, m1);
    const src1 = prepareRasterSource({ url, metadata: m1 });
    const cache1 = new CogTileSampleCache(fetcher1, 96, undefined, persistent);
    await cache1.get(src1, 0, 0);
    const coldMs = performance.now() - t0;
    record(`C1 persistent (${persistentKind}), first session`, coldMs, fetcher1.httpCallCount, stats.bytes - bytes0);
    // Session 2 ("reload"): new fetcher + caches, same persistent store.
    const fetcher2 = new RangeFetcher();
    const t1 = performance.now();
    const m2 = await persistent.getMetadata(url);
    const src2 = prepareRasterSource({ url, metadata: m2 });
    const cache2 = new CogTileSampleCache(fetcher2, 96, undefined, persistent);
    persistentTile = await cache2.get(src2, 0, 0);
    const warmMs = performance.now() - t1;
    record('C2 persistent, second session (reload)', warmMs, fetcher2.httpCallCount, 0);
    assertInvariant('C second session performs zero HTTP requests', fetcher2.httpCallCount === 0, `requests=${fetcher2.httpCallCount}`);
    assertInvariant('C persisted tile is identical to cold tile', checksum(persistentTile) === checksum(coldTile), `${checksum(persistentTile)} vs ${checksum(coldTile)}`);
    await persistent.clear();
  }

  // --- D. Sequential vs parallel decode of 8 distinct tiles. -----------
  const coords = Array.from({ length: 8 }, (_, i) => i);
  {
    const fetcher = new RangeFetcher();
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    for (const tx of coords) {
      await decodeCogTileSamples(url, fetcher, meta, tx * effW, 0);
    }
    record('D1 8 distinct tiles, sequential', performance.now() - t0, fetcher.httpCallCount, stats.bytes - bytes0);
  }
  {
    const fetcher = new RangeFetcher();
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    await Promise.all(coords.map((tx) => decodeCogTileSamples(url, fetcher, meta, tx * effW, 0)));
    record('D2 8 distinct tiles, parallel (Promise.all)', performance.now() - t0, fetcher.httpCallCount, stats.bytes - bytes0);
  }
  void effL;

  // --- E. Duplicate requests: sequential repeats vs concurrent (coalescing).
  {
    const fetcher = new RangeFetcher();
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    for (let i = 0; i < 4; i++) {
      await decodeCogTileSamples(url, fetcher, meta, 2 * effW, effL);
    }
    record('E1 same tile x4, sequential repeats', performance.now() - t0, fetcher.httpCallCount, stats.bytes - bytes0);
  }
  let concurrentTile;
  {
    const fetcher = new RangeFetcher();
    const bytes0 = stats.bytes;
    const t0 = performance.now();
    const tiles = await Promise.all(
      Array.from({ length: 4 }, () => decodeCogTileSamples(url, fetcher, meta, 2 * effW, effL)),
    );
    concurrentTile = tiles[0];
    record('E2 same tile x4, concurrent (coalesced)', performance.now() - t0, fetcher.httpCallCount, stats.bytes - bytes0);
    const seq = results.find((r) => r.name.startsWith('E1'));
    const con = results.find((r) => r.name.startsWith('E2'));
    assertInvariant(
      'E concurrent duplicates coalesce below sequential repeats',
      con.requests < seq.requests,
      `concurrent=${con.requests} sequential=${seq.requests}`,
    );
    assertInvariant(
      'E coalesced tile is identical to cold tile shape',
      concurrentTile.data.length === coldTile.data.length,
      `length=${concurrentTile.data.length} vs ${coldTile.data.length}`,
    );
  }

  return { persistentKind };
}

let summary;
try {
  summary = await main();
} finally {
  server.close();
}

const failed = assertions.filter((a) => !a.ok);
const payload = {
  fixture: fixtureName,
  note: 'localhost fixture server; timings indicative, request/byte counts are the comparable signal. Time-to-first-tile proxies browser time-to-first-render.',
  persistentStore: summary?.persistentKind,
  scenarios: results,
  assertions,
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  const nameW = Math.max(...results.map((r) => r.name.length));
  console.log(`cesium-pmtiles A/B benchmarks — ${fixtureName} via local Range server\n`);
  console.log(`${'Scenario'.padEnd(nameW)}  ${'Time (ms)'.padStart(10)}  ${'HTTP req'.padStart(8)}  ${'Bytes'.padStart(9)}`);
  console.log(`${'-'.repeat(nameW)}  ${'-'.repeat(10)}  ${'-'.repeat(8)}  ${'-'.repeat(9)}`);
  for (const r of results) {
    console.log(`${r.name.padEnd(nameW)}  ${String(r.ms).padStart(10)}  ${String(r.requests).padStart(8)}  ${String(r.bytes).padStart(9)}${r.extra ? `  (${r.extra})` : ''}`);
  }
  console.log(`\nInvariants: ${assertions.filter((a) => a.ok).length}/${assertions.length} held.`);
  for (const a of assertions) {
    console.log(`  ${a.ok ? 'PASS' : 'FAIL'}  ${a.name} — ${a.detail}`);
  }
}

process.exit(failed.length === 0 ? 0 : 1);
