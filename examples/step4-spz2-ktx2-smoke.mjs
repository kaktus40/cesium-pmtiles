/**
 * End-to-end smoke script for 3D Tiles 1.1 advanced payloads (`KHR_gaussian_splatting`
 * SPZ2, `.ktx2` textures, `EXT_meshopt_compression` `.glb`, and `.subtree` implicit
 * tiling) streamed through both Mode A (`PMTilesSwRouter`) and Mode B
 * (`installPMTilesResourceHook` + `fetchPMTilesResourceBytes`).
 *
 * Run with:
 *   npm run build && node examples/step4-spz2-ktx2-smoke.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import {
  PMTilesSwRouter,
  ShardedPMTilesSource,
  fetchPMTilesResourceBytes,
  installPMTilesResourceHook,
  zxyToTileId,
} from '../dist/index.js';

// Minimal valid PMTiles v3 builder (single tile + header/root directory).
import { Buffer } from 'node:buffer';

function encodeVarint(n) {
  const out = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function buildSingleTileArchive(z, x, y, payload, tileType = 1) {
  const tileId = zxyToTileId(z, x, y);
  const dir = Buffer.from([
    ...encodeVarint(1),
    ...encodeVarint(tileId),
    ...encodeVarint(1),
    ...encodeVarint(payload.length),
    ...encodeVarint(1),
  ]);
  const rootDirOffset = 127n;
  const metaOffset = rootDirOffset + BigInt(dir.length);
  const meta = Buffer.from(JSON.stringify({ format: 'glb', asset: { version: '1.1' } }));
  const tileDataOffset = metaOffset + BigInt(meta.length);

  const header = Buffer.alloc(127);
  header.write('PMTiles', 0, 'ascii');
  header[7] = 3;
  header.writeBigUInt64LE(rootDirOffset, 8);
  header.writeBigUInt64LE(BigInt(dir.length), 16);
  header.writeBigUInt64LE(metaOffset, 24);
  header.writeBigUInt64LE(BigInt(meta.length), 32);
  header.writeBigUInt64LE(0n, 40);
  header.writeBigUInt64LE(0n, 48);
  header.writeBigUInt64LE(tileDataOffset, 56);
  header.writeBigUInt64LE(BigInt(payload.length), 64);
  header.writeBigUInt64LE(1n, 72);
  header.writeBigUInt64LE(1n, 80);
  header.writeBigUInt64LE(1n, 88);
  header[96] = 0; // clustered
  header[97] = 1; // internalCompression: none
  header[98] = 1; // tileCompression: none
  header[99] = tileType;
  header[100] = 0;
  header[101] = 14;
  return Buffer.concat([header, dir, meta, payload]);
}

// Synthetic payloads matching 3D Tiles 1.1 SPZ2 GLB, KTX2, and .subtree.
const rawGlbSpz2 = Buffer.from('glTF\x02\x00\x00\x00KHR_gaussian_splatting_compression_spz_2', 'latin1');
const gzGlbSpz2 = gzipSync(rawGlbSpz2);
const ktx2Bytes = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb]);
const subtreeBytes = Buffer.from([0x73, 0x75, 0x62, 0x74, 0x01, 0x00, 0x00, 0x00]);

const glbArchive = buildSingleTileArchive(14, 8296, 5635, gzGlbSpz2);
const ktxArchive = buildSingleTileArchive(14, 8296, 5635, ktx2Bytes);

const server = http.createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0];
  if (path === '/subtrees/0/0/0.subtree') {
    res.writeHead(200, { 'Content-Length': subtreeBytes.length });
    res.end(subtreeBytes);
    return;
  }
  const buf = path === '/splats.pmtiles' ? glbArchive : path === '/tex.pmtiles' ? ktxArchive : null;
  if (!buf) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  if (m) {
    const start = Number(m[1]);
    const end = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${buf.length}`,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
    });
    res.end(buf.subarray(start, end + 1));
  } else {
    res.writeHead(200, { 'Content-Length': buf.length });
    res.end(buf);
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  // Mode A: Service Worker Router
  const router = new PMTilesSwRouter({
    datasets: {
      splats: {
        url: `${base}/splats.pmtiles`,
        tileFormat: 'glb',
        yScheme: 'xyz',
        subtilesetBaseUrl: `${base}/`,
      },
      tex: { url: `${base}/tex.pmtiles`, tileFormat: 'ktx2', yScheme: 'xyz' },
    },
  });

  const glbRes = await router.handleRequest(new Request(`${base}/__pmtiles__/splats/14/8296/5635.glb`));
  assert.equal(glbRes.status, 200);
  assert.equal(glbRes.headers.get('Content-Type'), 'model/gltf-binary');
  assert.deepEqual(Buffer.from(await glbRes.arrayBuffer()), rawGlbSpz2);

  const ktxRes = await router.handleRequest(new Request(`${base}/__pmtiles__/tex/14/8296/5635.ktx2`));
  assert.equal(ktxRes.status, 200);
  assert.equal(ktxRes.headers.get('Content-Type'), 'image/ktx2');
  assert.deepEqual(Buffer.from(await ktxRes.arrayBuffer()), ktx2Bytes);

  const subRes = await router.handleRequest(new Request(`${base}/__pmtiles__/splats/subtrees/0/0/0.subtree`));
  assert.equal(subRes.status, 200);
  assert.equal(subRes.headers.get('Content-Type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await subRes.arrayBuffer()), subtreeBytes);

  // Mode B: Resource Hook + fetchPMTilesResourceBytes (for LBVH)
  const splatsSource = new ShardedPMTilesSource({
    url: `${base}/splats.pmtiles`,
    tileFormat: 'glb',
    yScheme: 'xyz',
    subtilesetBaseUrl: `${base}/`,
  });
  const registry = new Map([['splats', { source: splatsSource }]]);
  const FakeResource = function () {};
  FakeResource.prototype.fetch = async () => null;
  const uninstall = installPMTilesResourceHook(FakeResource, registry);
  try {
    const rawForLbvh = await fetchPMTilesResourceBytes('pmtiles://splats/14/8296/5635.glb', registry);
    assert.deepEqual(Buffer.from(rawForLbvh), rawGlbSpz2);
    const subForHook = await fetchPMTilesResourceBytes('pmtiles://splats/subtrees/0/0/0.subtree', registry);
    assert.deepEqual(Buffer.from(subForHook), subtreeBytes);
  } finally {
    uninstall();
  }

  console.log('OK: SPZ2 GLB (gzip), KTX2, and .subtree implicit tiling verified in Mode A & Mode B.');
} finally {
  server.closeAllConnections?.();
  server.close();
}
