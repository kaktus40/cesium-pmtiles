#!/usr/bin/env node
/**
 * Bundle-split smoke check (IMPROVEMENTS 1.3): verifies that the built
 * `dist/pmtiles.js` import graph contains NO COG decoder code (so
 * PMTiles-only consumers never ship it), while `dist/cog.js` does
 * contain the COG stack. Prints the byte size of each entry graph and
 * enforces a per-entry size budget (measured baseline + ~10% headroom,
 * rounded): a sudden graph growth — e.g. a barrel import dragging a
 * new stack into an entry — fails here instead of shipping unnoticed.
 * Budgets are ratchets: raise them only deliberately, with the growth
 * explained in the commit message.
 *
 * Usage:  npm run build && npm run test:bundle
 * Exit:   0 = split verified and within budgets, 1 = leak, budget
 *         exceeded, or missing build artifacts.
 * Wired into CI (after the build step) and into the release workflow
 * (before `npm publish`), so a leak blocks publication.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(root, 'dist');

/** Distinctive COG-only identifiers that survive bundling (no minify). */
const COG_MARKERS = [
  'CogImageryProvider',
  'CogTerrainProvider',
  'readCogMetadata',
  'decodeCogTile',
  'TiffCompression',
];

/**
 * Collect every file reachable from `entry` by following relative
 * ESM imports (`from "./chunk-.js"`, bare `import "./chunk-.js"`).
 * @param {string} entry absolute path of the entry file
 * @returns {Set<string>} absolute paths in the entry graph
 */
function entryGraph(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:from|import|export)\s*['"](\.[^'"]+)['"]/g)) {
      stack.push(normalize(join(dirname(file), match[1])));
    }
  }
  return seen;
}

/**
 * Report graph size and COG-marker hits for one entry.
 * @param {string} entry absolute path of the entry file
 * @returns {{ files: number, bytes: number, markers: string[] }}
 */
function analyse(entry) {
  const graph = entryGraph(entry);
  let bytes = 0;
  const markers = [];
  for (const file of graph) {
    bytes += statSync(file).size;
    const source = readFileSync(file, 'utf8');
    for (const marker of COG_MARKERS) {
      if (source.includes(marker)) markers.push(`${marker} in ${file.replace(DIST, 'dist')}`);
    }
  }
  return { files: graph.size, bytes, markers };
}

function main() {
  // Budgets = measured graph bytes at introduction (2026-12, v0.4.0:
  // 91226 / 177280 / 242872 / 258406) + ~10% headroom, rounded up.
  const entries = [
    { label: 'dist/pmtiles.js (PMTiles-only)', file: join(DIST, 'pmtiles.js'), budgetBytes: 100_000 },
    { label: 'dist/cog.js (COG-only)', file: join(DIST, 'cog.js'), budgetBytes: 195_000 },
    { label: 'dist/cesium/index.js (full Cesium)', file: join(DIST, 'cesium', 'index.js'), budgetBytes: 267_000 },
    { label: 'dist/index.js (root, full API)', file: join(DIST, 'index.js'), budgetBytes: 284_000 },
  ];
  for (const { file } of entries) {
    if (!existsSync(file)) {
      console.error(`Missing build artifact: ${file} — run \`npm run build\` first.`);
      process.exit(1);
    }
  }

  // Side-by-side comparison (AGENTS.md §5): bytes shipped per entry and
  // whether the COG decoder is part of the graph.
  const results = new Map();
  let budgetFailed = false;
  console.log('Entry graph sizes (raw bytes, sum of entry + shared chunks):');
  for (const { label, file, budgetBytes } of entries) {
    const r = analyse(file);
    results.set(file, r);
    const cog = r.markers.length > 0 ? 'includes COG decoder' : 'no COG code';
    console.log(`  ${label.padEnd(38)} ${r.files} files, ${String(r.bytes).padStart(7)} bytes (budget ${budgetBytes}) — ${cog}`);
    if (r.bytes > budgetBytes) {
      console.error(`FAIL: ${label} graph is ${r.bytes} bytes, over its ${budgetBytes}-byte budget.`);
      budgetFailed = true;
    }
  }

  const pmtiles = results.get(join(DIST, 'pmtiles.js'));
  const cog = results.get(join(DIST, 'cog.js'));

  let failed = false;
  if (pmtiles.markers.length > 0) {
    console.error('FAIL: COG code leaked into the pmtiles graph:');
    for (const m of pmtiles.markers) console.error(`  - ${m}`);
    failed = true;
  } else {
    console.log('OK: no COG markers in the pmtiles graph.');
  }
  if (cog.markers.length === 0) {
    console.error('FAIL: cog graph has no COG markers — entry may be broken.');
    failed = true;
  } else {
    console.log('OK: COG markers present in the cog graph.');
  }
  process.exit(failed || budgetFailed ? 1 : 0);
}

main();
