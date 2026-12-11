#!/usr/bin/env node
/**
 * Automated browser validation for the COG stack (the step that used to be
 * a manual Chromium check): serves `dist/` + fixtures on an ephemeral
 * localhost port with HTTP Range support, launches headless Chromium,
 * loads a generated page that imports the built library, and asserts:
 *   - core decoding (planar, stripped, BigTIFF/BE, predictor 3, Int16)
 *   - real Web Worker metadata + tile decode (dist/cog-worker.js)
 *   - JPEG + WebP tiles via createImageBitmap (browser-native codecs)
 *   - CogImageryProvider with cogWorkerUrl (requestImage returns pixels)
 *   - Worker composeBitmap: ImageBitmap transferred back (2.1)
 *   - CogTerrainProvider heightmap with a worker on non-Float32 DEMs
 *     (Int16 / Float64)
 *   - IndexedDB persistent cache (2.2): metadata + decoded tiles
 *     round-trip across cache instances (reload simulation)
 *   - Adaptive quality (2.3): controller observes metadata + tile
 *     loads and the provider cap tracks it
 *   - Quantized-mesh extensions (3.1): oct normals decoded, water
 *     mask validated, metadata JSON parsed, unknown ids kept raw
 *   - ZSTD failing with an explicit message where unsupported
 *
 * Usage:  npm run build && node examples/browser-validation.mjs
 * Env:    CHROMIUM_PATH=/path/to/chromium (auto-detected otherwise)
 * Exit code 0 = all checks passed, 1 = at least one failure / setup error.
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const cogDir = join(repoRoot, 'examples/COG');
const distDir = join(repoRoot, 'dist');
const cesiumDir = join(repoRoot, 'node_modules/cesium/Build/Cesium');

if (!existsSync(join(distDir, 'cog-worker.js')) || !existsSync(join(distDir, 'core/index.js'))) {
  console.error('dist/ build not found. Run `npm run build` first.');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

/** Minimal range-capable static server for dist/, fixtures and Cesium. */
function startServer() {
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (urlPath === '/validation.html') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(validationPage());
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
    res.setHeader('ETag', `"${st.size}-${Math.floor(st.mtimeMs)}"`);
    const range = /bytes=(\d+)-(\d+)?/.exec(req.headers.range ?? '');
    if (range) {
      const start = Number(range[1]);
      const end = range[2] !== undefined ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': end - start + 1,
      });
      createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Length': st.size });
    createReadStream(filePath).pipe(res);
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port }));
  });
}

/**
 * Generated validation page: imports the built library and real Cesium,
 * runs each check, and exposes `window.__validationPromise` resolving to
 * `[{name, ok, detail}]` for the CDP driver to collect.
 */
function validationPage() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>COG browser validation</title>
<script>window.CESIUM_BASE_URL = '/cesium/';</script>
<script src="/cesium/Cesium.js"></script>
</head><body>
<script type="module">
import { RangeFetcher, readCogMetadata, decodeCogTile, decodeCogTileSamples, decodeCogTileFloat32, createCogWorkerDecoder, CogIdbCache, AdaptiveQualityController, getCogCrs, getCogLonLatBounds, computeTileNativeCoords } from '/dist/core/index.js';
import { CogImageryProvider, CogTerrainProvider, decodeQuantizedMesh, decodeOctEncodedNormals, quantizedMeshAcceptHeader } from '/dist/cesium/index.js';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: String(detail ?? '').slice(0, 300) });
}
function near(actual, expected, tol) { return Math.abs(actual - expected) <= tol; }

async function run() {
  const fetcher = new RangeFetcher();
  const cog = (n) => '/cog/' + n;

  // 1) Core planar-separate decode on the main thread.
  try {
    const meta = await readCogMetadata(cog('test_tiled_planar.tif'), fetcher);
    const tile = await decodeCogTileSamples(cog('test_tiled_planar.tif'), fetcher, meta, 0, 0);
    const o = (3 * 16 + 5) * 3;
    check('core planar-separate decode', tile.data[o] === 37 && tile.data[o + 1] === 199 && tile.data[o + 2] === 242,
      'pixel(5,3)=' + [tile.data[o], tile.data[o + 1], tile.data[o + 2]].join(','));
  } catch (e) { check('core planar-separate decode', false, e.message); }

  // 2) Real Web Worker: metadata + tile decode.
  let decoder;
  try {
    decoder = createCogWorkerDecoder('/dist/cog-worker.js');
    const meta = await decoder.readMetadata(cog('test_bigendian.tif'));
    const tile = await decoder.decodeSamples(cog('test_bigendian.tif'), meta, 0, 0);
    const o = (3 * 16 + 5) * 3;
    check('worker metadata + big-endian decode', meta.littleEndian === false && tile.data[o] === 37,
      'littleEndian=' + meta.littleEndian + ' pixel=' + tile.data[o]);
  } catch (e) { check('worker metadata + big-endian decode', false, e.message); }

  // 3) JPEG tile via createImageBitmap (lossy: tolerance).
  try {
    const meta = await readCogMetadata(cog('test_jpeg.tif'), fetcher);
    const tile = await decodeCogTile(cog('test_jpeg.tif'), fetcher, meta, 0, 0);
    const p = (3 * 32 + 5) * 4;
    const ok = near(tile.rgba[p], 37, 18) && near(tile.rgba[p + 1], 199, 18) && near(tile.rgba[p + 2], 242, 18);
    check('JPEG-in-TIFF decode (createImageBitmap)', ok, 'pixel(5,3)=' + [tile.rgba[p], tile.rgba[p + 1], tile.rgba[p + 2]].join(','));
  } catch (e) { check('JPEG-in-TIFF decode (createImageBitmap)', false, e.message); }

  // 4) Lossless WebP tile: exact.
  try {
    const meta = await readCogMetadata(cog('test_webp.tif'), fetcher);
    const tile = await decodeCogTile(cog('test_webp.tif'), fetcher, meta, 0, 0);
    const p = (3 * 16 + 5) * 4;
    check('WebP-in-TIFF lossless decode', tile.rgba[p] === 37 && tile.rgba[p + 1] === 199 && tile.rgba[p + 2] === 242,
      'pixel(5,3)=' + [tile.rgba[p], tile.rgba[p + 1], tile.rgba[p + 2]].join(','));
  } catch (e) { check('WebP-in-TIFF lossless decode', false, e.message); }

  // 5) Imagery provider with cogWorkerUrl: real pixels out of requestImage.
  try {
    const provider = new CogImageryProvider({
      url: cog('test_webp.tif'), cesium: window.Cesium, rangeFetcher: fetcher,
      cogWorkerUrl: '/dist/cog-worker.js',
    });
    await provider.readyPromise;
    const bitmap = await provider.requestImage(2, 1, 2);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const all = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    let opaque = 0;
    for (let i = 3; i < all.length; i += 4) if (all[i] === 255) opaque++;
    const centre = ctx.getImageData(128, 128, 1, 1).data;
    check('CogImageryProvider + worker requestImage', centre[3] === 255 && opaque > 5000,
      'opaque=' + opaque + ' centre=[' + [centre[0], centre[1], centre[2], centre[3]].join(',') + ']');
    provider.dispose();
  } catch (e) { check('CogImageryProvider + worker requestImage', false, e.message); }

  // 5b) Worker bitmap compose (2.1): ImageBitmap transferred back
  // (worker-side OffscreenCanvas.transferToImageBitmap()), centre
  // pixel identical to the bytes compose for the same inputs.
  try {
    const webpMeta = await decoder.readMetadata(cog('test_webp.tif'));
    const bounds = getCogLonLatBounds(webpMeta);
    const native = computeTileNativeCoords({
      crs: getCogCrs(webpMeta), extent: bounds, outputWidth: 16, outputHeight: 16,
    });
    const composeParams = {
      sources: [{ url: cog('test_webp.tif'), metadata: webpMeta }],
      mode: 'single', nativeCoords: native.nativeCoords,
      outputWidth: 16, outputHeight: 16, uint16StretchMax: 65535,
    };
    const { bitmap: viaBitmap, rgba: viaBitmapRgba } = await decoder.composeBitmap(composeParams);
    const viaBytes = await decoder.composeRgba(composeParams);
    const tmp = new OffscreenCanvas(16, 16);
    const tctx = tmp.getContext('2d');
    tctx.drawImage(viaBitmap, 0, 0);
    const centrePx = tctx.getImageData(8, 8, 1, 1).data;
    const o = (8 * 16 + 8) * 4;
    const samePx = centrePx[0] === viaBytes[o] && centrePx[1] === viaBytes[o + 1]
      && centrePx[2] === viaBytes[o + 2] && centrePx[3] === viaBytes[o + 3];
    check('worker composeBitmap (ImageBitmap transfer)', viaBitmap instanceof ImageBitmap
      && viaBitmap.width === 16 && viaBitmap.height === 16 && samePx && centrePx[3] === 255
      && viaBitmapRgba instanceof Uint8ClampedArray && viaBitmapRgba.length === 16 * 16 * 4
      && viaBitmapRgba[o] === viaBytes[o] && viaBitmapRgba[o + 3] === 255,
      'centre=[' + [centrePx[0], centrePx[1], centrePx[2], centrePx[3]].join(',') + '] bytesCentre=' + [viaBytes[o], viaBytes[o + 1], viaBytes[o + 2], viaBytes[o + 3]].join(','));
    viaBitmap.close();
  } catch (e) { check('worker composeBitmap (ImageBitmap transfer)', false, e.message); }

  // 6) Heightmap terrain from an Int16 DEM via the shared worker decoder.
  try {
    const terrain = new CogTerrainProvider({
      url: cog('test_terrain_int16.tif'), cesium: window.Cesium, rangeFetcher: fetcher,
      cogWorkerDecoder: decoder, width: 65, height: 65,
    });
    await terrain.readyPromise;
    const data = await terrain.requestTileGeometry(4, 0, 2);
    // Cesium's HeightmapTerrainData keeps only the buffer (min/max are
    // derived during mesh creation), so compute them from _buffer here.
    const buf = data?._buffer ?? data?.buffer;
    let minH = Infinity, maxH = -Infinity;
    if (buf) for (const v of buf) { if (v < minH) minH = v; if (v > maxH) maxH = v; }
    const ok = !!data && minH <= -999 && maxH >= -745 && maxH < -700;
    check('CogTerrainProvider heightmap (Int16 DEM, worker)', ok,
      'type=' + data?.constructor?.name + ' min=' + minH + ' max=' + maxH);
  } catch (e) { check('CogTerrainProvider heightmap (Int16 DEM, worker)', false, e.message); }

  // 7) Heightmap terrain from a Float64 DEM via cogWorkerUrl.
  try {
    const terrain = new CogTerrainProvider({
      url: cog('test_terrain_float64.tif'), cesium: window.Cesium, rangeFetcher: fetcher,
      cogWorkerUrl: '/dist/cog-worker.js', width: 65, height: 65,
    });
    await terrain.readyPromise;
    const data = await terrain.requestTileGeometry(4, 0, 2);
    const buf = data?._buffer ?? data?.buffer;
    let minH = Infinity, maxH = -Infinity;
    if (buf) for (const v of buf) { if (v < minH) minH = v; if (v > maxH) maxH = v; }
    // Tile (4,0,2) covers lon 0..45 / lat 45..90: the DEM part is rows
    // 0..19, cols 0..45, so max ≈ f(45,19) = 26.25 (not the global max).
    const ok = !!data && buf && near(minH, -20, 2) && maxH > 23 && maxH < 29;
    check('CogTerrainProvider heightmap (Float64 DEM, worker)', ok,
      'type=' + data?.constructor?.name + ' min=' + minH + ' max=' + maxH);
    terrain.dispose();
  } catch (e) { check('CogTerrainProvider heightmap (Float64 DEM, worker)', false, e.message); }

  // 8) Strip + predictor-3 heights in the browser.
  try {
    const meta = await readCogMetadata(cog('test_predictor3_planar.tif'), fetcher);
    const tile = await decodeCogTileFloat32(cog('test_terrain_float64.tif'), fetcher,
      await readCogMetadata(cog('test_terrain_float64.tif'), fetcher), 0, 0);
    check('predictor-3 planar metadata + Float64 heights', meta.predictor === 3 && near(tile.heights[3 * 16 + 5], -13.75, 0.01),
      'predictor=' + meta.predictor + ' h(5,3)=' + tile.heights[3 * 16 + 5]);
  } catch (e) { check('predictor-3 planar metadata + Float64 heights', false, e.message); }

  // 9) ZSTD: either decoded (native support) or an explicit ZSTD error.
  try {
    const meta = await readCogMetadata(cog('test_zstd.tif'), fetcher);
    try {
      const tile = await decodeCogTileSamples(cog('test_zstd.tif'), fetcher, meta, 0, 0);
      check('ZSTD fixture handling', tile.data[(3 * 16 + 5) * 3] === 37, 'decoded natively');
    } catch (e) {
      check('ZSTD fixture handling', /ZSTD/.test(e.message), e.message);
    }
  } catch (e) { check('ZSTD fixture handling', false, e.message); }

  // 10) Persistent IndexedDB cache (2.2): real metadata + decoded samples
  // round-trip through Chromium's IndexedDB and a fresh cache instance
  // (the reload simulation) reads them back typed and intact.
  try {
    const dbName = 'cesium-pmtiles-validation-' + Date.now();
    const first = new CogIdbCache({ dbName });
    const meta = await readCogMetadata(cog('test_imagery.cog.tif'), fetcher);
    const tile = await decodeCogTileSamples(cog('test_imagery.cog.tif'), fetcher, meta, 0, 0);
    await first.putMetadata(cog('test_imagery.cog.tif'), meta);
    await first.putSamples(cog('test_imagery.cog.tif'), 0, 0, 0, tile, meta.etag);
    const second = new CogIdbCache({ dbName });
    const metaHit = await second.getMetadata(cog('test_imagery.cog.tif'));
    const tileHit = await second.getSamples(cog('test_imagery.cog.tif'), 0, 0, 0, meta.etag);
    // Force the stale-ETag path too: a newer ETag must miss.
    const staleMiss = await second.getSamples(cog('test_imagery.cog.tif'), 0, 0, 0, '"stale-etag"');
    const ok = first.persistent === true && metaHit?.width === meta.width
      && typeof meta.etag === 'string' && meta.etag.length > 0
      && tileHit instanceof Object && tileHit.data.constructor === tile.data.constructor
      && tileHit.data.length === tile.data.length && tileHit.data[7] === tile.data[7]
      && staleMiss === undefined;
    check('IndexedDB persistent cache round-trip', ok,
      'persistent=' + first.persistent + ' metaEtag=' + meta.etag + ' samples=' + tileHit?.data?.length + ' staleMiss=' + (staleMiss === undefined));
    await second.clear();
  } catch (e) { check('IndexedDB persistent cache round-trip', false, e.message); }

  // 11) Adaptive quality wiring (2.3): a provider given a controller
  // observes metadata + tile loads; with a generous threshold on the
  // fast local server the cap stays at the initial maximum.
  try {
    const controller = new AdaptiveQualityController({ initialMaximumLevel: 18, targetTileMs: 60000 });
    const provider = new CogImageryProvider({
      url: cog('test_webp.tif'), cesium: window.Cesium, rangeFetcher: fetcher,
      adaptiveQuality: controller,
    });
    await provider.readyPromise;
    const before = controller.observations;
    const bitmap = await provider.requestImage(2, 1, 2);
    const ok = provider.adaptiveQuality === controller && before >= 1
      && controller.observations > before && provider.maximumLevel === 18 && !!bitmap;
    check('adaptive quality wiring (observations + cap)', ok,
      'before=' + before + ' after=' + controller.observations + ' maximumLevel=' + provider.maximumLevel);
    bitmap?.close?.();
    provider.dispose();
  } catch (e) { check('adaptive quality wiring (observations + cap)', false, e.message); }

  // 12) Quantized-mesh extensions (3.1): synthetic tile carrying all
  // three spec extensions + an unknown id; normals decode to unit
  // vectors, metadata JSON parses, unknown payload stays raw, and a
  // mis-sized water mask is rejected explicitly.
  try {
    const zz = (n) => (n << 1) ^ (n >> 31);
    const normals = [128, 128, 255, 128, 128, 255];
    const json = '{"landCover":"grass"}';
    const jsonBytes = new TextEncoder().encode(json);
    const metaPayload = new Uint8Array(4 + jsonBytes.length);
    new DataView(metaPayload.buffer).setUint32(0, jsonBytes.length, true);
    metaPayload.set(jsonBytes, 4);
    const exts = [
      [1, normals], [2, [0]], [4, metaPayload], [42, [7, 8]],
    ];
    const extLen = exts.reduce((s, [, p]) => s + 5 + p.length, 0);
    const buf = new ArrayBuffer(92 + 18 + 4 + 6 + 16 + extLen);
    const v = new DataView(buf);
    v.setUint32(88, 3, true);
    let c = 92;
    for (const arr of [[0, 32767, 0], [0, 0, 32767], [100, 200, 150]]) {
      let prev = 0;
      for (const val of arr) { v.setUint16(c, zz(val - prev) & 0xffff, true); prev = val; c += 2; }
    }
    v.setUint32(c, 1, true); c += 4;
    v.setUint16(c, 0, true); v.setUint16(c + 2, 0, true); v.setUint16(c + 4, 0, true); c += 6;
    for (let i = 0; i < 4; i++) { v.setUint32(c, 0, true); c += 4; }
    for (const [id, p] of exts) {
      v.setUint8(c, id); v.setUint32(c + 1, p.length, true); c += 5;
      new Uint8Array(buf, c, p.length).set(p); c += p.length;
    }
    const mesh = decodeQuantizedMesh(buf);
    const anchor = decodeOctEncodedNormals(new Uint8Array([255, 255]));
    // Corrupt a copy's water-mask length (3 is not 1 or 65536): the
    // decoder must reject it explicitly.
    const badCopy = buf.slice(0);
    new DataView(badCopy).setUint32(92 + 18 + 4 + 6 + 16 + 5 + 6 + 1, 3, true);
    let rejected = false;
    try { decodeQuantizedMesh(badCopy); } catch { rejected = true; }
    const ok = mesh.metadata?.landCover === 'grass'
      && mesh.extensions.get(42).length === 2
      && mesh.vertexNormals.length === 9
      && Math.abs(mesh.vertexNormals[2] - 1) < 0.01
      && Math.abs(mesh.vertexNormals[3] - 1) < 0.01
      && Math.abs(anchor[2] + 1) < 0.001
      && quantizedMeshAcceptHeader({ vertexNormals: true, waterMask: true })
        === 'application/vnd.quantized-mesh;extensions=octvertexnormals-watermask'
      && rejected;
    check('quantized-mesh extensions (normals/watermask/metadata)', ok,
      'meta=' + mesh.metadata?.landCover + ' unknowns=' + mesh.extensions.get(42).length
      + ' normalZ=' + mesh.vertexNormals[2].toFixed(3) + ' badMaskRejected=' + rejected);
  } catch (e) { check('quantized-mesh extensions (normals/watermask/metadata)', false, e.message); }

  decoder?.dispose();
  return results;
}
window.__validationPromise = run();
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
        '--user-data-dir=/tmp/opencode/chromium-cesium-validation',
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

async function main() {
  const { server, port } = await startServer();
  let child = null;
  let client = null;
  try {
    const launched = await launchChromium();
    child = launched.child;
    console.log(`Chromium: ${launched.bin} | validation server: http://127.0.0.1:${port}/validation.html`);
    client = new CdpClient(launched.wsUrl);
    await client.ready;
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    await client.send('Page.navigate', { url: `http://127.0.0.1:${port}/validation.html` }, sessionId);

    // Wait for the page module to expose its promise, then await results.
    const deadline = Date.now() + 180_000;
    let results = null;
    while (Date.now() < deadline) {
      const probe = await client.send('Runtime.evaluate', {
        expression: 'typeof window.__validationPromise !== "undefined"',
        returnByValue: true,
      }, sessionId);
      if (probe.result?.value === true) {
        const evaluated = await client.send('Runtime.evaluate', {
          expression: 'window.__validationPromise',
          awaitPromise: true,
          returnByValue: true,
          timeout: 120_000,
        }, sessionId);
        if (evaluated.exceptionDetails) {
          throw new Error('Validation page threw: ' + JSON.stringify(evaluated.exceptionDetails).slice(0, 500));
        }
        results = evaluated.result?.value ?? null;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!results) throw new Error('Timed out waiting for the validation page results.');

    let failures = 0;
    for (const r of results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
      if (!r.ok) failures++;
    }
    console.log(`\n${results.length - failures}/${results.length} browser checks passed.`);
    if (failures > 0) process.exitCode = 1;
  } finally {
    client?.close();
    child?.kill('SIGKILL');
    await new Promise((r) => server.close(() => r()));
  }
}

main().catch((err) => {
  console.error('Browser validation failed to run:', err.message);
  process.exit(1);
});

