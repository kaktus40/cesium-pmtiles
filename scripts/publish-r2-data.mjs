#!/usr/bin/env node
/**
 * Publish the heavy demo resources to the Cloudflare R2 bucket, so GitHub
 * Pages only ships the HTML/JS shell (see `.env` for bucket URLs + the
 * `pages.yml` note). Uploads, via Wrangler (`wrangler r2 object put
 * --remote`, multipart-aware — `--remote` is required, otherwise Wrangler
 * writes to its local Miniflare simulation only):
 *
 *   examples/pmtiles_demo/*        -> data/*         (Paris PMTiles dataset)
 *   examples/paris-cog/*.cog.tif   -> paris-cog/*    (real IGN ortho + DEM COGs)
 *   examples/COG/<demo fixtures>   -> cog/*          (the files pages.yml used to copy)
 *
 * … i.e. exactly the resources `pages.yml` previously `cp`-ed into `_site`,
 * keeping the same key layout the demo pages reference (`data/…` etc.).
 *
 * Configuration comes from the gitignored `.env` at the repo root
 * (`R2_BUCKET`, `R2_PUBLIC_URL`, optionally `CLOUDFLARE_API_TOKEN`).
 * Authentication is either a prior `npx wrangler login` (OAuth, stored
 * outside the repo) or `CLOUDFLARE_API_TOKEN` in `.env`. Re-running is
 * idempotent: objects are overwritten with the same keys.
 *
 * Usage:
 *   node scripts/publish-r2-data.mjs [--dry-run] [--with-real-cogs] [--concurrency=N] [--skip-existing]
 *
 * `--with-real-cogs` also uploads the local-only Copernicus DEM / ESA
 * WorldCover COGs from `examples/COG/` (gitignored downloads, ~143 MB)
 * under `cog/`. `--dry-run` prints the planned uploads without running.
 *
 * S3-compatible equivalent (needs an R2 API token, Object Read & Write):
 *   aws s3 sync examples/pmtiles_demo s3://$R2_BUCKET/data/ \
 *     --endpoint-url $R2_S3_ENDPOINT
 * Exit: 0 = all uploads + post-upload Range probe passed, 1 otherwise.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const withRealCogs = args.includes('--with-real-cogs');
const skipExisting = args.includes('--skip-existing');
const concurrencyArg = args.find((a) => a.startsWith('--concurrency='));
const parsedConcurrency = concurrencyArg ? Number(concurrencyArg.slice('--concurrency='.length)) : 8;
const CONCURRENCY = Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1
  ? Math.min(parsedConcurrency, 32)
  : 8;

/** Parse the gitignored repo-root `.env` (KEY=value lines, no expansion). */
function readDotEnv(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

const env = readDotEnv(join(repoRoot, '.env'));
const bucket = env.R2_BUCKET ?? 'cesium-pmtiles-data';
const publicBase = (env.R2_PUBLIC_URL ?? '').replace(/\/$/, '');

/** COG fixtures the demo pages reference (formerly copied into `_site/cog/`). */
const COG_FIXTURES = [
  'test_imagery.cog.tif',
  'test_terrain.cog.tif',
  'test_terrain_int16_demo.cog.tif',
  'test_terrain_float64_demo.cog.tif',
  'test_jpeg.tif',
  'test_webp.tif',
];

/** Local-only real-world COGs (gitignored downloads under examples/COG/). */
const REAL_COGS = [
  'Copernicus_DSM_COG_10_N45_00_E006_00_DEM.tif',
  'ESA_WorldCover_10m_2021_v200_N45E006_Map.tif',
];

/**
 * Recursively list files under `dir` as { local, key } pairs, preserving
 * the full relative path (`data/<meta_dir>/sub/<file>.json`). The base
 * directory must stay anchored at the tree root across recursion —
 * relativizing against each subdirectory would flatten keys to bare
 * filenames, colliding across variants (observed: every variant's
 * meta/tileset.json collapsed onto data/tileset.json).
 */
function collectTree(dir, keyPrefix, out, baseDir = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const local = join(dir, entry.name);
    if (entry.isDirectory()) collectTree(local, keyPrefix, out, baseDir);
    else if (entry.isFile()) {
      const rel = relative(baseDir, local).split(sep).join('/');
      out.push({ local, key: `${keyPrefix}/${rel}` });
    }
  }
}

/** Build the full upload plan: [{ local (absolute), key }]. */
function buildPlan() {
  const plan = [];
  collectTree(join(repoRoot, 'examples/pmtiles_demo'), 'data', plan);
  for (const name of ['paris-ortho-2021.cog.tif', 'paris-dem.cog.tif']) {
    plan.push({ local: join(repoRoot, 'examples/paris-cog', name), key: `paris-cog/${name}` });
  }
  for (const name of COG_FIXTURES) {
    plan.push({ local: join(repoRoot, 'examples/COG', name), key: `cog/${name}` });
  }
  if (withRealCogs) {
    for (const name of REAL_COGS) {
      const local = join(repoRoot, 'examples/COG', name);
      if (existsSync(local)) plan.push({ local, key: `cog/${name}` });
    }
  }
  const existing = plan.filter((item) => {
    if (!existsSync(item.local)) {
      console.warn(`SKIP (missing) ${relative(repoRoot, item.local)}`);
      return false;
    }
    return true;
  });
  // Guard against key collisions (e.g. flattened meta paths): two local
  // files mapping to one bucket key would silently overwrite each other.
  const byKey = new Map();
  for (const item of existing) {
    const prev = byKey.get(item.key);
    if (prev && prev.local !== item.local) {
      console.warn(`KEY COLLISION ${item.key}: ${relative(repoRoot, prev.local)} vs ${relative(repoRoot, item.local)}`);
    } else {
      byKey.set(item.key, item);
    }
  }
  return [...byKey.values()];
}

let plan = buildPlan();
const totalBytes = plan.reduce((sum, item) => sum + statSync(item.local).size, 0);
console.log(
  `Bucket: ${bucket} | ${plan.length} objects | ${(totalBytes / 1024 / 1024).toFixed(1)} MB` +
    (dryRun ? ' | DRY RUN' : ''),
);

const childEnv = { ...process.env };
if (env.CLOUDFLARE_API_TOKEN) childEnv.CLOUDFLARE_API_TOKEN = env.CLOUDFLARE_API_TOKEN;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

// `--skip-existing`: fast re-run after a partial failure. HEADs every
// planned key on the public URL and drops those whose remote
// Content-Length already equals the local size. Size equality is not a
// content hash — use it only to resume an interrupted publication of an
// unchanged local dataset, never with regenerated same-size files.
if (!dryRun && skipExisting && publicBase) {
  const startedAt = Date.now();
  const remaining = [];
  let cursor = 0;
  let skipped = 0;
  const headWorkers = Array.from({ length: 16 }, async () => {
    while (cursor < plan.length) {
      const item = plan[cursor++];
      let remoteSize = null;
      try {
        const res = await fetch(`${publicBase}/${item.key}`, { method: 'HEAD' });
        if (res.status === 200) {
          const len = res.headers.get('content-length');
          remoteSize = len ? Number(len) : null;
        }
      } catch { /* network error: treat as missing and (re)upload */ }
      if (remoteSize !== null && remoteSize === statSync(item.local).size) skipped++;
      else remaining.push(item);
    }
  });
  await Promise.all(headWorkers);
  console.log(
    `skip-existing: ${skipped} object(s) already present with identical size, ` +
    `${remaining.length} to upload (${((Date.now() - startedAt) / 1000).toFixed(1)}s of HEADs)`,
  );
  plan = remaining;
}

/** Upload one object with Wrangler; resolves to { code, rateLimited }. */
function putObject(item) {
  return new Promise((resolvePromise) => {
    const child = spawn(
      'npx',
      ['--yes', 'wrangler@latest', 'r2', 'object', 'put', '--remote', `${bucket}/${item.key}`, `--file=${item.local}`],
      { cwd: repoRoot, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', () => resolvePromise({ code: 1, rateLimited: false }));
    child.on('close', (code) => {
      if (code !== 0) console.error(stderr.trim().split('\n').slice(-3).join('\n'));
      resolvePromise({
        code: code ?? 1,
        rateLimited: /429|Too Many Requests/.test(stderr),
      });
    });
  });
}

let failures = 0;
const failureItems = [];
let done = 0;
if (dryRun) {
  for (const [index, item] of plan.entries()) {
    console.log(`DRY [${index + 1}/${plan.length}] ${item.key} <- ${relative(repoRoot, item.local)}`);
  }
} else {
  // Wrangler is one process per object (no bulk sync); run a small pool
  // so the ~500 mostly-tiny subtileset files do not take forever, while
  // the few 70 MB archives still upload within bandwidth limits.
  // Raise with --concurrency=N (max 32) when re-publishing datasets with
  // thousands of small static-metadata JSON files.
  const queue = [...plan.entries()];
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length > 0) {
      const [index, item] = queue.shift();
      const { code } = await putObject(item);
      done++;
      if (code !== 0) {
        failures++;
        failureItems.push(item);
        console.error(`FAIL [${index + 1}/${plan.length}] ${item.key} (wrangler exit ${code})`);
      } else if (done % 25 === 0 || done === plan.length) {
        console.log(`OK progress ${done}/${plan.length} (${item.key})`);
      }
    }
  });
  await Promise.all(workers);
  // Sequential retry phase for pool failures: local-state contention
  // (SQLITE_BUSY) and API rate limiting (HTTP 429 at high concurrency)
  // are transient — retry strictly one at a time, with exponential
  // backoff (2s, 4s, 8s, … capped at 60s) after a 429.
  for (const item of failureItems) {
    let code = 1;
    let rateLimited = false;
    for (let attempt = 1; attempt <= 6 && code !== 0; attempt++) {
      if (attempt > 1) {
        const waitMs = rateLimited ? Math.min(2000 * 2 ** (attempt - 1), 60_000) : 2000;
        console.log(`RETRY ${item.key} (attempt ${attempt}, waiting ${waitMs}ms${rateLimited ? ', 429 backoff' : ''})`);
        await sleep(waitMs);
      }
      const result = await putObject(item);
      code = result.code;
      rateLimited = result.rateLimited;
    }
    if (code === 0) {
      failures--;
      console.log(`OK (retry) ${item.key}`);
    }
  }
}

if (!dryRun && failures === 0 && publicBase) {
  // Post-upload probe: the public URL must answer Range with 206, which is
  // exactly what the library's RangeFetcher (and diagnoseRangeHost) needs.
  const probeUrl = `${publicBase}/data/terrain_1m_z18.pmtiles`;
  try {
    const response = await fetch(probeUrl, {
      headers: { Range: 'bytes=0-1023' },
      mode: 'cors',
    });
    console.log(`Probe ${probeUrl} -> HTTP ${response.status} (expected 206)`);
    if (response.status !== 206) failures++;
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    console.error(`Probe failed: ${error instanceof Error ? error.message : String(error)}`);
    failures++;
  }
}

console.log(failures === 0 ? 'publish-r2-data: OK' : `publish-r2-data: ${failures} failure(s)`);
process.exitCode = failures === 0 ? 0 : 1;
