#!/usr/bin/env node
/**
 * Validate the Paris PMTiles datasets (terrain, imagery, buildings)
 * against the tile-addressing contract the demo relies on.
 *
 * Why this exists: a PMTiles archive whose Hilbert `tile_id`s were
 * computed with a non-standard curve still opens fine (header,
 * metadata and subtileset JSON all parse), and its payloads are all
 * present — but no reader can find any tile by `(z, x, y)`, so the
 * demo gets 404s for every buildings GLB and terrain tile while
 * looking perfectly healthy from the outside. This script is the
 * regeneration acceptance gate: it samples real GLB URIs from each
 * buildings variant's static subtilesets (solid, fine z18, draped)
 * and real tile coordinates from the terrain `layer.json`
 * availability ranges plus the imagery `tilemapresource.xml`
 * bounding-box centre, then asserts that
 * `ShardedPMTilesSource.getTile` returns a payload with the expected
 * magic (`glTF` for buildings, `RIFF` for WebP imagery, non-empty for
 * quantized-mesh terrain). A Hilbert-addressing regression fails
 * every buildings/terrain sample loudly instead of shipping 404s.
 *
 * Usage:
 *   npm run build && node scripts/validate-paris-datasets.mjs [--base-url=<url>]
 *
 * By default the script spawns `examples/cesium-demo/serve-demo.mjs`
 * (port from `VALIDATE_PORT`, default 18096) and validates the local
 * files under `examples/pmtiles_demo/`. `--base-url=<url>` instead
 * validates an already-running server or the public R2 bucket, e.g.
 * `--base-url=https://pub-…r2.dev/data` (the published copy) — the
 * sample coordinates still come from the local subtilesets/metadata,
 * which the bucket mirrors byte-for-byte.
 *
 * Exit: 0 = every sample hit with the expected magic, 1 otherwise.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ShardedPMTilesSource } from '../dist/core/index.js';

const repoRoot = resolve(import.meta.dirname, '..');
if (!existsSync(join(repoRoot, 'dist/core/index.js'))) {
  console.error('dist/ build not found. Run `npm run build` first.');
  process.exit(1);
}

const baseUrlArg = process.argv.find((a) => a.startsWith('--base-url='));
const port = Number(process.env.VALIDATE_PORT ?? 18096);

let server = null;
let base;
if (baseUrlArg) {
  base = baseUrlArg.slice('--base-url='.length).replace(/\/$/, '');
} else {
  server = spawn('node', ['examples/cesium-demo/serve-demo.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  base = `http://127.0.0.1:${port}/data`;
  let up = false;
  for (let attempt = 0; attempt < 60 && !up; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/playground.html`);
      up = res.ok;
    } catch { /* server not up yet */ }
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  if (!up) {
    console.error(`serve-demo.mjs did not come up on port ${port}.`);
    server.kill('SIGKILL');
    process.exit(1);
  }
}

/**
 * Return the effective tile payload bytes. PMTiles archives return the
 * stored payload plus an `isGzipped` flag; buildings GLB payloads are
 * stored gzip-compressed (header `tileCompression = gzip`), so the
 * `glTF` magic is only visible after decompression — the same
 * decompression the Cesium/SW consumers perform before handing bytes
 * to Cesium. Imagery WebP tiles are stored uncompressed.
 */
function effectiveBytes(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return gunzipSync(bytes);
  }
  return bytes;
}

/** Decode a tile payload's first 4 bytes as ASCII (magic check). */
function magicOf(data) {
  const bytes = effectiveBytes(data);
  return new TextDecoder().decode(bytes.slice(0, 4));
}

/**
 * GLB sample coordinates for one buildings variant: walk three static
 * subtileset files (first/middle/last) of its `*_meta/sub/` tree and
 * take the first content URI of each (`../<z>/<x>/<y>.glb`).
 */
function buildingsSamples(metaDir) {
  const subDir = join(repoRoot, 'examples/pmtiles_demo', metaDir, 'sub');
  const files = readdirSync(subDir).sort();
  const picks = [files[0], files[Math.floor(files.length / 2)], files[files.length - 1]];
  const samples = [];
  for (const file of picks) {
    const parsed = JSON.parse(readFileSync(join(subDir, file), 'utf8'));
    const uris = [];
    const walk = (node) => {
      const uri = node?.content?.uri;
      if (uri) uris.push(uri);
      for (const child of node?.children ?? []) walk(child);
    };
    walk(parsed.root);
    const match = uris[0]?.match(/(\d+)\/(\d+)\/(\d+)\.glb/);
    if (match) samples.push({ z: Number(match[1]), x: Number(match[2]), y: Number(match[3]) });
  }
  return samples;
}

/**
 * Sample coordinates from a `layer.json` availability object: the
 * first tile of the first and last ranges at the deepest zoom.
 */
function layerSamples(layerJson) {
  const available = layerJson?.available ?? [];
  const z = available.length - 1;
  const ranges = available[z] ?? [];
  if (!ranges.length) return [];
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  return [
    { z, x: first.startX, y: first.startY },
    { z, x: last.endX, y: last.endY },
  ];
}

/**
 * Sample coordinate for the imagery dataset: the TMS tile containing
 * the centre of the EPSG:3857 bounding box declared in its embedded
 * `tilemapresource.xml`. Imagery has no `layer.json` availability, and
 * the bounding-box corners must not be sampled — the rectangular bbox
 * includes no-data corners outside the irregular ortho footprint,
 * whereas the centre (Paris) is covered.
 */
function imagerySamples(tilemapXml, maxZoom) {
  const match = typeof tilemapXml === 'string'
    ? tilemapXml.match(/<BoundingBox[^>]*minx="([^"]+)"[^>]*miny="([^"]+)"[^>]*maxx="([^"]+)"[^>]*maxy="([^"]+)"/)
    : null;
  if (!match) return [];
  const [minx, miny, maxx, maxy] = match.slice(1).map(Number);
  const origin = 20037508.342789244;
  const span = 2 * origin;
  const n = 2 ** maxZoom;
  const clampTile = (value) => Math.min(n - 1, Math.max(0, Math.floor(value)));
  return [{
    z: maxZoom,
    x: clampTile((((minx + maxx) / 2) + origin) / span * n),
    y: clampTile((((miny + maxy) / 2) + origin) / span * n),
  }];
}

const results = [];
function report(name, ok, detail) {
  results.push([name, ok, detail]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

try {
  // Buildings variants (solid / fine z18 / draped): GLB payloads must
  // be reachable at the exact (z, x, y) their subtilesets advertise.
  const variants = [
    ['buildings_3dtiles.shards.json', 'buildings_3dtiles_meta'],
    ['buildings_3dtiles_fine_z18.shards.json', 'buildings_3dtiles_fine_z18_meta'],
    ['buildings_3dtiles_drape.shards.json', 'buildings_3dtiles_drape_meta'],
  ];
  for (const [manifest, metaDir] of variants) {
    const source = new ShardedPMTilesSource({
      url: `${base}/${manifest}`,
      tileFormat: 'glb',
      yScheme: 'xyz',
    });
    for (const { z, x, y } of buildingsSamples(metaDir)) {
      let detail;
      let ok = false;
      try {
        const tile = await source.getTile(z, x, y, 'xyz');
        if (!tile) detail = `MISS at ${z}/${x}/${y}`;
        else {
          const payload = effectiveBytes(tile.data);
          const magic = new TextDecoder().decode(payload.slice(0, 4));
          ok = magic === 'glTF';
          detail = `${ok ? 'HIT' : 'HIT but magic ' + magic} at ${z}/${x}/${y} (${payload.byteLength} bytes decompressed, ${tile.data.byteLength} stored)`;
        }
      } catch (error) {
        detail = `ERROR at ${z}/${x}/${y}: ${error instanceof Error ? error.message : String(error)}`;
      }
      report(`${manifest} ${z}/${x}/${y}`, ok, detail);
    }
  }

  // Terrain: quantized-mesh tiles sampled from layer.json ranges.
  const terrainSource = new ShardedPMTilesSource({
    url: `${base}/terrain_1m_z18.pmtiles`,
    tileFormat: 'terrain',
    yScheme: 'tms',
  });
  const terrainLayerRaw = await terrainSource.getMetadataResource('layer.json');
  const terrainLayer = typeof terrainLayerRaw === 'string' ? JSON.parse(terrainLayerRaw) : terrainLayerRaw;
  for (const { z, x, y } of layerSamples(terrainLayer)) {
    const tile = await terrainSource.getTile(z, x, y, 'tms');
    report(
      `terrain_1m_z18.pmtiles ${z}/${x}/${y}`,
      Boolean(tile && tile.data.byteLength > 0),
      tile ? `HIT (${tile.data.byteLength} bytes)` : `MISS at ${z}/${x}/${y}`,
    );
  }

  // Imagery: WebP tile at the tilemapresource.xml bbox centre (`RIFF` magic).
  // A missing manifest must fail this check, not crash the whole run:
  // publishing then would ship a demo whose imagery layer 404s.
  try {
    const imagerySource = new ShardedPMTilesSource({
      url: `${base}/imagery_15cm_z18.shards.json`,
      tileFormat: 'webp',
      yScheme: 'tms',
    });
    const imageryHeader = await imagerySource.getHeader();
    const tilemapXml = await imagerySource.getMetadataResource('tilemapresource.xml');
    const imageryTileSamples = imagerySamples(tilemapXml, imageryHeader.maxZoom);
    if (imageryTileSamples.length === 0) {
      report('imagery_15cm_z18 tilemapresource.xml', false, 'no EPSG:3857 BoundingBox found — cannot sample a tile');
    }
    for (const { z, x, y } of imageryTileSamples) {
      const tile = await imagerySource.getTile(z, x, y, 'tms');
      const magic = tile ? magicOf(tile.data) : null;
      report(
        `imagery_15cm_z18 ${z}/${x}/${y}`,
        magic === 'RIFF',
        tile ? `magic=${magic} (${tile.data.byteLength} bytes)` : `MISS at ${z}/${x}/${y}`,
      );
    }
  } catch (error) {
    report(
      'imagery_15cm_z18',
      false,
      `ERROR loading imagery dataset: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
} finally {
  if (server) server.kill('SIGKILL');
}

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} dataset validation checks passed.`);
process.exitCode = failed === 0 ? 0 : 1;
