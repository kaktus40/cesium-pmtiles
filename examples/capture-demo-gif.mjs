#!/usr/bin/env node
/**
 * README GIF capture (prop. 8): drives the real Paris demo
 * (`viewer.html`, Phase 1) in headless Chromium (SwiftShader WebGL, via
 * the shared CDP harness in `examples/lib/cdp.mjs`), slowly orbits and
 * descends the camera around the Eiffel Tower while Cesium streams the
 * PMTiles terrain/imagery/3D Tiles from the local demo server, captures
 * one PNG per step (`Page.captureScreenshot`), and assembles them into
 * an optimised looping GIF with `ffmpeg` (two-pass palette).
 *
 * This is a *documentation* tool, not a test: the output is the asset
 * embedded at the top of `README.md` (`docs/assets/paris-demo.gif`).
 * Re-run it after any visual/demo change to refresh the screencast:
 *
 *   npm run build && npm run capture:gif
 *
 * Env overrides:
 *   CHROMIUM_PATH        Chromium binary (auto-detected otherwise)
 *   CAPTURE_PORT         demo server port (default 18123)
 *   CAPTURE_FRAMES       number of frames (default 20)
 *   CAPTURE_FPS          GIF frame rate (default 6)
 *   CAPTURE_WIDTH        GIF width in px (default 600)
 *   CAPTURE_WARMUP_MS    settle time after load, before orbiting (default 12000)
 *   CAPTURE_OUT          output GIF path (default docs/assets/paris-demo.gif)
 *
 * Requires `ffmpeg` on PATH (palettegen/paletteuse). Exit 0 on success.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  attachPage,
  CdpClient,
  launchChromium,
  launchDemoServer,
  sleep,
  waitForServer,
  waitForValue,
} from './lib/cdp.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.CAPTURE_PORT ?? 18123);
const FRAMES = Number(process.env.CAPTURE_FRAMES ?? 20);
const FPS = Number(process.env.CAPTURE_FPS ?? 6);
const WIDTH = Number(process.env.CAPTURE_WIDTH ?? 600);
const WARMUP_MS = Number(process.env.CAPTURE_WARMUP_MS ?? 12_000);
const OUT = resolve(process.env.CAPTURE_OUT ?? join(repoRoot, 'docs/assets/paris-demo.gif'));
const base = `http://127.0.0.1:${PORT}`;

// Preflight: fail fast with a clear message when ffmpeg is missing.
const ffmpegCheck = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
if (ffmpegCheck.error || ffmpegCheck.status !== 0) {
  console.error('ffmpeg not found on PATH. Install ffmpeg (or set CAPTURE_OUT=…) — the GIF assembly needs palettegen/paletteuse.');
  process.exit(1);
}

const profileDir = mkdtempSync(join(tmpdir(), 'cesium-gif-profile-'));
const framesDir = mkdtempSync(join(tmpdir(), 'cesium-gif-frames-'));
let server = null;
let child = null;
let client = null;
try {
  server = launchDemoServer({ repoRoot, port: PORT });
  await waitForServer(base);
  const launched = await launchChromium({
    userDataDir: profileDir,
    disableGpu: false,
    extraArgs: [
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--run-all-compositor-stages-before-draw',
      '--window-size=1280,720',
    ],
  });
  child = launched.child;
  client = new CdpClient(launched.wsUrl);
  await client.ready;
  const sessionId = await attachPage(client);
  await client.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, sessionId);

  console.log(`loading Paris demo from ${base} …`);
  await client.send('Page.navigate', { url: `${base}/viewer.html` }, sessionId);
  await waitForValue(client, sessionId,
    `window.__cesiumPmtilesViewer?.scene?.canvas ? 1 : 0`,
    (v) => v === 1, { label: 'Cesium viewer created', timeoutMs: 120_000 });
  console.log(`warming up ${WARMUP_MS} ms (tiles streaming in) …`);
  await sleep(WARMUP_MS);

  // In-page camera animation: orbit + descend around the Eiffel Tower
  // with lookAt/HeadingPitchRange; node screenshots land between steps.
  await client.evalJs(`(() => {
    const viewer = window.__cesiumPmtilesViewer;
    const Cesium = window.Cesium;
    const center = Cesium.Cartesian3.fromDegrees(2.2945, 48.8584, 60);
    window.__gifOrbit = (t) => {
      const heading = Cesium.Math.toRadians(25 + 140 * t);
      const pitch = Cesium.Math.toRadians(-32 - 12 * t);
      const range = 3600 - 1900 * t;
      viewer.camera.lookAt(center, new Cesium.HeadingPitchRange(heading, pitch, range));
    };
    window.__gifOrbit(0);
    return 'orbit armed';
  })()`, sessionId);
  // Settle on the start pose so foreground LOD tiles finish streaming
  // in (SwiftShader is slow to refine); otherwise the first frames
  // show blurry grey not-yet-loaded terrain near the camera.
  await sleep(6000);

  for (let i = 0; i < FRAMES; i++) {
    const t = FRAMES === 1 ? 1 : i / (FRAMES - 1);
    await client.evalJs(`window.__gifOrbit(${t})`, sessionId);
    await sleep(450); // let SwiftShader composite a few frames
    const shot = await client.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const file = join(framesDir, `frame${String(i).padStart(3, '0')}.png`);
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    console.log(`frame ${i + 1}/${FRAMES} captured`);
  }
  await client.evalJs(`(() => {
    const viewer = window.__cesiumPmtilesViewer;
    viewer.camera.lookAtTransform(window.Cesium.Matrix4.IDENTITY);
    delete window.__gifOrbit;
    return 'orbit released';
  })()`, sessionId);

  mkdirSync(join(OUT, '..'), { recursive: true });
  const framesPattern = join(framesDir, 'frame%03d.png');
  const palette = join(framesDir, 'palette.png');
  const runFfmpeg = (args) => {
    const r = spawnSync('ffmpeg', ['-y', ...args], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`ffmpeg failed (exit ${r.status}): ${args.join(' ')}`);
  };
  runFfmpeg(['-framerate', String(FPS), '-i', framesPattern,
    '-vf', `fps=${FPS},scale=${WIDTH}:-1:flags=lanczos,palettegen=max_colors=128`,
    '-frames:v', '1', '-update', '1', palette]);
  runFfmpeg(['-framerate', String(FPS), '-i', framesPattern, '-i', palette,
    '-filter_complex', '[0:v]fps=' + FPS + ',scale=' + WIDTH + ':-1:flags=lanczos[x];[x][1:v]paletteuse',
    '-loop', '0', OUT]);
  console.log(`GIF written: ${OUT}`);
} finally {
  try { client?.close(); } catch { /* ignore */ }
  try { child?.kill('SIGKILL'); } catch { /* ignore */ }
  try { server?.kill('SIGKILL'); } catch { /* ignore */ }
  rmSync(profileDir, { recursive: true, force: true });
  rmSync(framesDir, { recursive: true, force: true });
}
