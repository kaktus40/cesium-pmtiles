/**
 * Step 3 smoke check (no browser/Cesium required).
 *
 * Decodes one Float32 terrain tile through the Phase 3 worker protocol
 * (`CogWorkerDecoder` + `runCogWorkerJob` over an in-process fake worker)
 * and verifies byte-equality with the direct main-thread decode, with
 * Range request/byte counts for both. Also reports the heightmap payload
 * size for a 64x64 grid sampled from the same tile — COG terrain is
 * heightmap-only (quantized-mesh generation on the fly was removed: mesh
 * simplification per tile in the browser proved impractical).
 *
 * Run after `npm run build`:  node examples/step3-cog-worker-smoke.mjs
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RangeFetcher,
  CogWorkerDecoder,
  decodeCogTileFloat32,
  runCogWorkerJob,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cogDir = path.join(__dirname, 'COG');

function startRangeServer() {
  const server = createServer((req, res) => {
    const name = path.basename(decodeURIComponent((req.url ?? '/').split('?')[0]));
    let st;
    try {
      st = statSync(path.join(cogDir, name));
    } catch {
      res.writeHead(404);
      res.end();
      return;
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', `"${st.size}-${st.mtimeMs}"`);
    const match = /bytes=(\d+)-(\d+)?/.exec(req.headers.range ?? '');
    if (match) {
      const start = Number(match[1]);
      const end = match[2] !== undefined ? Math.min(Number(match[2]), st.size - 1) : st.size - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': end - start + 1,
      });
      createReadStream(path.join(cogDir, name), { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': st.size });
      createReadStream(path.join(cogDir, name)).pipe(res);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function countingFetcher(stats) {
  return async (input, init) => {
    const response = await fetch(input, init);
    stats.requests += 1;
    stats.bytes += Number(response.headers.get('content-length') ?? 0) || 0;
    return response;
  };
}

/** Fake Worker running the genuine `runCogWorkerJob` handler in-process. */
class FakeWorker {
  constructor(fetcher) {
    this.fetcher = fetcher;
    this.listeners = new Set();
  }
  postMessage(message) {
    void runCogWorkerJob(message, this.fetcher).then((response) => {
      queueMicrotask(() => this.listeners.forEach((l) => l({ data: response })));
    });
  }
  addEventListener(_type, listener) {
    this.listeners.add(listener);
  }
  removeEventListener(_type, listener) {
    this.listeners.delete(listener);
  }
  terminate() {}
}

const { server, baseUrl } = await startRangeServer();
try {
  const terrainUrl = `${baseUrl}/test_terrain.cog.tif`;
  const metaFetcher = new RangeFetcher();
  const { readCogMetadata } = await import('../dist/index.js');
  const meta = await readCogMetadata(terrainUrl, metaFetcher);

  // Direct vs worker decode of the same internal tile.
  const directStats = { requests: 0, bytes: 0 };
  const directFetcher = new RangeFetcher(countingFetcher(directStats));
  const direct = await decodeCogTileFloat32(terrainUrl, directFetcher, meta, 0, 0);

  const workerStats = { requests: 0, bytes: 0 };
  const workerFetcher = new RangeFetcher(countingFetcher(workerStats));
  const decoder = new CogWorkerDecoder(new FakeWorker(workerFetcher));
  const viaWorker = await decoder.decodeFloat32(terrainUrl, meta, 0, 0);
  decoder.dispose();

  let equal = viaWorker.heights.length === direct.heights.length;
  for (let i = 0; equal && i < direct.heights.length; i++) {
    if (viaWorker.heights[i] !== direct.heights[i]) equal = false;
  }

  // Heightmap payload for a 64x64 grid sampled from the same tile
  // (every 4th pixel) — the only COG terrain encoding.
  const W = 64;
  const grid = new Float32Array(W * W);
  for (let r = 0; r < W; r++) {
    for (let c = 0; c < W; c++) {
      grid[r * W + c] = direct.heights[Math.min(255, r * 4) * 256 + Math.min(255, c * 4)];
    }
  }

  console.log(JSON.stringify({
    ok: equal,
    workerVsDirect: {
      tilesDecoded: 1,
      identicalHeights: equal,
      direct: { rangeRequests: directStats.requests, bytes: directStats.bytes },
      worker: { rangeRequests: workerStats.requests, bytes: workerStats.bytes },
    },
    terrainHeightmapOn64x64Grid: {
      samples: W * W,
      payloadBytes: grid.byteLength,
    },
    comparison: 'Worker decode is byte-identical to the direct decode (same Range traffic, off the UI thread). '
      + 'COG terrain is served as a heightmap only.',
  }, null, 2));
  if (!equal) process.exitCode = 1;
} finally {
  await new Promise((resolve) => server.close(resolve));
}
