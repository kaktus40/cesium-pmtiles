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
 */

import { decodeCogTileFloat32, decodeCogTileSamples, readCogMetadata } from './cog-decoder';
import {
  CogOverview,
  DecodedFloatTile,
  DecodedSamplesTile,
  SampleFormat,
  TiffMetadata,
} from './cog-types';
import { RangeFetcher } from './range-fetcher';

/** Which COG task a worker job runs (metadata parse or tile decode). */
export type CogWorkerJobKind = 'samples' | 'float32' | 'metadata';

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

/**
 * Return a typed array's bytes as a transferable `ArrayBuffer`, copying
 * only when necessary.
 *
 * Decoders allocate a fresh buffer per tile, so in the common case the
 * typed array spans its whole (non-shared) buffer at offset 0 and that
 * buffer can be transferred directly — zero copy. When the typed array is
 * a view into a larger buffer (offset or trailing bytes), fall back to
 * copying just its bytes into a standalone buffer.
 */
function toTransferableBuffer(
  data: Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | Float32Array | Float64Array,
): ArrayBuffer {
  if (
    data.byteOffset === 0 &&
    data.buffer.byteLength === data.byteLength &&
    data.buffer instanceof ArrayBuffer
  ) {
    return data.buffer;
  }
  const copy = new ArrayBuffer(data.byteLength);
  new Uint8Array(copy).set(
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  );
  return copy;
}

/**
 * Worker-side metadata cache, keyed by the job's `RangeFetcher` (the real
 * worker entry uses one long-lived fetcher, so its cache persists for the
 * worker's lifetime; test doubles behave the same per fetcher instance).
 * A `WeakMap` keeps the cache's lifetime tied to the fetcher's.
 */
const metadataCacheByFetcher = new WeakMap<RangeFetcher, Map<string, TiffMetadata>>();

/** Get (creating on first use) the metadata cache belonging to `rangeFetcher`. */
function metadataCacheFor(rangeFetcher: RangeFetcher): Map<string, TiffMetadata> {
  let cache = metadataCacheByFetcher.get(rangeFetcher);
  if (!cache) {
    cache = new Map();
    metadataCacheByFetcher.set(rangeFetcher, cache);
  }
  return cache;
}

/**
 * Execute one decode job (worker side). Never throws: failures are returned
 * as `{ ok: false, error }` so the worker entry can simply post the result.
 *
 * @param request — job description (URL, metadata, tile position, kind).
 * @param rangeFetcher — the worker-local RangeFetcher used for tile reads.
 * @returns the response payload; transfer `response.data` when posting it.
 */
export async function runCogWorkerJob(
  request: CogWorkerDecodeRequest,
  rangeFetcher: RangeFetcher,
): Promise<CogWorkerDecodeResponse> {
  try {
    const metadataCache = metadataCacheFor(rangeFetcher);
    if (request.kind === 'metadata') {
      const metadata = await readCogMetadata(request.url, rangeFetcher);
      metadataCache.set(request.url, metadata);
      return { id: request.id, ok: true, kind: request.kind, metadata };
    }
    // Tile jobs normally carry metadata once per URL (the client omits it
    // afterwards); fall back to the cached copy, and refresh the cache
    // whenever a job does carry a (possibly newer) metadata object.
    if (request.metadata) {
      metadataCache.set(request.url, request.metadata);
    }
    const metadata = request.metadata ?? metadataCache.get(request.url);
    if (!metadata) {
      throw new Error(`COG worker ${request.kind} job ${request.id} is missing TIFF metadata.`);
    }
    if (request.kind === 'float32') {
      const tile: DecodedFloatTile = await decodeCogTileFloat32(
        request.url,
        rangeFetcher,
        metadata,
        request.tileX,
        request.tileY,
        request.overview,
      );
      return {
        id: request.id,
        ok: true,
        kind: request.kind,
        width: tile.width,
        height: tile.height,
        data: toTransferableBuffer(tile.heights),
      };
    }
    const tile: DecodedSamplesTile = await decodeCogTileSamples(
      request.url,
      rangeFetcher,
      metadata,
      request.tileX,
      request.tileY,
      request.overview,
    );
    return {
      id: request.id,
      ok: true,
      kind: request.kind,
      width: tile.width,
      height: tile.height,
      samplesPerPixel: tile.samplesPerPixel,
      bitsPerSample: tile.bitsPerSample,
      sampleFormat: tile.sampleFormat,
      data: toTransferableBuffer(tile.data),
    };
  } catch (err) {
    return {
      id: request.id,
      ok: false,
      kind: request.kind,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Pending job callbacks, keyed by correlation id. */
interface PendingJob {
  resolve: (response: CogWorkerDecodeResponse) => void;
  reject: (reason: Error) => void;
}

/**
 * Main-thread client for the COG decode worker. Sends decode jobs to a
 * worker and resolves each with the decoded tile rebuilt over the
 * transferred buffer — same result shapes as the direct core decoders
 * (`decodeCogTileSamples` / `decodeCogTileFloat32`), so providers can swap
 * the main-thread path for this client without other changes.
 */
export class CogWorkerDecoder {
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
    if (response.ok && (response.data || response.metadata)) {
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

  /** Send one job and await its response payload. */
  private send(request: Omit<CogWorkerDecodeRequest, 'id'>): Promise<CogWorkerDecodeResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('CogWorkerDecoder has been disposed.'));
    }
    const id = this.nextId++;
    const promise = new Promise<CogWorkerDecodeResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      this.worker.postMessage({ ...request, id });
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
    let data: DecodedSamplesTile['data'];
    if (bits <= 8) {
      data = format === SampleFormat.Signed && bits === 8 ? new Int8Array(buffer) : new Uint8Array(buffer);
    } else if (bits === 16) {
      data = format === SampleFormat.Signed ? new Int16Array(buffer) : new Uint16Array(buffer);
    } else if (bits === 32) {
      data =
        format === SampleFormat.Float
          ? new Float32Array(buffer)
          : format === SampleFormat.Signed
            ? new Int32Array(buffer)
            : new Uint32Array(buffer);
    } else if (bits === 64) {
      data = new Float64Array(buffer);
    } else {
      throw new Error(
        `COG worker returned samples with unsupported bitsPerSample ${response.bitsPerSample}.`,
      );
    }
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
