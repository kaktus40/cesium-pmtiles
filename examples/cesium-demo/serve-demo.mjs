import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const dataDirArgIdx = args.indexOf('--data-dir');
const cogDirArgIdx = args.indexOf('--cog-dir');
const repoRoot = resolve(import.meta.dirname, '../..');
const dataDir = resolve(
  (dataDirArgIdx !== -1 ? args[dataDirArgIdx + 1] : undefined) ??
    process.env.PMTILES_DATA_DIR ??
    join(repoRoot, 'examples/pmtiles_demo'),
);
const cogDir = resolve(
  (cogDirArgIdx !== -1 ? args[cogDirArgIdx + 1] : undefined) ??
    process.env.PMTILES_COG_DIR ??
    join(repoRoot, 'examples/COG'),
);
// Default port 18081 (8000-8081 are often taken by other local tooling);
// override with the PORT environment variable.
const port = Number(process.env.PORT ?? 18081);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pmtiles': 'application/octet-stream',
  '.sqlite': 'application/octet-stream',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const cesiumBuildDir = resolve(repoRoot, 'node_modules/cesium/Build/Cesium');

function resolveFilePath(urlPath) {
  if (urlPath === '/' || urlPath === '/index.html') {
    return join(import.meta.dirname, 'index.html');
  }
  if (
    urlPath === '/viewer.html' ||
    urlPath === '/paris.html' ||
    urlPath === '/cog.html' ||
    urlPath === '/phase3.html' ||
    urlPath === '/playground.html' ||
    urlPath === '/compat.html' ||
    urlPath === '/mvt-demo.html' ||
    urlPath === '/sensors.html' ||
    urlPath === '/verify-lots.html' ||
    urlPath === '/meta-sqlite.html'
  ) {
    // Cesium viewer itself plus the three phase host pages embedding it:
    // paris.html (Phase 1 — Paris PMTiles, Mode A/B tabs), cog.html
    // (Phase 2 — COG sub-case tabs), phase3.html (Phase 3 — Web Worker
    // tabs), playground.html (IMPROVEMENTS 3.2 — sandbox: any COG URL).
    // `/` above is the demo index presenting all phases.
    return join(import.meta.dirname, urlPath.slice(1));
  }
  if (urlPath === '/pmtiles-sw.js') {
    return join(repoRoot, 'dist/pmtiles-sw.js');
  }
  if (urlPath.startsWith('/dist/')) {
    return join(repoRoot, urlPath);
  }
  if (urlPath.startsWith('/cesium/')) {
    return join(cesiumBuildDir, urlPath.slice('/cesium/'.length));
  }
  if (urlPath.startsWith('/data/')) {
    return join(dataDir, urlPath.slice('/data/'.length));
  }
  if (urlPath.startsWith('/cog/')) {
    return join(cogDir, urlPath.slice('/cog/'.length));
  }
  if (urlPath === '/paris-cog' || urlPath === '/paris-cog/') {
    return join(repoRoot, 'examples/paris-cog/index.html');
  }
  if (urlPath.startsWith('/paris-cog/')) {
    // Standalone Paris COG example (examples/paris-cog/): its two ~48 MB
    // real-data COGs are also published on GitHub Pages under /paris-cog/
    // (the full site stays under the 1 GiB budget; see pages.yml).
    return join(repoRoot, 'examples/paris-cog', urlPath.slice('/paris-cog/'.length));
  }
  return null;
}

const server = createServer(async (req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, If-Modified-Since, If-Match, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, ETag');
  res.setHeader('Accept-Ranges', 'bytes');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let effectivePath = urlPath;
  if (urlPath.startsWith('/__auth__/')) {
    if (req.headers.authorization !== 'Bearer demo-token') {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
      return;
    }
    effectivePath = '/data/' + urlPath.slice('/__auth__/'.length);
  }

  // NOTE: deliberately no proxy endpoint. The demo must run unchanged on
  // static hosting (GitHub Pages), so COGs are always fetched by the browser
  // directly from their origin — shipped examples therefore only use
  // CORS-enabled buckets (Sentinel-2) or same-origin files.
  const filePath = resolveFilePath(effectivePath);
  if (!filePath) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  let st;
  try {
    st = statSync(filePath);
    if (!st.isFile()) throw new Error('Not a file');
  } catch {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.setHeader('Content-Type', contentType);
  res.setHeader('ETag', `"${st.size}-${Math.floor(st.mtimeMs)}"`);
  if (urlPath === '/pmtiles-sw.js' || urlPath === '/dist/pmtiles-sw.js') {
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-store');
  }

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
    if (start >= st.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { 'Content-Length': st.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`cesium-pmtiles demo available at http://localhost:${port}/ (or http://127.0.0.1:${port}/)`);
  console.log(`  Demo index:              http://127.0.0.1:${port}/`);
  console.log(`  Phase 1 (Paris PMTiles): http://127.0.0.1:${port}/paris.html`);
  console.log(`  Phase 2 (COG gallery):   http://127.0.0.1:${port}/cog.html`);
  console.log(`  Phase 3 (Web Worker):    http://127.0.0.1:${port}/phase3.html`);
  console.log(`  Playground (any COG):    http://127.0.0.1:${port}/playground.html`);
  console.log(`  Viewer (advanced):       http://127.0.0.1:${port}/viewer.html`);
  console.log(`  Paris COG (real IGN data): http://127.0.0.1:${port}/paris-cog/`);
  console.log(`Archives directory (/data/): ${dataDir}`);
  console.log(`COG directory (/cog/): ${cogDir}`);
  if (!existsSync(join(cesiumBuildDir, 'Cesium.js'))) {
    console.warn(`Warning: Cesium build not found at ${cesiumBuildDir}. Install the 'cesium' package for the local/offline demo.`);
  }
});
