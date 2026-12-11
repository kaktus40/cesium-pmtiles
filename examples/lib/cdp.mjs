#!/usr/bin/env node
/**
 * Shared headless-Chromium harness for the example drivers
 * (`browser-validation.mjs`, `benchmarks/browser-benchmark.mjs`) and the
 * smoke checks (`smoke/playground-smoke.mjs`, `smoke/viewer-knobs-smoke.mjs`).
 *
 * Before this module existed, the launch + CDP-client code was copy-pasted
 * into every driver (and again into throwaway smoke scripts), so fixes had
 * to be applied in several places. Everything Chromium/CDP-shaped that is
 * identical across drivers lives here; each driver keeps only its own
 * server/page/assertions.
 *
 * Exports:
 *   - chromiumCandidates()               binary search list (CHROMIUM_PATH wins)
 *   - launchChromium(options)            spawn headless Chromium, resolve its WS URL
 *   - CdpClient                          tiny CDP client (flattened target sessions)
 *   - attachPage(client)                 create+attach a tab, enable Page/Runtime
 *   - waitForValue(client, session, ...) poll an expression until a predicate holds
 *   - sleep(ms)
 *   - launchDemoServer({ repoRoot, port })  spawn examples/cesium-demo/serve-demo.mjs
 *   - waitForServer(baseUrl, path, ...)  poll until the demo server answers 200
 *
 * Requires a global WebSocket (Node >= 21) — the same assumption the
 * individual drivers already made.
 */
import { spawn } from 'node:child_process';

/** Promise-based setTimeout used by the polling loops. */
export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Find a Chromium/Chrome binary (CHROMIUM_PATH wins). */
export function chromiumCandidates() {
  return [process.env.CHROMIUM_PATH, 'chromium', 'google-chrome-stable', 'google-chrome', 'chrome'].filter(Boolean);
}

/**
 * Launch headless Chromium with a random DevTools port; resolve its WS URL.
 *
 * @param {object} [options]
 * @param {string} options.userDataDir isolated profile directory (callers
 *        create it with mkdtemp and remove it afterwards)
 * @param {boolean} [options.disableGpu=true] pass `--disable-gpu`; set
 *        false (with SwiftShader args) for drivers that need WebGL
 *        (the demo viewer), where `--disable-gpu` breaks WebGL init
 * @param {string[]} [options.extraArgs=[]] additional Chromium flags
 * @returns {Promise<{child: import('node:child_process').ChildProcess, wsUrl: string, bin: string}>}
 */
export function launchChromium({ userDataDir, disableGpu = true, extraArgs = [] } = {}) {
  const attempts = chromiumCandidates();
  return new Promise((resolvePromise, rejectPromise) => {
    let index = 0;
    const tryNext = () => {
      if (index >= attempts.length) {
        rejectPromise(new Error('No Chromium binary found (tried ' + attempts.join(', ') + '). Set CHROMIUM_PATH.'));
        return;
      }
      const bin = attempts[index++];
      const args = [
        '--headless=new',
        '--no-sandbox',
        ...(disableGpu ? ['--disable-gpu'] : []),
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
        ...extraArgs,
        'about:blank',
      ];
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let buffer = '';
      const onData = (chunk) => {
        buffer += chunk.toString();
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
        if (match) {
          child.stdout.off('data', onData);
          child.stderr.off('data', onData);
          resolvePromise({ child, wsUrl: match[1], bin });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (err) => {
        if (err.code === 'ENOENT') tryNext();
        else rejectPromise(err);
      });
    };
    tryNext();
  });
}

/** Tiny CDP client over the browser WebSocket (flattened target sessions). */
export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolvePromise, rejectPromise) => {
      this.ws.addEventListener('open', resolvePromise);
      this.ws.addEventListener('error', rejectPromise);
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolvePromise, rejectPromise } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rejectPromise(new Error(msg.error.message));
        else resolvePromise(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolvePromise, rejectPromise });
      this.ws.send(JSON.stringify(payload));
    });
  }
  /**
   * Evaluate an expression in the session, returning its value.
   * Throws with the exceptionDetails prefix when the page code throws.
   */
  async evalJs(expression, sessionId) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) {
      throw new Error('eval threw: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    }
    return r.result?.value;
  }
  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

/**
 * Create a fresh tab target, attach to it (flattened) and enable the
 * Page/Runtime domains; resolves to the session id every driver then
 * navigates and evaluates against.
 */
export async function attachPage(client) {
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
  await client.send('Page.enable', {}, sessionId);
  await client.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

/**
 * Poll `expression` in the session until `predicate(value)` holds.
 * Evaluation errors during polling (page not ready, context torn down
 * by a navigation) are swallowed and retried; on timeout the last seen
 * value (or error) is reported.
 */
export async function waitForValue(client, sessionId, expression, predicate, { label = 'condition', timeoutMs = 60_000, intervalMs = 500 } = {}) {
  const t0 = Date.now();
  let last;
  let lastError;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await client.evalJs(expression, sessionId);
      lastError = undefined;
      if (predicate(last)) return last;
    } catch (e) {
      lastError = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timeout waiting for ${label}; last=${JSON.stringify(last)}` +
    (lastError ? ` lastError=${lastError.message}` : ''),
  );
}

/**
 * Spawn the demo server (`examples/cesium-demo/serve-demo.mjs`) on `port`.
 * The caller owns the child and must kill it (finally blocks in drivers).
 */
export function launchDemoServer({ repoRoot, port }) {
  return spawn('node', ['examples/cesium-demo/serve-demo.mjs'], {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });
}

/** Poll `baseUrl + path` until it answers HTTP 200 (demo server readiness). */
export async function waitForServer(baseUrl, path = '/playground.html', { timeoutMs = 15_000, intervalMs = 200 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${baseUrl}${path}`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await sleep(intervalMs);
  }
  throw new Error(`demo server did not answer at ${baseUrl}${path} within ${timeoutMs} ms`);
}
