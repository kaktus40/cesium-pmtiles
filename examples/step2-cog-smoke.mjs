/**
 * Step 2 smoke check + with/without comparison (no browser/Cesium required).
 *
 * Serves the bundled synthetic COGs in `examples/COG/` over a throwaway
 * localhost HTTP Range server, then decodes one internal tile three ways:
 *   1. single-file imagery COG (`test_imagery.cog.tif`, 8-bit RGB);
 *   2. three single-band uint16 COGs composed as natural colour
 *      (`test_s2_{red,green,blue}.cog.tif`, Sentinel-2-shaped UTM layout);
 *   3. Float32 terrain COG (`test_terrain.cog.tif`).
 *
 * A counting fetch wrapper records how many Range requests and bytes each
 * mode needed, so the trade-off called out in AGENTS.md §5 is printed
 * instead of asserted: band composition costs one header read + one tile
 * read per band file, while a single RGB COG costs one of each.
 *
 * Run after `npm run build`:  node examples/step2-cog-smoke.mjs
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RangeFetcher,
  decodeCogTile,
  decodeCogTileFloat32,
  decodeCogTileSamples,
  readCogMetadata,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const cogDir = path.join(repoRoot, 'examples/COG');

const COMPRESSION_NAMES = { 1: 'None', 5: 'LZW', 8: 'Deflate', 32773: 'PackBits' };

function startRangeServer() {
  const server = createServer((req, res) => {
    const name = path.basename(decodeURIComponent((req.url ?? '/').split('?')[0]));
    const filePath = path.join(cogDir, name);
    let st;
    try {
      st = statSync(filePath);
    } catch {
      res.writeHead(404);
      res.end();
      return;
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', `"${st.size}-${st.mtimeMs}"`);
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
      if (!match) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] !== undefined ? Math.min(Number(match[2]), st.size - 1) : st.size - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': end - start + 1,
      });
      createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': st.size });
      createReadStream(filePath).pipe(res);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Could not start local COG server');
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

function describeMeta(meta) {
  return {
    widthPx: meta.width,
    heightPx: meta.height,
    tileWidthPx: meta.tileWidth,
    tileLengthPx: meta.tileLength,
    compression: COMPRESSION_NAMES[meta.compression] ?? String(meta.compression),
    predictor: meta.predictor,
    samplesPerPixel: meta.samplesPerPixel,
    bitsPerSample: meta.bitsPerSample,
    crsKind: meta.crs?.kind ?? null,
  };
}

function centerIndex(width, height) {
  return ((height >> 1) * width + (width >> 1));
}

const { server, baseUrl } = await startRangeServer();
try {
  // Mode 1: one single-file RGB imagery COG.
  const singleStats = { requests: 0, bytes: 0 };
  const singleFetcher = new RangeFetcher(countingFetcher(singleStats));
  const singleUrl = `${baseUrl}/test_imagery.cog.tif`;
  const singleMeta = await readCogMetadata(singleUrl, singleFetcher);
  const singleTile = await decodeCogTile(singleUrl, singleFetcher, singleMeta, 0, 0);
  const singleCenter = centerIndex(singleTile.width, singleTile.height) * 4;

  // Mode 2: three single-band uint16 COGs composed as natural colour.
  const bandStats = { requests: 0, bytes: 0 };
  const bandFetcher = new RangeFetcher(countingFetcher(bandStats));
  const bandFiles = ['test_s2_red.cog.tif', 'test_s2_green.cog.tif', 'test_s2_blue.cog.tif'];
  const bandCenterSamples = [];
  let bandMeta = null;
  for (const file of bandFiles) {
    const url = `${baseUrl}/${file}`;
    const meta = await readCogMetadata(url, bandFetcher);
    bandMeta = meta;
    const tile = await decodeCogTileSamples(url, bandFetcher, meta, 0, 0);
    bandCenterSamples.push(tile.data[centerIndex(tile.width, tile.height)]);
  }
  const STRETCH_MAX = 3000;
  const bandCenterRgb = bandCenterSamples.map((v) => Math.min(255, Math.round((v / STRETCH_MAX) * 255)));

  // Mode 3: Float32 DEM tile (terrain path).
  const terrainStats = { requests: 0, bytes: 0 };
  const terrainFetcher = new RangeFetcher(countingFetcher(terrainStats));
  const terrainUrl = `${baseUrl}/test_terrain.cog.tif`;
  const terrainMeta = await readCogMetadata(terrainUrl, terrainFetcher);
  const terrainTile = await decodeCogTileFloat32(terrainUrl, terrainFetcher, terrainMeta, 0, 0);
  let min = Infinity;
  let max = -Infinity;
  for (const h of terrainTile.heights) {
    if (h < min) min = h;
    if (h > max) max = h;
  }

  console.log(JSON.stringify({
    ok: true,
    server: 'ephemeral localhost HTTP Range server over examples/COG/',
    singleFileMode: {
      file: 'test_imagery.cog.tif',
      filesRead: 1,
      metadata: describeMeta(singleMeta),
      rangeRequests: singleStats.requests,
      bytesTransferred: singleStats.bytes,
      decodedTilePx: [singleTile.width, singleTile.height],
      centerPixelRgba: Array.from(singleTile.rgba.slice(singleCenter, singleCenter + 4)),
    },
    bandCompositeMode: {
      files: bandFiles,
      filesRead: 3,
      metadata: describeMeta(bandMeta),
      rangeRequests: bandStats.requests,
      bytesTransferred: bandStats.bytes,
      uint16StretchMax: STRETCH_MAX,
      centerPixelRgbStretched: bandCenterRgb,
    },
    terrainMode: {
      file: 'test_terrain.cog.tif',
      metadata: describeMeta(terrainMeta),
      rangeRequests: terrainStats.requests,
      bytesTransferred: terrainStats.bytes,
      decodedTilePx: [terrainTile.width, terrainTile.height],
      heightRangeMeters: [Number(min.toFixed(3)), Number(max.toFixed(3))],
      centerHeightMeters: Number(terrainTile.heights[centerIndex(terrainTile.width, terrainTile.height)].toFixed(3)),
    },
    comparison: 'Single-file mode: 1 header read + 1 tile read total. Band mode: the same per file, x3 files — '
      + 'the price of composing natural colour from separate Sentinel-2 bands without a pre-composited TCI.',
  }, null, 2));
} finally {
  await new Promise((resolve) => server.close(resolve));
}
