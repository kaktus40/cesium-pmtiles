import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const dataDirArgIdx = args.indexOf('--data-dir');
const dataDir2ArgIdx = args.indexOf('--data-dir2');
const repoRoot = resolve(import.meta.dirname, '../..');
const dataDir = resolve(
  (dataDirArgIdx !== -1 ? args[dataDirArgIdx + 1] : undefined) ??
    process.env.PMTILES_DATA_DIR ??
    join(repoRoot, 'examples/pmtiles_demo'),
);
const dataDir2 = resolve(
  (dataDir2ArgIdx !== -1 ? args[dataDir2ArgIdx + 1] : undefined) ??
    process.env.PMTILES_DATA_DIR2 ??
    join(repoRoot, 'examples/pmtiles_demo2'),
);
const port = Number(process.env.PORT ?? 8080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pmtiles': 'application/octet-stream',
  '.sqlite': 'application/octet-stream',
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
  if (urlPath === '/pmtiles-sw.js') {
    return join(repoRoot, 'dist/pmtiles-sw.js');
  }
  if (urlPath.startsWith('/dist/')) {
    return join(repoRoot, urlPath);
  }
  if (urlPath.startsWith('/cesium/')) {
    return join(cesiumBuildDir, urlPath.slice('/cesium/'.length));
  }
  if (urlPath.startsWith('/data2/')) {
    return join(dataDir2, urlPath.slice('/data2/'.length));
  }
  if (urlPath.startsWith('/data/')) {
    return join(dataDir, urlPath.slice('/data/'.length));
  }
  return null;
}

const server = createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, If-Modified-Since, If-Match');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, ETag');
  res.setHeader('Accept-Ranges', 'bytes');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const filePath = resolveFilePath(urlPath);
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
  console.log(`Archives directory (/data/): ${dataDir}`);
  console.log(`Archives directory (/data2/): ${dataDir2}`);
  if (!existsSync(join(cesiumBuildDir, 'Cesium.js'))) {
    console.warn(`Warning: Cesium build not found at ${cesiumBuildDir}. Install the 'cesium' package for the local/offline demo.`);
  }
});
