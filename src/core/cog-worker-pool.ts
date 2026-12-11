/**
 * @module core/cog-worker-pool
 *
 * Purpose:
 *   Multi-worker COG decode client (Phase 3 optimisation): a single Web
 *   Worker still serialises CPU-bound work (Range decompression, native
 *   JPEG/WebP decode, per-pixel RGBA resampling), so this pool spreads
 *   jobs over several workers — each running the same
 *   `dist/cog-worker.js` script with its own `RangeFetcher` and caches —
 *   and picks the least-busy worker per job. On multi-core machines a
 *   Cesium tile burst (imagery + terrain at several zoom levels) then
 *   decodes in parallel instead of queueing behind one thread.
 *
 * Data flow:
 *   provider -> `CogWorkerPool` (this module) -> least-busy child
 *     `CogWorkerDecoder` -> its own Worker -> `runCogWorkerJob`
 *     (`cog-worker.ts`) -> transferable result -> provider.
 *
 * Key design decisions / invariants:
 *   - The pool implements {@link CogWorkerDecoderLike}, exactly like the
 *     single-worker client, so providers accept either transparently.
 *   - Routing is least-in-flight (ties break to the lowest index):
 *     counters increment before dispatch and decrement on settle,
 *     whether the job resolves or rejects.
 *   - Metadata send-once holds *per child*: every child tracks the
 *     metadata objects it has sent to its own worker, so the first job
 *     routed to each worker carries the metadata once and later jobs to
 *     that worker omit it. A job never depends on another worker's
 *     cache — correctness does not rely on sticky routing.
 *   - `readMetadata` goes to the least-busy child like any other job;
 *     only the child that parsed it is primed, the others simply send
 *     the metadata object on their first tile job (one extra clone per
 *     worker per URL, negligible next to a tile decode).
 *   - `dispose()` disposes every child; jobs dispatched afterwards
 *     reject immediately, and in-flight jobs reject via their child.
 */

import {
  CogOverview,
  DecodedFloatTile,
  DecodedSamplesTile,
  TiffMetadata,
} from './cog-types';
import {
  CogComposedTileBitmap,
  CogComposedTileRgba,
  CogWorkerComposeParams,
  CogWorkerDecoder,
  CogWorkerDecoderLike,
} from './cog-worker';

/**
 * Least-busy pool of COG worker clients. See module header for the
 * routing and metadata invariants.
 */
export class CogWorkerPool implements CogWorkerDecoderLike {
  private readonly decoders: CogWorkerDecoderLike[];
  /** In-flight job count per child, same order as `decoders`. */
  private readonly inflight: number[];
  private disposed = false;

  /**
   * @param decoders — child clients (one per worker). Must be non-empty;
   *        typically built by {@link createCogWorkerPool} or from test
   *        doubles wrapping `runCogWorkerJob`.
   * @throws when `decoders` is empty.
   */
  constructor(decoders: CogWorkerDecoderLike[]) {
    if (!Array.isArray(decoders) || decoders.length === 0) {
      throw new Error('CogWorkerPool requires at least one worker decoder.');
    }
    this.decoders = decoders;
    this.inflight = decoders.map(() => 0);
  }

  /** Number of workers in the pool. */
  get size(): number {
    return this.decoders.length;
  }

  /** Index of the least-busy child (lowest in-flight count, first on ties). */
  private pickChild(): number {
    let best = 0;
    for (let i = 1; i < this.inflight.length; i++) {
      if ((this.inflight[i] ?? 0) < (this.inflight[best] ?? 0)) best = i;
    }
    return best;
  }

  /** Dispatch one job to the least-busy child, tracking its in-flight count. */
  private async dispatch<T>(run: (decoder: CogWorkerDecoderLike) => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new Error('CogWorkerPool has been disposed.');
    }
    const index = this.pickChild();
    this.inflight[index] = (this.inflight[index] ?? 0) + 1;
    try {
      return await run(this.decoders[index] as CogWorkerDecoderLike);
    } finally {
      this.inflight[index] = Math.max(0, (this.inflight[index] ?? 0) - 1);
    }
  }

  /** Decode one internal tile into raw typed samples, on the least-busy worker. */
  decodeSamples(
    url: string,
    metadata: TiffMetadata,
    tileX: number,
    tileY: number,
    overview?: CogOverview,
  ): Promise<DecodedSamplesTile> {
    return this.dispatch((d) => d.decodeSamples(url, metadata, tileX, tileY, overview));
  }

  /** Decode one Float32 elevation tile, on the least-busy worker. */
  decodeFloat32(
    url: string,
    metadata: TiffMetadata,
    tileX: number,
    tileY: number,
    overview?: CogOverview,
  ): Promise<DecodedFloatTile> {
    return this.dispatch((d) => d.decodeFloat32(url, metadata, tileX, tileY, overview));
  }

  /** Compose one RGBA tile (decode + resample), on the least-busy worker. */
  composeRgba(params: CogWorkerComposeParams): Promise<Uint8ClampedArray<ArrayBuffer>> {
    return this.dispatch((d) => d.composeRgba(params));
  }

  /**
   * Compose one RGBA tile with a transferred `ImageBitmap` (2.1), on
   * the least-busy child that supports `composeBitmap`. Built-in
   * children (`CogWorkerDecoder`) always do; custom doubles may not.
   *
   * @throws when no child supports bitmap composition (callers fall
   *         back to {@link composeRgba}).
   */
  async composeBitmap(params: CogWorkerComposeParams): Promise<CogComposedTileBitmap> {
    if (this.disposed) {
      throw new Error('CogWorkerPool has been disposed.');
    }
    let best = -1;
    for (let i = 0; i < this.decoders.length; i++) {
      const child = this.decoders[i] as CogWorkerDecoderLike;
      if (typeof child.composeBitmap !== 'function') continue;
      if (best === -1 || (this.inflight[i] ?? 0) < (this.inflight[best] ?? 0)) best = i;
    }
    if (best === -1) {
      throw new Error(
        'CogWorkerPool.composeBitmap: no child worker supports bitmap composition; use composeRgba.',
      );
    }
    this.inflight[best] = (this.inflight[best] ?? 0) + 1;
    try {
      const child = this.decoders[best] as CogWorkerDecoderLike;
      return await (child.composeBitmap as NonNullable<CogWorkerDecoderLike['composeBitmap']>)(
        params,
      );
    } finally {
      this.inflight[best] = Math.max(0, (this.inflight[best] ?? 0) - 1);
    }
  }

  /**
   * Compose one RGBA tile returning the decoded internal tiles too
   * (item 3), on the least-busy child that supports
   * `composeRgbaWithSamples`. Built-in children always do.
   *
   * @throws when no child supports it (callers fall back to
   *         {@link composeRgba}).
   */
  async composeRgbaWithSamples(
    params: CogWorkerComposeParams,
  ): Promise<CogComposedTileRgba> {
    if (this.disposed) {
      throw new Error('CogWorkerPool has been disposed.');
    }
    let best = -1;
    for (let i = 0; i < this.decoders.length; i++) {
      const child = this.decoders[i] as CogWorkerDecoderLike;
      if (typeof child.composeRgbaWithSamples !== 'function') continue;
      if (best === -1 || (this.inflight[i] ?? 0) < (this.inflight[best] ?? 0)) best = i;
    }
    if (best === -1) {
      throw new Error(
        'CogWorkerPool.composeRgbaWithSamples: no child worker supports returning samples; use composeRgba.',
      );
    }
    this.inflight[best] = (this.inflight[best] ?? 0) + 1;
    try {
      const child = this.decoders[best] as CogWorkerDecoderLike;
      return await (child.composeRgbaWithSamples as NonNullable<
        CogWorkerDecoderLike['composeRgbaWithSamples']
      >)(params);
    } finally {
      this.inflight[best] = Math.max(0, (this.inflight[best] ?? 0) - 1);
    }
  }

  /** Parse one COG's metadata on the least-busy worker. */
  readMetadata(url: string): Promise<TiffMetadata> {
    return this.dispatch((d) => d.readMetadata(url));
  }

  /** Dispose every child worker. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const decoder of this.decoders) {
      try {
        decoder.dispose();
      } catch {
        // Disposing siblings must continue even if one child misbehaves.
      }
    }
  }
}

/**
 * Create a {@link CogWorkerPool} of `poolSize` real Web Workers loaded
 * from `workerUrl` (typically `dist/cog-worker.js`).
 *
 * @param workerUrl — URL of the built worker script.
 * @param poolSize — worker count (default 2; values < 1 clamp to 1).
 *        2–4 workers cover typical browser core counts without
 *        oversubscribing; more mostly adds idle threads.
 * @throws when the runtime has no `Worker` global (Node.js tests).
 */
export function createCogWorkerPool(workerUrl: string | URL, poolSize = 2): CogWorkerPool {
  const size = Math.max(1, Math.floor(poolSize) || 1);
  const decoders: CogWorkerDecoder[] = [];
  for (let i = 0; i < size; i++) {
    decoders.push(new CogWorkerDecoder(new Worker(workerUrl)));
  }
  return new CogWorkerPool(decoders);
}

/**
 * Create the decode client for a provider's `cogWorkerUrl` option:
 * a single worker for `poolSize <= 1`, a pool otherwise. Providers use
 * this so `cogWorkerPoolSize` needs no branching at call sites.
 *
 * @param workerUrl — URL of the built worker script.
 * @param poolSize — worker count (default: 1 = single worker).
 */
export function createCogWorkerDecoderForUrl(
  workerUrl: string | URL,
  poolSize = 1,
): CogWorkerDecoderLike {
  if (Math.floor(poolSize) > 1) {
    return createCogWorkerPool(workerUrl, poolSize);
  }
  if (typeof Worker === 'undefined') {
    throw new Error(
      'createCogWorkerDecoderForUrl requires a Web Worker runtime (browser). ' +
        'In Node.js, pass a CogWorkerLike test double to CogWorkerDecoder instead.',
    );
  }
  return new CogWorkerDecoder(new Worker(workerUrl));
}
