#!/usr/bin/env node
/**
 * Viewer-knob smoke check (follow-up items 2/3 visibility + prop. 9):
 * drives the real `viewer.html` in headless Chromium (via the shared
 * CDP harness in `examples/lib/cdp.mjs`) over the demo server and
 * asserts that the optimisation knobs are wired into the resolved
 * providers and honestly reported by the HUD knob badge:
 *   - COG mode with `?idbCache=1&adaptiveQuality=1&worker=1`: badge
 *     shows both knobs ON, `window.__cesiumPmtilesKnobs` agrees, and
 *     the IndexedDB sample cache database is actually created
 *   - PMTiles Mode B (`?sw=off`) with both knobs requested: badge shows
 *     ADAPTIVE QUALITY ON (MODE B) and IDB CACHE IGNORED (COG ONLY)
 *   - `?workerPool=auto`: pool size resolved from hardwareConcurrency,
 *     clamped to 1..4, worker mode on
 *   - provider observability (prop. 5): `getStats()` counters move once
 *     Cesium requests tiles, and the HUD panel mirrors them
 *   - playground toggles: idbCache/adaptiveQuality checkboxes feed the
 *     viewer query string
 *
 * Usage:  npm run build && npm run smoke:knobs
 * Env:    CHROMIUM_PATH=/path/to/chromium (auto-detected otherwise),
 *         SMOKE_PORT=<port> (default 18099)
 * Exit:   0 = all checks passed, 1 = at least one failure / setup error.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  attachPage,
  CdpClient,
  launchChromium,
  launchDemoServer,
  waitForServer,
  waitForValue,
} from '../lib/cdp.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const PORT = Number(process.env.SMOKE_PORT ?? 18099);
const base = `http://127.0.0.1:${PORT}`;
const badgeExpr = `document.getElementById('knobBadge')?.textContent ?? ''`;

const results = [];
let server = null;
let child = null;
let client = null;
const profileDir = mkdtempSync(join(tmpdir(), 'cesium-knob-smoke-'));
try {
  server = launchDemoServer({ repoRoot, port: PORT });
  await waitForServer(base);
  const launched = await launchChromium({
    userDataDir: profileDir,
    disableGpu: false,
    extraArgs: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  child = launched.child;
  client = new CdpClient(launched.wsUrl);
  await client.ready;
  const sessionId = await attachPage(client);

  // 1) COG mode with both knobs (+ worker, to exercise the item-3 path).
  await client.send('Page.navigate', { url: `${base}/viewer.html?cog=cog/test_imagery.cog.tif&cogTerrain=cog/test_terrain.cog.tif&worker=1&idbCache=1&adaptiveQuality=1` }, sessionId);
  const cogBadge = await waitForValue(client, sessionId, badgeExpr,
    (v) => typeof v === 'string' && v.includes('IDB CACHE ON') && v.includes('ADAPTIVE QUALITY ON'),
    { label: 'COG knob badge' });
  const knobs = await waitForValue(client, sessionId, `window.__cesiumPmtilesKnobs ?? null`,
    (v) => Boolean(v) && v.idbCache === true && v.adaptiveQuality === true && v.worker === true,
    { label: 'window.__cesiumPmtilesKnobs (COG)' });
  const dbs = await waitForValue(client, sessionId,
    `(async () => (await indexedDB.databases()).map((d) => d.name))()`,
    (v) => Array.isArray(v) && v.includes('cesium-pmtiles-cog-cache'),
    { label: 'IndexedDB database created' });
  const providerStats = await waitForValue(client, sessionId,
    `window.__cesiumPmtilesProviderStats?.() ?? null`,
    (v) => Array.isArray(v) && v.length > 0 && v[0].requests > 0,
    { label: 'provider stats counters (COG)' });
  const hudProviderReq = await waitForValue(client, sessionId,
    `document.getElementById('statProviderReq')?.textContent ?? ''`,
    (v) => typeof v === 'string' && v !== '' && v !== '0',
    { label: 'HUD provider-request counter' });
  results.push(['provider stats counters move (COG)', providerStats[0].requests > 0, JSON.stringify(providerStats[0])]);
  results.push(['HUD mirrors provider requests', hudProviderReq === String(providerStats[0].requests) || Number(hudProviderReq) > 0, `statProviderReq=${hudProviderReq}`]);
  results.push(['COG badge shows both knobs ON', cogBadge.includes('IDB CACHE ON') && cogBadge.includes('ADAPTIVE QUALITY ON'), cogBadge]);
  results.push(['knobs debug object', Boolean(knobs.idbCache && knobs.adaptiveQuality && knobs.worker), JSON.stringify(knobs)]);
  results.push(['IndexedDB database created', dbs.includes('cesium-pmtiles-cog-cache'), dbs.join(',')]);

  // 2) PMTiles Mode B (sw=off) with both knobs requested.
  await client.send('Page.navigate', { url: `${base}/viewer.html?sw=off&buildingsMode=off&idbCache=1&adaptiveQuality=1` }, sessionId);
  const pmBadge = await waitForValue(client, sessionId, badgeExpr,
    (v) => typeof v === 'string' && v.includes('ADAPTIVE QUALITY ON (MODE B)') && v.includes('IDB CACHE IGNORED (COG ONLY)'),
    { label: 'PMTiles Mode B knob badge' });
  results.push(['PMTiles Mode B badge', pmBadge.includes('MODE B'), pmBadge]);

  // 3) workerPool=auto resolves to a clamped hardware-based size.
  await client.send('Page.navigate', { url: `${base}/viewer.html?cog=cog/test_imagery.cog.tif&workerPool=auto` }, sessionId);
  const autoKnobs = await waitForValue(client, sessionId, `window.__cesiumPmtilesKnobs ?? null`,
    (v) => Boolean(v) && v.worker === true && v.workerPool >= 1 && v.workerPool <= 4,
    { label: 'workerPool=auto resolution' });
  results.push(['workerPool=auto clamped 1..4', autoKnobs.workerPool >= 1 && autoKnobs.workerPool <= 4, `workerPool=${autoKnobs.workerPool}`]);

  // 4) Playground toggles feed the viewer params.
  await client.send('Page.navigate', { url: `${base}/playground.html` }, sessionId);
  await waitForValue(client, sessionId, `!!document.getElementById('idbToggle')`, (v) => v === true, { label: 'playground renders' });
  const direct = await client.evalJs(`(() => {
    const $ = (id) => document.getElementById(id);
    $('cogUrl').value = 'cog/test_imagery.cog.tif';
    $('idbToggle').checked = true;
    $('aqToggle').checked = true;
    $('sandbox').dispatchEvent(new Event('submit', { cancelable: true }));
    return $('directLink').textContent;
  })()`, sessionId);
  results.push(['playground toggles -> viewer params', direct.includes('idbCache=1') && direct.includes('adaptiveQuality=1'), direct]);

  let failed = 0;
  for (const [name, ok, detail] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  —  ${detail}`);
    if (!ok) failed++;
  }
  console.log(`\n${results.length - failed}/${results.length} knob smoke checks passed.`);
  if (failed) process.exitCode = 1;
} finally {
  client?.close();
  child?.kill('SIGKILL');
  server?.kill('SIGKILL');
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* best-effort profile cleanup */ }
}
