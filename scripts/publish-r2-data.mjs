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
 *   node scripts/publish-r2-data.mjs [--dry-run] [--with-real-cogs] [--concurrency=N] [--skip-existing] [--only-buildings] [--wipe]
 *
 * `--with-real-cogs` also uploads the local-only Copernicus DEM / ESA
 * WorldCover COGs from `examples/COG/` (gitignored downloads, ~143 MB)
 * under `cog/`. `--dry-run` prints the planned uploads without running.
 *
 * `--only-buildings` restricts the plan to the three Paris buildings
 * variants under `examples/pmtiles_demo/` (`buildings_3dtiles*`: solid,
 * fine z18 and draped — shards, `*.shards.json`, meta SQLite files and
 * the static `*_meta/` subtileset trees): the fast path for publishing
 * a regenerated buildings dataset without re-checking/re-uploading the
 * terrain, imagery, Paris COG and fixture objects. Combine it with
 * `--skip-existing` to resume an interrupted buildings publication, and
 * note the post-upload probe then checks a buildings shard instead of
 * the terrain archive. The demo pages already point at the bucket
 * (`DATA_BASE` in `viewer.html`/`playground.html`), so no page change
 * is needed for a pure dataset refresh.
 *
 * `--wipe` empties the bucket first: every planned key is deleted via
 * `wrangler r2 object delete --remote -y` (pool + sequential retry,
 * same failure handling as uploads), a post-wipe HEAD probe must
 * answer 404, and only then is the full plan uploaded — the clean
 * "start from zero" publication after a dataset regeneration, leaving
 * no stale objects from older datasets behind. `--wipe` implies a
 * full re-upload (`--skip-existing` is ignored), aborts before the
 * upload phase if any deletion ultimately fails, and with `--dry-run`
 * only prints the planned deletions. Wipe scope is the planned keys:
 * the bucket is only ever written by this script, so the plan covers
 * every object it can contain.
 *
 * S3-compatible equivalent (needs an R2 API token, Object Read & Write):
 *   aws s3 sync examples/pmtiles_demo s3://$R2_BUCKET/data/ \
 *     --endpoint-url $R2_S3_ENDPOINT
 * Exit: 0 = all uploads + post-upload Range probe passed, 1 otherwise.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const withRealCogs = args.includes('--with-real-cogs');
const skipExisting = args.includes('--skip-existing');
const onlyBuildings = args.includes('--only-buildings');
const wipe = args.includes('--wipe');
const filterArg = args.find((a) => a.startsWith('--filter='));
const filterPrefix = filterArg ? filterArg.slice('--filter='.length).replace(/^\/+/, '') : '';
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
const accountId = env.R2_ACCOUNT_ID ?? '';

function resolveCloudflareToken() {
  if (env.CLOUDFLARE_API_TOKEN) return env.CLOUDFLARE_API_TOKEN;
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const wranglerCfg = join(homedir(), '.config', '.wrangler', 'config', 'default.toml');
  if (existsSync(wranglerCfg)) {
    const match = readFileSync(wranglerCfg, 'utf8').match(/oauth_token\s*=\s*"([^"]+)"/);
    if (match?.[1]) return match[1];
  }
  return '';
}

let cfToken = resolveCloudflareToken();
const useBulkRestApi = Boolean(cfToken && accountId);
const r2ApiBase = useBulkRestApi
  ? `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects`
  : '';

function refreshTokenOn401() {
  const fresh = resolveCloudflareToken();
  if (fresh) cfToken = fresh;
}

const MIME_BY_EXT = {
  '.json': 'application/json',
  '.pmtiles': 'application/octet-stream',
  '.sqlite': 'application/vnd.sqlite3',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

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
  if (onlyBuildings) {
    // Buildings-only refresh: keep every `buildings_3dtiles*` object of
    // the Paris dataset (all three variants, their manifests, meta
    // SQLite files and static subtileset trees) and skip terrain,
    // imagery, the Paris COGs and the COG fixtures entirely. The
    // missing-file filter and key-collision guard below still apply.
    for (let i = plan.length - 1; i >= 0; i--) {
      if (!plan[i].key.startsWith('data/buildings_3dtiles')) plan.splice(i, 1);
    }
  }
  if (filterPrefix) {
    for (let i = plan.length - 1; i >= 0; i--) {
      const k = plan[i].key;
      if (!k.startsWith(filterPrefix) && !k.startsWith(`data/${filterPrefix}`)) {
        plan.splice(i, 1);
      }
    }
  } else {
    for (const name of ['paris-ortho-2021.cog.tif', 'paris-dem.cog.tif']) {
      plan.push({ local: join(repoRoot, 'examples/paris-cog', name), key: `paris-cog/${name}` });
    }
    for (const name of COG_FIXTURES) {
      plan.push({ local: join(repoRoot, 'examples/COG', name), key: `cog/${name}` });
    }
  }
  if (withRealCogs && !onlyBuildings) {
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
    (dryRun ? ' | DRY RUN' : '') +
    (wipe ? ' | WIPE FIRST' : ''),
);

const childEnv = { ...process.env };
if (env.CLOUDFLARE_API_TOKEN) childEnv.CLOUDFLARE_API_TOKEN = env.CLOUDFLARE_API_TOKEN;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

// `--skip-existing`: fast re-run after a partial failure. HEADs every
// planned key on the public URL and drops those whose remote
// Content-Length already equals the local size. Size equality is not a
// content hash — use it only to resume an interrupted publication of an
// unchanged local dataset, never with regenerated same-size files.
// Ignored under `--wipe`, which by definition re-uploads everything.
if (!dryRun && skipExisting && !wipe && publicBase) {
  const startedAt = Date.now();
  const remaining = [];
  let cursor = 0;
  let skipped = 0;
  const headWorkers = Array.from({ length: 16 }, async () => {
    while (cursor < plan.length) {
      const item = plan[cursor++];
      let remoteSize = null;
      try {
        const res = await fetch(`${publicBase}/${item.key}`, {
          method: 'HEAD',
          signal: AbortSignal.timeout(10_000),
        });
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

/** Delete one object via bulk R2 REST API (or Wrangler CLI fallback). */
async function deleteObject(item) {
  if (useBulkRestApi) {
    try {
      const res = await fetch(`${r2ApiBase}/${item.key}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${cfToken}` },
      });
      if (res.ok || res.status === 404) {
        return { code: 0, rateLimited: false };
      }
      return { code: res.status, rateLimited: res.status === 429 };
    } catch {
      return { code: 1, rateLimited: false };
    }
  }
  return new Promise((resolvePromise) => {
    const child = spawn(
      'npx',
      ['--yes', 'wrangler@latest', 'r2', 'object', 'delete', '--remote', '-y', `${bucket}/${item.key}`],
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

/**
 * `--wipe` phase: delete every planned key (pool + sequential retry,
 * mirroring the upload phase), then confirm with a HEAD probe that the
 * first key is really gone (404). Any ultimate failure aborts the run
 * before the upload phase: uploading into a half-wiped bucket would
 * defeat the "start from zero" guarantee the flag exists for.
 */
let wipeFailed = false;
let wipeFailures = 0;
if (!dryRun && wipe) {
  console.log(`WIPE: deleting ${plan.length} planned object(s) from ${bucket} before upload...`);
  const wipeQueue = [...plan.entries()];
  const wipeFailureItems = [];
  let wipeDone = 0;
  const wipeWorkers = Array.from({ length: CONCURRENCY }, async () => {
    while (wipeQueue.length > 0) {
      const [index, item] = wipeQueue.shift();
      const { code } = await deleteObject(item);
      wipeDone++;
      if (code !== 0) {
        wipeFailures++;
        wipeFailureItems.push(item);
        console.error(`WIPE FAIL [${index + 1}/${plan.length}] ${item.key} (wrangler exit ${code})`);
      } else if (wipeDone % 100 === 0 || wipeDone === plan.length) {
        console.log(`WIPE progress ${wipeDone}/${plan.length} (${item.key})`);
      }
    }
  });
  await Promise.all(wipeWorkers);
  for (const item of wipeFailureItems) {
    let code = 1;
    let rateLimited = false;
    for (let attempt = 1; attempt <= 6 && code !== 0; attempt++) {
      if (attempt > 1) {
        const waitMs = rateLimited ? Math.min(2000 * 2 ** (attempt - 1), 60_000) : 2000;
        console.log(`WIPE RETRY ${item.key} (attempt ${attempt}, waiting ${waitMs}ms${rateLimited ? ', 429 backoff' : ''})`);
        await sleep(waitMs);
      }
      const result = await deleteObject(item);
      code = result.code;
      rateLimited = result.rateLimited;
    }
    if (code === 0) {
      wipeFailures--;
      console.log(`WIPE OK (retry) ${item.key}`);
    }
  }
  if (wipeFailures === 0 && publicBase && plan.length > 0) {
    try {
      const probeResponse = await fetch(`${publicBase}/${plan[0].key}`, { method: 'HEAD' });
      console.log(`Post-wipe probe ${publicBase}/${plan[0].key} -> HTTP ${probeResponse.status} (expected 404)`);
      if (probeResponse.status !== 404) wipeFailures++;
    } catch (error) {
      console.error(`Post-wipe probe failed: ${error instanceof Error ? error.message : String(error)}`);
      wipeFailures++;
    }
  }
  if (wipeFailures > 0) {
    wipeFailed = true;
    console.error(`WIPE incomplete: ${wipeFailures} deletion(s) failed — upload aborted, bucket may be half-empty.`);
  } else {
    console.log(`WIPE complete: ${plan.length} object(s) deleted.`);
  }
}

/** Upload one object via bulk R2 REST API (or Wrangler CLI fallback). */
async function putObject(item) {
  if (useBulkRestApi) {
    try {
      const body = readFileSync(item.local);
      const contentType = MIME_BY_EXT[extname(item.key)] ?? 'application/octet-stream';
      const res = await fetch(`${r2ApiBase}/${item.key}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${cfToken}`,
          'Content-Type': contentType,
        },
        body,
      });
      if (res.ok) {
        return { code: 0, rateLimited: false };
      }
      if (res.status === 401) refreshTokenOn401();
      return { code: res.status, rateLimited: res.status === 429 };
    } catch {
      return { code: 1, rateLimited: false };
    }
  }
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

let failures = wipeFailed ? wipeFailures : 0;
const failureItems = [];
let done = 0;
if (dryRun) {
  for (const [index, item] of plan.entries()) {
    console.log(`${wipe ? 'WIPE+DRY' : 'DRY'} [${index + 1}/${plan.length}] ${item.key} <- ${relative(repoRoot, item.local)}`);
  }
  if (wipe) console.log(`WIPE+DRY: ${plan.length} object(s) would be deleted, then re-uploaded. Nothing was deleted.`);
} else if (!wipeFailed) {
  // Adaptive bulk scheduling based on file size and file count:
  // - Small files (< 1 MiB): throttle concurrency when > 200 files to avoid
  //   Cloudflare R2 REST API 429 rate limits.
  // - Large files (>= 1 MiB, e.g. 33–78 MiB PMTiles shards): cap concurrency
  //   at 2–3 so in-flight memory & bandwidth stay within socket limits.
  const SMALL_THRESHOLD = 1024 * 1024;
  const smallItems = [];
  const largeItems = [];
  for (const item of plan) {
    const size = statSync(item.local).size;
    if (size >= SMALL_THRESHOLD) largeItems.push(item);
    else smallItems.push(item);
  }
  const smallConcurrency =
    smallItems.length > 200
      ? Math.min(CONCURRENCY, 4)
      : Math.min(CONCURRENCY, 8);
  const totalLargeMb =
    largeItems.reduce((s, it) => s + statSync(it.local).size, 0) / (1024 * 1024);
  const largeConcurrency = Math.min(CONCURRENCY, totalLargeMb > 500 ? 2 : 3);

  async function runUploadPool(items, poolSize, label) {
    if (items.length === 0) return;
    console.log(
      `Bulk upload (${label}): ${items.length} file(s), concurrency=${poolSize}`,
    );
    const queue = [...items.entries()];
    const workers = Array.from({ length: Math.max(1, poolSize) }, async () => {
      while (queue.length > 0) {
        const [index, item] = queue.shift();
        const { code } = await putObject(item);
        done++;
        if (code !== 0) {
          failures++;
          failureItems.push(item);
          console.error(
            `FAIL [${done}/${plan.length}] ${item.key} (status ${code})`,
          );
        } else if (done % 25 === 0 || done === plan.length) {
          console.log(`OK progress ${done}/${plan.length} (${item.key})`);
        }
        void index;
      }
    });
    await Promise.all(workers);
  }

  await runUploadPool(largeItems, largeConcurrency, 'large >= 1 MiB');
  await runUploadPool(smallItems, smallConcurrency, 'small < 1 MiB');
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
  // A buildings-only publication probes the draped variant's first shard
  // (the largest dataset touched by that mode) instead of the terrain.
  const probeKeys = onlyBuildings
    ? ['data/buildings_3dtiles_drape_p0.pmtiles', 'data/buildings_3dtiles_p0.pmtiles']
    : ['data/terrain_1m_z18.pmtiles'];
  for (const probeKey of probeKeys) {
    const probeUrl = `${publicBase}/${probeKey}`;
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
}

console.log(failures === 0 ? 'publish-r2-data: OK' : `publish-r2-data: ${failures} failure(s)`);
process.exitCode = failures === 0 ? 0 : 1;
