/**
 * @module core/runtime-support
 *
 * Purpose:
 *   Runtime capability probes for the browser APIs this library relies on,
 *   with one deliberate focus: ZSTD decompression. COG internal tiles may
 *   use TIFF compression 50000 (ZSTD) — see `cog-decompress.ts` — but that
 *   codec is only available where the runtime exposes a native
 *   `DecompressionStream('zstd')` (Chrome/Edge recent versions; absent in
 *   Firefox and Safari as of writing). There is intentionally **no** WASM
 *   fallback: applications should detect the gap up front (this module)
 *   and either warn the user or re-encode such COGs with GDAL
 *   (`gdal_translate -co COMPRESS=DEFLATE`), rather than paying a decoder
 *   download for every visitor.
 *
 * Data flow:
 *   application / demo page at startup
 *     -> `detectRuntimeCapabilities()` (or the narrower `isZstdSupported()`)
 *     -> branching on the returned booleans (feature matrix UI, codec
 *        pre-flight checks, graceful degradation messages).
 *
 * Key design decisions / invariants:
 *   - Probes are pure feature tests: they never fetch, decode tile data, or
 *     mutate the passed scope. The `zstd`/`gzip`/`deflate` probes construct
 *     a throwaway `DecompressionStream` — construction is the documented
 *     support signal (unsupported formats throw synchronously).
 *   - No caching: constructing probe streams is cheap, and never caching
 *     keeps the result truthful if a host page stubs globals (tests do).
 *   - The optional `scope` parameter exists for unit tests and exotic
 *     hosts (workers expose a different global); production callers use
 *     the default `globalThis`.
 *   - Every probe is exception-safe: any access that throws (locked-down
 *     engines, privacy modes) reports `false` instead of propagating.
 */

/** Minimal structural view of the globals these probes look at. */
export interface RuntimeCapabilitiesScope {
  /** `DecompressionStream` constructor, when the runtime provides one. */
  DecompressionStream?: new (format: string) => unknown;
  /** `createImageBitmap` function (JPEG/WebP COG tiles, PMTiles imagery). */
  createImageBitmap?: unknown;
  /** `OffscreenCanvas` constructor (worker-side bitmap composition). */
  OffscreenCanvas?: unknown;
  /** `indexedDB` factory (persistent COG tile cache). */
  indexedDB?: unknown;
  /** `navigator` object (Service Worker registration lives here). */
  navigator?: { serviceWorker?: unknown };
  /** `Worker` constructor (Phase 3 off-main-thread COG decoding). */
  Worker?: unknown;
  /** `crossOriginIsolated` global (COOP/COEP deployment context flag). */
  crossOriginIsolated?: boolean;
}

/**
 * Snapshot of the host capabilities `cesium-pmtiles` can exploit.
 *
 * `gzip`/`deflate` back PMTiles archive/tile decompression and COG Deflate
 * tiles; `zstd` gates TIFF compression 50000 only. `createImageBitmap` is
 * required for JPEG/WebP-compressed COG tiles and PMTiles imagery bitmaps;
 * `offscreenCanvas` enables worker-side `ImageBitmap` transfer;
 * `indexedDb` enables the persistent COG cache; `serviceWorker` enables
 * Mode A (SW) PMTiles routing; `webWorker` enables Phase 3 decoding.
 */
export interface RuntimeCapabilities {
  decompressionStream: boolean;
  gzip: boolean;
  deflate: boolean;
  zstd: boolean;
  createImageBitmap: boolean;
  offscreenCanvas: boolean;
  indexedDb: boolean;
  serviceWorker: boolean;
  webWorker: boolean;
  crossOriginIsolated: boolean;
}

/**
 * Probe one `DecompressionStream` format by constructing a throwaway
 * stream. Construction throws synchronously for unsupported formats, which
 * is exactly the signal we need; the probe stream is never read from.
 *
 * @param scope — global scope to probe (defaults to `globalThis`).
 * @param format — `DecompressionStream` format name (`'gzip'`, `'deflate'`,
 *   `'zstd'`).
 * @returns `true` iff the constructor exists and accepts the format.
 */
function probeDecompressionFormat(
  scope: RuntimeCapabilitiesScope,
  format: string,
): boolean {
  let ctor: RuntimeCapabilitiesScope['DecompressionStream'];
  try {
    ctor = scope.DecompressionStream;
  } catch {
    return false;
  }
  if (typeof ctor !== 'function') return false;
  try {
    new ctor(format);
    return true;
  } catch {
    return false;
  }
}

/**
 * Test whether this runtime can decompress ZSTD-compressed COG tiles
 * (TIFF compression 50000) natively via `DecompressionStream('zstd')`.
 *
 * This is the pre-flight check applications should run before offering a
 * ZSTD COG to `CogImageryProvider`/`CogTerrainProvider`: where it returns
 * `false`, those providers fail tile decoding with an explicit
 * re-encode-with-GDAL error (see `cog-decompress.ts`).
 *
 * @param scope — global scope to probe (defaults to `globalThis`); tests
 *   and non-window hosts pass their own.
 * @returns `true` iff `DecompressionStream('zstd')` can be constructed.
 */
export function isZstdSupported(
  scope: RuntimeCapabilitiesScope = globalThis as RuntimeCapabilitiesScope,
): boolean {
  return probeDecompressionFormat(scope, 'zstd');
}

/**
 * Probe the full set of host capabilities this library can exploit (see
 * {@link RuntimeCapabilities}). Each field is an independent boolean so
 * callers can render a feature matrix or degrade individual features.
 *
 * @param scope — global scope to probe (defaults to `globalThis`).
 * @returns a fresh capabilities snapshot (never cached, never throws).
 */
export function detectRuntimeCapabilities(
  scope: RuntimeCapabilitiesScope = globalThis as RuntimeCapabilitiesScope,
): RuntimeCapabilities {
  // Accessing a property can itself throw on hostile/locked-down scopes,
  // so every read goes through this guard before the presence test.
  const safeGet = (read: () => unknown): unknown => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  const present = (read: () => unknown): boolean => {
    const value = safeGet(read);
    return value !== undefined && value !== null;
  };
  return {
    decompressionStream: safeGet(() => scope.DecompressionStream) !== undefined,
    gzip: probeDecompressionFormat(scope, 'gzip'),
    deflate: probeDecompressionFormat(scope, 'deflate'),
    zstd: probeDecompressionFormat(scope, 'zstd'),
    createImageBitmap: present(() => scope.createImageBitmap),
    offscreenCanvas: present(() => scope.OffscreenCanvas),
    indexedDb: present(() => scope.indexedDB),
    serviceWorker: present(() => scope.navigator?.serviceWorker),
    webWorker: present(() => scope.Worker),
    crossOriginIsolated: safeGet(() => scope.crossOriginIsolated) === true,
  };
}
