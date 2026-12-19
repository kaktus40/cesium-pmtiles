/**
 * @module core/cog-worker
 *
 * Purpose:
 *   Phase 3 off-main-thread COG work: metadata parsing and tile decoding.
 *   The COG core decoder is pure TypeScript over `fetch` +
 *   `DecompressionStream`, so it already runs unchanged inside a Web
 *   Worker; this module adds the small message protocol that moves the
 *   expensive part (Range fetch + IFD parse + decompression + predictor
 *   undo + native JPEG/WebP decode) off the UI thread:
 *
 *   Data flow:
 *     main thread (`CogWorkerDecoder`) --request--> worker entry
 *       (`src/worker/cog-worker.ts`) --`runCogWorkerJob` (this module)-->
 *       `readCogMetadata` (metadata jobs) or `decodeCogTileSamples` /
 *       `decodeCogTileFloat32` (tile jobs) with the worker's own
 *       `RangeFetcher` --transferable ArrayBuffer--> main thread, where the
 *       typed array is rebuilt over the transferred buffer (zero copy).
 *
 * Key design decisions / invariants:
 *   - `TiffMetadata` and `CogOverview` are plain JSON-shaped data (numbers,
 *     arrays, small objects), so they cross the structured-clone boundary
 *     as-is; no custom serialisation is needed. The trade-off is one clone
 *     of the metadata per job (tile offset arrays can be a few thousand
 *     numbers — negligible next to a tile decode).
 *   - Results are transferred, not copied: decoded tiles already live in
 *     a fresh standalone `ArrayBuffer` in the common case, so that buffer
 *     is listed in the `postMessage` transfer list directly (zero copy);
 *     the copy fallback only runs when the typed array is a view into a
 *     larger buffer. The worker retains no reference after transfer.
 *   - Metadata is sent once per URL: the client omits `metadata` from tile
 *     jobs after the worker has it (tracked by object identity, and primed
 *     by `readMetadata`), and the worker caches it per `RangeFetcher`
 *     (a `WeakMap`, so worker entries and test doubles sharing one fetcher
 *     share the cache). Tile jobs whose metadata object changed are
 *     re-sent and refresh the cached copy.
 *   - Jobs are correlated by a monotonically increasing numeric `id`;
 *     concurrent decodes are supported and may complete out of order.
 *   - `runCogWorkerJob` never throws: decoder errors are returned as
 *     `{ ok: false, error }` responses and re-thrown as `Error` on the main
 *     thread, so a failing tile rejects exactly its own promise.
 *   - The worker owns its `RangeFetcher` (bounded concurrency + retries);
 *     the main-thread fetcher is not shared. Metadata jobs let providers
 *     parse headers in the worker too; tile jobs then omit the metadata
 *     (sent once per URL, cached worker-side — see above).
 *   - `rgba` jobs go one step further: the worker decodes the overlapping
 *     internal tiles (through its own long-lived `CogTileSampleCache`,
 *     keyed by its `RangeFetcher`) *and* runs the per-pixel resampling
 *     (`composeRasterTile` in `cog-rasterize.ts`), returning final RGBA
 *     bytes. The main thread then only wraps them in an `ImageBitmap`.
 *     The interleaved native coordinates cross as a transferred copy
 *     (the caller's array stays intact for reuse/fallback).
 *   - Bitmap replies (`preferBitmap`, IMPROVEMENTS 2.1): an `rgba` request
 *     may ask for the composed tile to also come back as a transferred
 *     `ImageBitmap`, so the main thread can hand it straight to Cesium
 *     without the `ImageData` wrap and byte copy. The worker draws into
 *     an `OffscreenCanvas` and calls `transferToImageBitmap()` — a canvas
 *     that has a rendering context cannot itself be transferred (HTML
 *     spec), which is why the reply carries an `ImageBitmap`. The reply
 *     carries the RGBA `data` bytes alongside the bitmap (two
 *     zero-copy transfers, one compose): the bytes let the imagery
 *     provider keep populating its final-tile byte cache, so revisits
 *     still skip the worker entirely. Negotiation is per job: workers
 *     without that support (older engines, Node test doubles) simply
 *     reply with bytes as before, and the client's `composeBitmap`
 *     wraps those locally — so old worker scripts and new clients
 *     (and vice versa) still interoperate.
 *   - `returnSamples` replies (item 3): an `rgba` request may also ask
 *     for *copies* of the decoded internal sample tiles used by the
 *     compose to ride back alongside the result, so the main thread
 *     can store them in its sample cache / persistent IndexedDB cache
 *     (closing the 2.2 gap where worker-composed tiles bypassed
 *     persistence). The worker copies each tile's buffer before
 *     transfer — its own cache keeps the originals — and the entry
 *     transfers every copy. Opt-in per job (`CogWorkerComposeParams.
 *     returnSamples`); older workers ignore the flag and simply reply
 *     without samples.
 *   - Concurrency across workers is the pool's job (`cog-worker-pool.ts`):
 *     a single worker still serialises CPU-bound decode+compose, so
 *     providers can be given a {@link CogWorkerPool} that spreads jobs
 *     over several workers (least-busy first). Each pool child is a full
 *     `CogWorkerDecoder` with its own send-once metadata tracking, so
 *     the protocol above holds per worker.
 */

import {
  CogOverview,
  DecodedFloatTile,
  DecodedSamplesTile,
  BandMathOptions,
  DemRenderOptions,
  SampleFormat,
  TiffMetadata,
} from './cog-types';
import type { RasterSourceSpec } from './cog-rasterize';

/** Which COG task a worker job runs (metadata parse, tile decode, or full RGBA compose). */
export type CogWorkerJobKind = 'samples' | 'float32' | 'metadata' | 'rgba';

/**
 * One source COG of an `rgba` job, as sent over the wire. `metadata` may
 * be omitted after the first job for a URL (send-once, cached worker-side
 * per `RangeFetcher` — same rule as tile jobs).
 */
export interface CogWorkerRgbaSource {
  /** COG URL (the worker fetches it with its own RangeFetcher). */
  url: string;
  /** Parsed metadata; omitted once this worker has seen this exact object. */
  metadata?: TiffMetadata;
  /** Reduced-resolution level to sample (undefined = full resolution). */
  overview?: CogOverview;
  /** Lon/lat fallback bounds when the COG carries no georeferencing. */
  fallbackBounds?: { west: number; south: number; east: number; north: number };
}

/**
 * Parameters of a full RGBA compose (`CogWorkerDecoder.composeRgba`):
 * decode every overlapping internal tile of each source and resample
 * them into one output tile, entirely in the worker.
 */
export interface CogWorkerComposeParams {
  /** 1 source (`mode: 'single'`) or 3 single-band sources R,G,B (`mode: 'bands'`). */
  sources: RasterSourceSpec[];
  /** Composition mode (see `sources`). */
  mode: 'single' | 'bands';
  /**
   * Interleaved native-CRS (x, y) per output pixel, row-major, length
   * `outputWidth * outputHeight * 2`. A copy is transferred to the
   * worker; the caller's array is never detached.
   */
  nativeCoords: Float32Array;
  /** Output tile width in pixels (e.g. 256). */
  outputWidth: number;
  /** Output tile height in pixels (e.g. 256). */
  outputHeight: number;
  /** Stretch ceiling for >8-bit samples (see `sampleToByte`). */
  uint16StretchMax: number;
  /** Optional single-band DEM visualization (`colormap` / `hillshade`). */
  demRender?: DemRenderOptions;
  /** Optional two-band normalized spectral index (`NDVI`, `NDWI`, etc.). */
  bandMath?: BandMathOptions;
  /**
   * Also return copies of the decoded internal sample tiles used by
   * the compose (item 3), so the caller can persist them via its
   * sample/IndexedDB cache. Costs one copy+transfer per tile; only
   * set when persistence is enabled. Older workers ignore it.
   */
  returnSamples?: boolean;
}

/**
 * One decoded internal sample tile on the wire (`rgba` replies with
 * `returnSamples`, item 3). `data` is a standalone copy transferred
 * zero-copy by the worker entry — the worker-side cache keeps its
 * original, so a copy is made before transfer. `sourceIndex` indexes
 * `CogWorkerComposeParams.sources`; `(tileX, tileY)` are tile indices
 * at overview `level` (same keying as `CogTileSampleCache`).
 */
export interface CogWorkerRgbaSampleWire {
  /** Index into the job's `sources` array. */
  sourceIndex: number;
  /** Internal tile column index at `level`. */
  tileX: number;
  /** Internal tile row index at `level`. */
  tileY: number;
  /** Overview level of the source resolution sampled (0 = full). */
  level: number;
  /** Tile width in pixels. */
  width: number;
  /** Tile height in pixels. */
  height: number;
  /** Samples per pixel. */
  samplesPerPixel: number;
  /** Effective bits per sample: 1/2/4, 8, 16, 32 or 64. */
  bitsPerSample: number;
  /** Effective sample format: 1 unsigned, 2 signed, 3 float. */
  sampleFormat: SampleFormat;
  /** Copied sample bytes, transferred zero-copy. */
  data: ArrayBuffer;
}

/**
 * One returned sample tile, decoded back to a
 * {@link DecodedSamplesTile} by the client (item 3), with the routing
 * information needed to store it in a sample cache by source index.
 */
export interface CogWorkerReturnedSample {
  /** Index into the compose params' `sources` array. */
  sourceIndex: number;
  /** Internal tile column index at `level`. */
  tileX: number;
  /** Internal tile row index at `level`. */
  tileY: number;
  /** Overview level of the source resolution sampled (0 = full). */
  level: number;
  /** Decoded tile, same shape as `decodeCogTileSamples` results. */
  tile: DecodedSamplesTile;
}

/**
 * Result of a bitmap compose ({@link CogWorkerDecoderLike.composeBitmap}):
 * the ready-to-display bitmap plus, when available, the composed RGBA
 * bytes it was drawn from. Providers keep the bytes in their final-tile
 * cache so a revisit can re-wrap a fresh bitmap without a new worker job;
 * the bitmap itself is single-use (Cesium may close it).
 */
export interface CogComposedTileBitmap {
  /** Composed tile as an `ImageBitmap` (`outputWidth` × `outputHeight` pixels). */
  bitmap: ImageBitmap;
  /**
   * Composed RGBA bytes (`outputWidth * outputHeight * 4` long) when the
   * worker sent them alongside the bitmap (the built-in worker does) or
   * wrapped a bytes-only reply locally; absent only when a custom
   * worker/decoder replied with a bitmap and no bytes.
   */
  rgba?: Uint8ClampedArray<ArrayBuffer>;
  /**
   * Decoded internal sample tiles used by the compose, when the job
   * set `returnSamples` (item 3) — for the caller's sample/persistent
   * cache. Absent for older workers and when not requested.
   */
  samples?: CogWorkerReturnedSample[];
}

/**
 * Result of {@link CogWorkerDecoderLike.composeRgbaWithSamples}:
 * composed RGBA bytes plus, when requested and supported, the decoded
 * internal sample tiles used by the compose (item 3).
 */
export interface CogComposedTileRgba {
  /** Composed RGBA bytes (`outputWidth * outputHeight * 4`). */
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** Decoded internal tiles used by the compose, when available. */
  samples?: CogWorkerReturnedSample[];
}

/**
 * One decode job sent to the worker: decode the internal COG tile whose
 * top-left pixel sits at (`tileX`, `tileY`) pixels, at `overview` resolution
 * (full resolution when `overview` is undefined).
 */
export interface CogWorkerDecodeRequest {
  /** Correlation id, unique per in-flight job (assigned by the client). */
  id: number;
  /** Decode path: raw typed samples (`samples`) or Float32 heights (`float32`). */
  kind: CogWorkerJobKind;
  /** COG URL (the worker fetches it with its own RangeFetcher). */
  url: string;
  /**
   * Parsed TIFF metadata of the COG (structured-cloneable plain data).
   * Required on the first `samples`/`float32` job per URL (or primed by a
   * `metadata` job); later jobs for the same fetcher may omit it and the
   * worker reuses its cached copy. Ignored for `metadata` jobs (the
   * worker parses the header itself).
   */
  metadata?: TiffMetadata;
  /** Reduced-resolution level to decode, or undefined for full resolution. */
  overview?: CogOverview;
  /** X position in pixels of the internal tile within the chosen level. */
  tileX: number;
  /** Y position in pixels of the internal tile within the chosen level. */
  tileY: number;
  /** Source COGs (`rgba` jobs only): 1 in single mode, 3 (R,G,B) in bands mode. */
  sources?: CogWorkerRgbaSource[];
  /** Composition mode (`rgba` jobs only). */
  mode?: 'single' | 'bands';
  /**
   * Native coordinates as a standalone `ArrayBuffer` of Float32 pairs
   * (`rgba` jobs only). Sent as a transferred copy — see
   * {@link CogWorkerComposeParams.nativeCoords}.
   */
  nativeCoords?: ArrayBuffer;
  /** Output tile width in pixels (`rgba` jobs only). */
  outputWidth?: number;
  /** Output tile height in pixels (`rgba` jobs only). */
  outputHeight?: number;
  /** Stretch ceiling for >8-bit samples (`rgba` jobs only). */
  uint16StretchMax?: number;
  demRender?: DemRenderOptions;
  bandMath?: BandMathOptions;
  /**
   * Request an `ImageBitmap` reply (`rgba` jobs only, IMPROVEMENTS 2.1).
   * Workers without `OffscreenCanvas.transferToImageBitmap` ignore it
   * and reply with `data` bytes. Set by `composeBitmap`; `composeRgba`
   * always requests bytes.
   */
  preferBitmap?: boolean;
  /**
   * Return copies of the decoded internal sample tiles used by the
   * compose (`rgba` jobs only, item 3). Set via
   * `CogWorkerComposeParams.returnSamples`; ignored by older workers.
   */
  returnSamples?: boolean;
}

/**
 * Worker reply for one job. On success `data` holds the decoded samples as a
 * standalone `ArrayBuffer` (transferred, zero copy) whose element type is
 * implied by `kind` + `bitsPerSample`; on failure `error` carries the
 * decoder's message.
 */
export interface CogWorkerDecodeResponse {
  /** Correlation id echoed from the request. */
  id: number;
  /** True when the tile decoded successfully. */
  ok: boolean;
  /** Decode path that produced this response. */
  kind: CogWorkerJobKind;
  /** Tile width in pixels (success only). */
  width?: number;
  /** Tile height in pixels (success only). */
  height?: number;
  /** Samples per pixel (`samples` jobs only). */
  samplesPerPixel?: number;
  /** Effective bits per sample (`samples` jobs only): 1/2/4, 8, 16, 32 or 64. */
  bitsPerSample?: number;
  /** Effective sample format (`samples` jobs only): 1 unsigned, 2 signed, 3 float. */
  sampleFormat?: SampleFormat;
  /** Parsed metadata (`metadata` jobs only), plain structured-cloneable data. */
  metadata?: TiffMetadata;
  /** Decoded tile bytes, transferable (success only). */
  data?: ArrayBuffer;
  /**
   * Composed tile as a transferred `ImageBitmap` (`rgba` jobs with
   * `preferBitmap` only, success only; produced worker-side via
   * `OffscreenCanvas.transferToImageBitmap()` — a canvas with a 2d
   * context cannot be transferred itself). The built-in worker sends
   * `data` bytes alongside it (one compose, two zero-copy transfers)
   * so the client can both display the bitmap and cache the bytes;
   * `data` is absent only for custom workers replying bitmap-only.
   */
  bitmap?: ImageBitmap;
  /**
   * Copied decoded internal sample tiles (`rgba` jobs with
   * `returnSamples` only, success only, item 3). Each `data` buffer
   * is transferred by the worker entry alongside `data`/`bitmap`.
   */
  samples?: CogWorkerRgbaSampleWire[];
  /** Decoder error message (failure only). */
  error?: string;
}

/**
 * Minimal structural subset of the browser `Worker` interface used by
 * {@link CogWorkerDecoder}. Declared structurally (instead of naming the DOM
 * `Worker` type) so the client also accepts test doubles and Node-style
 * worker shims.
 */
export interface CogWorkerLike {
  /** Send a message to the worker, optionally transferring listed buffers. */
  postMessage(message: unknown, transfer?: Transferable[]): void;
  /** Register a `message` listener. */
  addEventListener(
    type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void;
  /** Remove a previously registered `message` listener. */
  removeEventListener(
    type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void;
  /** Terminate the worker (optional in test doubles). */
  terminate?: () => void;
}

export { runCogWorkerJob } from './cog-worker-job';


/**
 * Rebuild a typed sample array over a transferred buffer from its
 * wire `bitsPerSample`/`sampleFormat` (shared by `samples` replies
 * and returned-sample tiles). Sub-byte depths arrive unpacked to
 * bytes by the decoder, hence the `<= 8` branch.
 *
 * @throws on unsupported bit depths (corrupt/foreign worker reply).
 */
function sampleTypedArray(
  buffer: ArrayBuffer,
  bits: number,
  format: SampleFormat,
): DecodedSamplesTile['data'] {
  if (bits <= 8) {
    return format === SampleFormat.Signed && bits === 8
      ? new Int8Array(buffer)
      : new Uint8Array(buffer);
  }
  if (bits === 16) {
    return format === SampleFormat.Signed ? new Int16Array(buffer) : new Uint16Array(buffer);
  }
  if (bits === 32) {
    return format === SampleFormat.Float
      ? new Float32Array(buffer)
      : format === SampleFormat.Signed
        ? new Int32Array(buffer)
        : new Uint32Array(buffer);
  }
  if (bits === 64) {
    return new Float64Array(buffer);
  }
  throw new Error(`COG worker returned samples with unsupported bitsPerSample ${bits}.`);
}

/** Pending job callbacks, keyed by correlation id. */
interface PendingJob {
  resolve: (response: CogWorkerDecodeResponse) => void;
  reject: (reason: Error) => void;
}

/**
 * Common surface of a COG decode client usable by the Cesium providers:
 * a single-worker {@link CogWorkerDecoder} or a multi-worker
 * {@link CogWorkerPool} (`cog-worker-pool.ts`). Providers accept this
 * interface so callers can parallelise decode+compose across workers
 * without changing provider code.
 */
export interface CogWorkerDecoderLike {
  /** Decode one internal tile into raw typed samples (see `decodeCogTileSamples`). */
  decodeSamples(
    url: string,
    metadata: TiffMetadata,
    tileX: number,
    tileY: number,
    overview?: CogOverview,
  ): Promise<DecodedSamplesTile>;
  /** Decode one Float32 elevation tile (see `decodeCogTileFloat32`). */
  decodeFloat32(
    url: string,
    metadata: TiffMetadata,
    tileX: number,
    tileY: number,
    overview?: CogOverview,
  ): Promise<DecodedFloatTile>;
  /** Parse one COG's header/metadata in the worker (see `readCogMetadata`). */
  readMetadata(url: string): Promise<TiffMetadata>;
  /**
   * Full RGBA compose in the worker: decode the overlapping internal
   * tiles of every source and resample them into RGBA bytes, returning
   * transferable-ready `Uint8ClampedArray` bytes (4 per output pixel).
   */
  composeRgba(params: CogWorkerComposeParams): Promise<Uint8ClampedArray<ArrayBuffer>>;
  /**
   * Full RGBA compose like {@link composeRgba}, but the result also
   * comes back as an `ImageBitmap` the worker produced via
   * `OffscreenCanvas.transferToImageBitmap()` (IMPROVEMENTS 2.1),
   * avoiding a main-thread `ImageData` wrap and byte copy for display.
   * Optional on this interface so custom `CogWorkerDecoderLike` doubles
   * keep compiling; built-in clients (`CogWorkerDecoder`,
   * `CogWorkerPool`) implement it. Rejects when neither the worker nor
   * the local wrap-around can produce a bitmap — callers fall back to
   * {@link composeRgba}.
   */
  composeBitmap?(params: CogWorkerComposeParams): Promise<CogComposedTileBitmap>;
  /**
   * Full RGBA compose like {@link composeRgba}, additionally returning
   * the decoded internal sample tiles used by the compose when
   * `params.returnSamples` is set (item 3), so the caller can persist
   * them in its sample/IndexedDB cache. Optional on this interface
   * (custom doubles may lack it); built-in clients implement it.
   */
  composeRgbaWithSamples?(
    params: CogWorkerComposeParams,
  ): Promise<CogComposedTileRgba>;
  /** Release the underlying worker(s); the client must not be used afterwards. */
  dispose(): void;
}

/**
 * Main-thread client for the COG decode worker. Sends decode jobs to a
 * worker and resolves each with the decoded tile rebuilt over the
 * transferred buffer — same result shapes as the direct core decoders
 * (`decodeCogTileSamples` / `decodeCogTileFloat32`), so providers can swap
 * the main-thread path for this client without other changes.
 */
export class CogWorkerDecoder implements CogWorkerDecoderLike {
  private readonly worker: CogWorkerLike;
  private readonly pending = new Map<number, PendingJob>();
  private nextId = 1;
  private disposed = false;
  /**
   * Metadata objects already sent to the worker, by URL. Providers reuse
   * one parsed metadata object per COG, so after the first tile job (or a
   * `readMetadata` call, which primes this map) later jobs omit the
   * metadata payload instead of structured-cloning its tile-offset arrays
   * on every post. A different metadata object for the same URL is sent
   * again and refreshes the worker-side cache.
   */
  private readonly sentMetadata = new Map<string, TiffMetadata>();
  private readonly onMessage = (event: { data: unknown }): void => {
    const response = event.data as CogWorkerDecodeResponse | null;
    if (!response || typeof response.id !== 'number') return;
    const job = this.pending.get(response.id);
    if (!job) return;
    this.pending.delete(response.id);
    if (response.ok && (response.data || response.metadata || response.bitmap)) {
      job.resolve(response);
    } else {
      job.reject(
        new Error(
          response.error ?? `COG worker job ${response.id} failed without a message.`,
        ),
      );
    }
  };

  /** @param worker — a browser `Worker` running `dist/cog-worker.js` (or a test double). */
  constructor(worker: CogWorkerLike) {
    this.worker = worker;
    this.worker.addEventListener('message', this.onMessage);
  }

  /**
   * Return the metadata to embed in a tile job for `url`: the object
   * itself the first time this decoder sends it, `undefined` afterwards
   * (the worker already cached that exact object).
   */
  private metadataToSend(url: string, metadata: TiffMetadata): TiffMetadata | undefined {
    if (this.sentMetadata.get(url) === metadata) return undefined;
    this.sentMetadata.set(url, metadata);
    return metadata;
  }

  /** Send one job and await its response payload, optionally transferring buffers. */
  private send(
    request: Omit<CogWorkerDecodeRequest, 'id'>,
    transfer?: Transferable[],
  ): Promise<CogWorkerDecodeResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('CogWorkerDecoder has been disposed.'));
    }
    const id = this.nextId++;
    const promise = new Promise<CogWorkerDecodeResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      this.worker.postMessage({ ...request, id }, transfer);
    } catch (err) {
      this.pending.delete(id);
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return promise;
  }

  /**
   * Decode one internal tile into raw typed samples, in the worker.
   * Mirrors `decodeCogTileSamples` (same parameters after the fetcher).
   */
  async decodeSamples(
    url: string,
    metadata: TiffMetadata,
    tileX: number,
    tileY: number,
    overview?: CogOverview,
  ): Promise<DecodedSamplesTile> {
    const response = await this.send({
      kind: 'samples',
      url,
      metadata: this.metadataToSend(url, metadata),
      overview,
      tileX,
      tileY,
    });
    const buffer = response.data as ArrayBuffer;
    const bits = response.bitsPerSample ?? 8;
    const format = response.sampleFormat ?? SampleFormat.Unsigned;
    const data = sampleTypedArray(buffer, bits, format);
    return {
      width: response.width ?? 0,
      height: response.height ?? 0,
      samplesPerPixel: response.samplesPerPixel ?? 1,
      bitsPerSample: bits,
      data,
      sampleFormat: format,
      ...(metadata.extraSamples ? { extraSamples: metadata.extraSamples } : {}),
    };
  }

  /**
   * Decode one Float32 elevation tile, in the worker.
   * Mirrors `decodeCogTileFloat32` (same parameters after the fetcher).
   */
  async decodeFloat32(
    url: string,
    metadata: TiffMetadata,
    tileX: number,
    tileY: number,
    overview?: CogOverview,
  ): Promise<DecodedFloatTile> {
    const response = await this.send({
      kind: 'float32',
      url,
      metadata: this.metadataToSend(url, metadata),
      overview,
      tileX,
      tileY,
    });
    return {
      width: response.width ?? 0,
      height: response.height ?? 0,
      heights: new Float32Array(response.data as ArrayBuffer),
      sourceWidth: response.width ?? 0,
      sourceHeight: response.height ?? 0,
    };
  }

  /**
   * Compose one output tile's RGBA bytes entirely in the worker: the
   * worker decodes the overlapping internal tiles of each source (its
   * own sample cache) and runs the per-pixel resampling, so neither the
   * Range fetches nor the bilinear loop touch the main thread. Result
   * bytes are byte-identical to running `loadSourceTiles` +
   * `composeRasterTile` locally with the same parameters.
   *
   * The native coordinates are copied once and the copy's buffer is
   * transferred (zero-copy handover worker-side); `params.nativeCoords`
   * itself is never detached and stays usable by the caller.
   *
   * @param params — sources, mode, native coordinates and output size.
   * @returns RGBA bytes, `outputWidth * outputHeight * 4` long.
   */
  async composeRgba(params: CogWorkerComposeParams): Promise<Uint8ClampedArray<ArrayBuffer>> {
    const response = await this.sendCompose(params, false);
    return new Uint8ClampedArray(response.data as ArrayBuffer);
  }

  /**
   * Full RGBA compose like {@link composeRgba}, additionally returning
   * the decoded internal sample tiles when `params.returnSamples` is
   * set (item 3): each returned tile is rebuilt over its transferred
   * buffer (with the source metadata's `extraSamples` attached, like
   * {@link decodeSamples}) and routed by `sourceIndex`/`tileX`/`tileY`.
   * Older workers that ignore the flag yield `samples: undefined`.
   *
   * @param params — compose inputs (see {@link CogWorkerComposeParams}).
   * @returns the composed bytes and any returned sample tiles.
   */
  async composeRgbaWithSamples(
    params: CogWorkerComposeParams,
  ): Promise<CogComposedTileRgba> {
    const response = await this.sendCompose(params, false);
    return {
      rgba: new Uint8ClampedArray(response.data as ArrayBuffer),
      samples: this.decodeReturnedSamples(response, params),
    };
  }

  /**
   * Rebuild returned sample tiles (`rgba` replies, item 3) into
   * {@link DecodedSamplesTile}s routed by source index.
   *
   * @returns the tiles, or `undefined` when the reply carried none.
   */
  private decodeReturnedSamples(
    response: CogWorkerDecodeResponse,
    params: CogWorkerComposeParams,
  ): CogWorkerReturnedSample[] | undefined {
    if (!response.samples || response.samples.length === 0) return undefined;
    return response.samples.map((wire) => ({
      sourceIndex: wire.sourceIndex,
      tileX: wire.tileX,
      tileY: wire.tileY,
      level: wire.level,
      tile: {
        width: wire.width,
        height: wire.height,
        samplesPerPixel: wire.samplesPerPixel,
        bitsPerSample: wire.bitsPerSample,
        data: sampleTypedArray(wire.data, wire.bitsPerSample, wire.sampleFormat),
        sampleFormat: wire.sampleFormat,
        ...(params.sources[wire.sourceIndex]?.metadata.extraSamples
          ? { extraSamples: params.sources[wire.sourceIndex]!.metadata.extraSamples }
          : {}),
      },
    }));
  }

  /**
   * Full RGBA compose like {@link composeRgba}, additionally returning
   * an `ImageBitmap` (IMPROVEMENTS 2.1): the worker draws the composed
   * pixels into an `OffscreenCanvas`, converts it with
   * `transferToImageBitmap()`, and transfers the bitmap — so the main
   * thread skips the `ImageData` wrap and byte copy for display. The
   * composed bytes ride along (`rgba`) for callers that cache tiles.
   *
   * Negotiation is per job: if the worker cannot produce a bitmap (or
   * is an older build) it replies with bytes only, which are wrapped
   * into a local `ImageBitmap` here via `createImageBitmap(ImageData)`
   * (over a copy, keeping the returned `rgba` pristine for caching).
   * Rejects when neither path is possible (no `createImageBitmap`) —
   * callers fall back to {@link composeRgba}.
   *
   * @param params — sources, mode, native coordinates and output size.
   * @returns the bitmap (`outputWidth` × `outputHeight` pixels) and, when
   *          available, the RGBA bytes it was drawn from.
   */
  async composeBitmap(params: CogWorkerComposeParams): Promise<CogComposedTileBitmap> {
    const response = await this.sendCompose(params, true);
    if (response.bitmap) {
      const samples = this.decodeReturnedSamples(response, params);
      return {
        bitmap: response.bitmap,
        ...(response.data
          ? { rgba: new Uint8ClampedArray(response.data as ArrayBuffer) }
          : {}),
        ...(samples ? { samples } : {}),
      };
    }
    // Older/unsupported worker replied with bytes: wrap them locally.
    if (typeof createImageBitmap !== 'function' || typeof ImageData === 'undefined') {
      throw new Error(
        'composeBitmap: worker replied with RGBA bytes but this environment has no createImageBitmap/ImageData to wrap them in; use composeRgba instead.',
      );
    }
    const rgba = new Uint8ClampedArray(response.data as ArrayBuffer);
    const bitmap = await createImageBitmap(
      new ImageData(rgba.slice(), params.outputWidth, params.outputHeight),
      { imageOrientation: 'flipY', premultiplyAlpha: 'none' },
    );
    const samples = this.decodeReturnedSamples(response, params);
    return { bitmap, rgba, ...(samples ? { samples } : {}) };
  }

  /**
   * Shared `rgba` job sender behind {@link composeRgba} /
   * {@link composeBitmap}. Copies + transfers the native coordinates
   * (caller's array stays intact) and applies send-once metadata.
   *
   * @param params — compose inputs (see {@link CogWorkerComposeParams}).
   * @param preferBitmap — ask the worker for a bitmap reply (2.1).
   * @returns the raw worker response (`data` bytes and/or `bitmap`).
   */
  private async sendCompose(
    params: CogWorkerComposeParams,
    preferBitmap: boolean,
  ): Promise<CogWorkerDecodeResponse> {
    const coordsCopy = params.nativeCoords.slice();
    const coordsBuffer = coordsCopy.buffer as ArrayBuffer;
    const sources: CogWorkerRgbaSource[] = params.sources.map((s) => ({
      url: s.url,
      metadata: this.metadataToSend(s.url, s.metadata),
      ...(s.overview ? { overview: s.overview } : {}),
      ...(s.fallbackBounds ? { fallbackBounds: s.fallbackBounds } : {}),
    }));
    return this.send(
      {
        kind: 'rgba',
        url: params.sources[0]?.url ?? '',
        tileX: 0,
        tileY: 0,
        sources,
        mode: params.mode,
        nativeCoords: coordsBuffer,
        outputWidth: params.outputWidth,
        outputHeight: params.outputHeight,
        uint16StretchMax: params.uint16StretchMax,
        ...(params.demRender ? { demRender: params.demRender } : {}),
        ...(params.bandMath ? { bandMath: params.bandMath } : {}),
        ...(preferBitmap ? { preferBitmap: true } : {}),
        ...(params.returnSamples ? { returnSamples: true } : {}),
      },
      [coordsBuffer],
    );
  }

  /**
   * Parse one COG's header/metadata in the worker (Range reads + IFD parse
   * off the main thread). Mirrors `readCogMetadata` (same result shape).
   *
   * @param url — COG URL to parse.
   */
  async readMetadata(url: string): Promise<TiffMetadata> {
    const response = await this.send({ kind: 'metadata', url, tileX: 0, tileY: 0 });
    if (!response.metadata) {
      throw new Error(`COG worker returned no metadata for ${url}.`);
    }
    // Prime the send-once cache: subsequent tile jobs with this exact
    // metadata object omit it (the worker cached its own copy above).
    this.sentMetadata.set(url, response.metadata);
    return response.metadata;
  }

  /**
   * Reject every pending job, detach the message listener and terminate the
   * underlying worker. The decoder must not be used afterwards.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.removeEventListener('message', this.onMessage);
    for (const job of this.pending.values()) {
      job.reject(new Error('CogWorkerDecoder disposed while a decode was pending.'));
    }
    this.pending.clear();
    this.sentMetadata.clear();
    this.worker.terminate?.();
  }
}

/**
 * Create a {@link CogWorkerDecoder} backed by a real Web Worker loaded from
 * `workerUrl` (typically `dist/cog-worker.js` from this package's build).
 *
 * @param workerUrl — URL of the built worker script.
 * @throws when the runtime has no `Worker` global (e.g. Node.js tests —
 *         use a {@link CogWorkerLike} test double there instead).
 */
export function createCogWorkerDecoder(workerUrl: string | URL): CogWorkerDecoder {
  if (typeof Worker === 'undefined') {
    throw new Error(
      'createCogWorkerDecoder requires a Web Worker runtime (browser). ' +
        'In Node.js, pass a CogWorkerLike test double to CogWorkerDecoder instead.',
    );
  }
  return new CogWorkerDecoder(new Worker(workerUrl));
}
