#!/usr/bin/env node
/**
 * Playground v2 smoke check (follow-up item 6): drives the real
 * `playground.html` in headless Chromium (via the shared CDP harness in
 * `examples/lib/cdp.mjs`) over the demo server and asserts the form
 * behaviour end to end:
 *   - a PMTiles archive set loads (viewer gets ?terrain=&imagery=&buildings=)
 *   - mixing COG and PMTiles fields is rejected explicitly, direct link
 *     left unchanged
 *   - the dataset is recorded in localStorage; its chip restores the
 *     fields and reloads the viewer in one click
 *   - the plain COG path still works and is recorded too, past URLs feed
 *     the inputs' datalists, and Clear history wipes the record
 *   - the Test host diagnostic grades the local Range server streamable,
 *     and `compat.html` renders its runtime-capability matrix
 *
 * Usage:  npm run build && npm run smoke:playground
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

/** In-page scenario: returns observations for the Node-side assertions. */
const steps = `(async () => {
  const out = {};
  const $ = (id) => document.getElementById(id);
  const submit = () => $('sandbox').dispatchEvent(new Event('submit', { cancelable: true }));
  out.ready = !!$('loadBtn');
  // 1) PMTiles load
  $('pmTerrainUrl').value = 'data/terrain_1m_z18.pmtiles';
  $('pmImageryUrl').value = 'data/imagery_15cm_z18.shards.json';
  $('pmBuildingsUrl').value = 'data/buildings_3dtiles.shards.json';
  submit();
  out.pmDirect = $('directLink').textContent;
  out.pmFrameHas = $('viewerFrame').getAttribute('src')?.includes('buildings=data%2Fbuildings_3dtiles.shards.json');
  out.pmErrorHidden = $('error').hidden;
  out.historyLen = JSON.parse(localStorage.getItem('cesium-pmtiles-playground-history-v1') ?? '[]').length;
  out.chipText = document.querySelector('.history-chip')?.textContent;
  out.archiveOptions = [...document.getElementById('archiveHistory').querySelectorAll('option')].map((o) => o.value);
  // 2) Mixed families rejected, direct link unchanged
  $('cogUrl').value = 'cog/test_imagery.cog.tif';
  submit();
  out.mixedError = $('error').textContent;
  out.mixedDirectUnchanged = $('directLink').textContent === out.pmDirect;
  // 3) Chip restores after clearing fields
  $('cogUrl').value = ''; $('pmTerrainUrl').value = ''; $('pmImageryUrl').value = ''; $('pmBuildingsUrl').value = '';
  document.querySelector('.history-chip').click();
  out.restoredBuildings = $('pmBuildingsUrl').value;
  out.restoredFrameHas = $('viewerFrame').getAttribute('src')?.includes('terrain=data%2Fterrain_1m_z18.pmtiles');
  // 4) COG regression
  $('pmTerrainUrl').value = ''; $('pmImageryUrl').value = ''; $('pmBuildingsUrl').value = '';
  $('cogUrl').value = 'cog/test_imagery.cog.tif';
  submit();
  out.cogDirect = $('directLink').textContent;
  out.historyLenAfterCog = JSON.parse(localStorage.getItem('cesium-pmtiles-playground-history-v1') ?? '[]').length;
  out.cogSuggestions = [...document.getElementById('cogHistory').querySelectorAll('option')].map((o) => o.value);
  // 5) Clear history
  $('historyClear').click();
  out.cleared = localStorage.getItem('cesium-pmtiles-playground-history-v1') === null && $('historyField').hidden;
  // 6) Host diagnostic: the local demo server answers 206 + Content-Range,
  // so the probe must grade it streamable (first pasted URL wins).
  $('cogUrl').value = 'cog/test_imagery.cog.tif';
  $('hostDiagBtn').click();
  // Generous budget: the click dynamically imports dist/core and probes,
  // which is instant locally but can take several seconds on a loaded CI
  // runner (5 s was observed expiring there while passing locally). Stop
  // on any terminal verdict (pass, fail, or import error), not just pass.
  const isTerminal = (text) =>
    text.includes('can serve Range-streamed data') ||
    text.includes('is not suitable as-is') ||
    text.includes('Could not run the host diagnostic');
  for (let i = 0; i < 300 && !isTerminal($('hostDiagSummary').textContent || ''); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  out.diagSummary = $('hostDiagSummary').textContent || '';
  out.diagOk = out.diagSummary.includes('can serve Range-streamed data');
  if (!out.diagOk) {
    // Failure forensics (the check passes locally but timed out on CI with
    // an empty summary): is the handler even entered (button disabled +
    // "Testing…"), is a Service Worker controlling this page, does the
    // dist/core import resolve on its own, and does a raw Range fetch
    // (10 s abort) complete?
    out.diagBtnDisabled = $('hostDiagBtn').disabled;
    out.diagBtnText = $('hostDiagBtn').textContent;
    out.swControlled = !!navigator.serviceWorker?.controller;
    const raced = (promise, ms) => Promise.race([
      promise.then((v) => 'ok:' + v).catch((e) => 'err:' + e?.name + ':' + e?.message),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), ms)),
    ]);
    out.importProbe = await raced(
      import('./dist/core/index.js').then((m) => typeof m.diagnoseRangeHost), 15_000);
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch('cog/test_imagery.cog.tif', {
        headers: { Range: 'bytes=0-1023' }, signal: controller.signal,
      });
      out.fetchProbe = 'status:' + res.status;
      await res.body?.cancel().catch(() => undefined);
    } catch (e) {
      out.fetchProbe = 'err:' + e?.name + ':' + e?.message;
    } finally {
      clearTimeout(abortTimer);
    }
  }
  const diagItems = [...document.querySelectorAll('#hostDiagResults li')];
  out.diagCheckCount = diagItems.length;
  out.diagRangePass = diagItems.some((li) => li.className === 'pass' && li.textContent.includes('206 Partial Content'));
  return out;
})()`;

let server = null;
let child = null;
let client = null;
const profileDir = mkdtempSync(join(tmpdir(), 'cesium-playground-smoke-'));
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
  // 7) Compatibility page first, on the fresh foreground tab: after the
  // playground scenario the embedded viewer has registered the demo
  // Service Worker on this origin (and a second background tab does not
  // reliably run the page's module script), so compat.html must be
  // probed before any of that exists.
  await client.send('Page.navigate', { url: `${base}/compat.html` }, sessionId);
  await waitForValue(
    client, sessionId,
    `document.querySelectorAll('#rows tr').length > 1`,
    (v) => v === true,
    { label: 'compat page renders capability rows' },
  );
  const compatText = await client.evalJs(
    `document.getElementById('rows').textContent + '|' + document.getElementById('summary').textContent`,
    sessionId,
  );
  const compatOk =
    typeof compatText === 'string' &&
    compatText.includes('ZSTD COG tiles') &&
    (compatText.includes('Supported') || compatText.includes('Missing')) &&
    compatText.includes('ZSTD-compressed COGs');
  await client.send('Page.navigate', { url: `${base}/playground.html` }, sessionId);
  await waitForValue(
    client, sessionId,
    // __hostDiagReady: the deferred module script (host-diagnostic
    // listener) may execute after the static DOM exists — clicking
    // before it runs silently does nothing (CI-observed race).
    `!!document.getElementById('loadBtn') && !!document.getElementById('pmBuildingsUrl') && window.__hostDiagReady === true`,
    (v) => v === true,
    { label: 'playground renders' },
  );
  const out = await client.evalJs(steps, sessionId);
  const checks = [
    ['ready', out.ready === true],
    ['pm direct link has params', out.pmDirect?.includes('terrain=data%2Fterrain_1m_z18.pmtiles') && out.pmDirect?.includes('buildings=data%2Fbuildings_3dtiles.shards.json')],
    ['pm iframe src set', out.pmFrameHas === true],
    ['pm no error', out.pmErrorHidden === true],
    ['history recorded', out.historyLen === 1],
    ['chip label', out.chipText?.includes('buildings_3dtiles.shards.json')],
    ['archive datalist', out.archiveOptions?.includes('data/buildings_3dtiles.shards.json')],
    ['mixed rejected', out.mixedError?.includes('cannot be combined') && out.mixedDirectUnchanged === true],
    ['chip restores', out.restoredBuildings === 'data/buildings_3dtiles.shards.json' && out.restoredFrameHas === true],
    ['cog regression', out.cogDirect?.includes('cog=cog%2Ftest_imagery.cog.tif') && out.historyLenAfterCog === 2],
    ['cog datalist', out.cogSuggestions?.includes('cog/test_imagery.cog.tif')],
    ['clear history', out.cleared === true],
    ['host diagnostic grades local server', out.diagOk === true && out.diagRangePass === true && out.diagCheckCount >= 6],
    ['compat page matrix renders', compatOk === true],
  ];
  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok) {
      failed++;
      // Diagnostics for the (CI-only, historically) flaky host-diagnostic
      // check: surface exactly what the playground reported.
      if (name.startsWith('host diagnostic')) {
        console.log(`       summary: ${out.diagSummary ?? '(none)'}`);
        console.log(`       checks=${out.diagCheckCount} rangePass=${out.diagRangePass}`);
        console.log(`       btnDisabled=${out.diagBtnDisabled} btnText=${JSON.stringify(out.diagBtnText)} swControlled=${out.swControlled}`);
        console.log(`       importProbe=${out.importProbe} fetchProbe=${out.fetchProbe}`);
      }
    }
  }
  console.log(`\n${checks.length - failed}/${checks.length} playground smoke checks passed.`);
  if (failed) process.exitCode = 1;
} finally {
  client?.close();
  child?.kill('SIGKILL');
  server?.kill('SIGKILL');
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* best-effort profile cleanup */ }
}
