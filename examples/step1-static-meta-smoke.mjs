/**
 * Step 1 smoke check (no browser/Cesium runtime required).
 *
 * Validates the Phase 1 static-hosting path for 3D Tiles 1.1 sharded PMTiles:
 * - reads `<dataset>.shards.json`
 * - resolves `tileset.json` via manifest `tileset_json` (static file)
 * - resolves a sample `sub/*.json` via manifest `meta_dir` (static files)
 *
 * This demonstrates the "without SQLite browser adapter" mode. The same dataset
 * can still use `meta_sqlite` as a fallback when JSON metadata files are absent.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShardedPMTilesSource } from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const manifestPath = path.resolve(repoRoot, 'examples/pmtiles_demo/buildings_3dtiles_fine_z17.shards.json');
const manifestUrl = `file://${manifestPath}`;

const fileFetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith('file://')) {
    throw new Error(`This smoke check only supports file:// URLs, got: ${url}`);
  }
  const p = fileURLToPath(url);
  const range = init?.headers?.Range ?? init?.headers?.range;
  if (range) {
    const m = /bytes=(\d+)-(\d+)/.exec(String(range));
    if (!m) return new Response('Bad Range', { status: 416 });
    const start = Number(m[1]);
    const end = Number(m[2]);
    const buf = await readFile(p);
    const slice = buf.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${buf.byteLength}`,
        'Content-Length': String(slice.byteLength),
      },
    });
  }
  const st = await stat(p);
  const buf = await readFile(p);
  return new Response(buf, { status: 200, headers: { 'Content-Length': String(st.size) } });
};

const source = new ShardedPMTilesSource(
  { url: manifestUrl, tileFormat: 'glb', yScheme: 'xyz' },
  { fetchImpl: fileFetch },
);

const root = await source.getMetadataResource('tileset.json');
const rootObj = typeof root === 'string' ? JSON.parse(root) : root;
if (!rootObj?.root) throw new Error('tileset.json did not contain a root node');

const sub = await source.getSubtileset('sub/14_16580_12637.json');
if (!sub) throw new Error('sub/14_16580_12637.json was not resolved');
const subObj = JSON.parse(new TextDecoder().decode(sub.data));
if (!subObj?.root) throw new Error('subtileset JSON missing root node');

console.log(JSON.stringify({
  ok: true,
  manifest: path.relative(repoRoot, manifestPath),
  tilesetJsonResolved: true,
  subtilesetResolved: sub.source,
  rootGeometricError: rootObj.geometricError ?? null,
  subGeometricError: subObj.root.geometricError ?? null,
}, null, 2));
