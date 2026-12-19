/**
 * @module core/cog-worker-job
 *
 * Purpose:
 *   Worker-side execution of COG decode jobs (`runCogWorkerJob`): the
 *   pure half of the Phase 3 protocol that runs inside `dist/cog-worker.js`
 *   (and in Node test doubles). Split out of `cog-worker.ts` (which owns
 *   the wire types and the main-thread client) to keep both modules
 *   focused; `cog-worker.ts` re-exports `runCogWorkerJob` so existing
 *   imports are unchanged.
 *
 * Data flow:
 *   worker entry message -> `runCogWorkerJob` -> core decoders /
 *   rasterizer with the worker-local `RangeFetcher` -> response whose
 *   `data` buffer is transferred back zero-copy (see the module header
 *   of `cog-worker.ts` for the protocol invariants).
 *
 * Key design decisions / invariants:
 *   - Never throws: failures return `{ ok: false, error }`.
 *   - Metadata and decoded-sample caches are `WeakMap`s keyed by the
 *     job's `RangeFetcher`, so a long-lived worker fetcher keeps them
 *     for the worker's lifetime while test doubles stay isolated.
 *   - Bitmap replies (IMPROVEMENTS 2.1): an `rgba` job with
 *     `preferBitmap` draws the composed pixels into an
 *     `OffscreenCanvas` (`putImageData`), converts it with
 *     `transferToImageBitmap()` (a canvas holding a 2d context cannot
 *     be transferred itself), and returns the bitmap in the response's
 *     `bitmap` field *alongside* the usual `data` bytes — one compose,
 *     two zero-copy transfers, so the main thread can display the
 *     bitmap directly and still cache the bytes. Environments without
 *     that support (older engines, Node) ignore the hint and reply
 *     with bytes, exactly as before.
 *   - Returned samples (item 3): an `rgba` job with `returnSamples`
 *     attaches copies of the decoded internal tiles used by the
 *     compose to the reply, so the main thread can persist them in
 *     its sample/IndexedDB cache; the worker-side cache keeps the
 *     originals (each copy is made before transfer).
 */

import { decodeCogTileFloat32, decodeCogTileSamples, readCogMetadata } from './cog-decoder';
import type {
  CogWorkerDecodeRequest,
  CogWorkerDecodeResponse,
} from './cog-worker';
import {
  CogTileSampleCache,
  RasterSourceSpec,
  composeRasterTile,
  loadSourceTiles,
  prepareRasterSource,
} from './cog-rasterize';
import {
  DecodedFloatTile,
  DecodedSamplesTile,
  SampleFormat,
  TiffMetadata,
} from './cog-types';
import { toStandaloneArrayBuffer } from './array-buffer';
import { RangeFetcher } from './range-fetcher';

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
 * Worker-side decoded-sample caches for `rgba` jobs, keyed by the job's
 * `RangeFetcher` (same lifetime rule as the metadata cache above): a
 * long-lived worker fetcher keeps its decoded internal tiles across
 * Cesium tile requests, so neighbouring output tiles decode once.
 */
const sampleCacheByFetcher = new WeakMap<RangeFetcher, CogTileSampleCache>();

/** Get (creating on first use) the sample cache belonging to `rangeFetcher`. */
function sampleCacheFor(rangeFetcher: RangeFetcher): CogTileSampleCache {
  let cache = sampleCacheByFetcher.get(rangeFetcher);
  if (!cache) {
    cache = new CogTileSampleCache(rangeFetcher, 96);
    sampleCacheByFetcher.set(rangeFetcher, cache);
  }
  return cache;
}

/** Native-coordinate bounding box of interleaved (x, y) Float32 pairs. */
function nativeCoordsBbox(coords: Float32Array): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < coords.length; i += 2) {
    const x = coords[i] ?? 0;
    const y = coords[i + 1] ?? 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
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
    // `rgba` jobs resolve metadata per source inside their branch (the
    // top-level `metadata` field stays unused there), so the shared
    // requirement below only applies to the single-tile job kinds.
    if (request.kind === 'rgba') {
      // Full pipeline in the worker: resolve each source's metadata
      // (send-once cache), decode the overlapping internal tiles through
      // the worker-side sample cache, then compose RGBA bytes here.
      const wireSources = request.sources ?? [];
      if (wireSources.length === 0 || !request.nativeCoords || !request.outputWidth || !request.outputHeight) {
        throw new Error(`COG worker rgba job ${request.id} is missing sources or native coordinates.`);
      }
      const specs: RasterSourceSpec[] = wireSources.map((source) => {
        if (source.metadata) metadataCache.set(source.url, source.metadata);
        const resolved = source.metadata ?? metadataCache.get(source.url);
        if (!resolved) {
          throw new Error(`COG worker rgba job ${request.id} is missing TIFF metadata for ${source.url}.`);
        }
        return {
          url: source.url,
          metadata: resolved,
          ...(source.overview ? { overview: source.overview } : {}),
          ...(source.fallbackBounds ? { fallbackBounds: source.fallbackBounds } : {}),
        };
      });
      const nativeCoords = new Float32Array(request.nativeCoords);
      const prepared = specs.map((s) => prepareRasterSource(s));
      const bbox = nativeCoordsBbox(nativeCoords);
      const cache = sampleCacheFor(rangeFetcher);
      await Promise.all(prepared.map((s) => loadSourceTiles(cache, s, bbox)));
      const rgba = composeRasterTile({
        sources: prepared,
        mode: request.mode ?? 'single',
        nativeCoords,
        outputWidth: request.outputWidth,
        outputHeight: request.outputHeight,
        uint16StretchMax: request.uint16StretchMax ?? 65535,
        ...(request.demRender ? { demRender: request.demRender } : {}),
        ...(request.bandMath ? { bandMath: request.bandMath } : {}),
      });
      // Item 3: optionally return copies of the decoded internal
      // tiles so the main thread can persist them (IndexedDB sample
      // cache). The worker-side cache keeps the originals, hence the
      // copy: `toStandaloneArrayBuffer(...).slice(0)` always allocates
      // a fresh buffer that the worker entry then transfers. Tile
      // keys are `tx * 65536 + ty` (see `cog-rasterize.ts` tileKey).
      const returnedSamples = request.returnSamples
        ? prepared.flatMap((source, sourceIndex) =>
            [...source.tiles.entries()].map(([key, tile]) => ({
              sourceIndex,
              tileX: Math.floor(key / 65536),
              tileY: key % 65536,
              level: source.overview?.level ?? 0,
              width: tile.width,
              height: tile.height,
              samplesPerPixel: tile.samplesPerPixel,
              bitsPerSample: tile.bitsPerSample,
              sampleFormat: tile.sampleFormat ?? SampleFormat.Unsigned,
              data: toStandaloneArrayBuffer(tile.data).slice(0) as ArrayBuffer,
            })),
          )
        : undefined;
      // Bitmap fast-path (2.1): hand back a transferred ImageBitmap
      // alongside the bytes when requested and supported here. A canvas
      // with a 2d context cannot be transferred, hence
      // transferToImageBitmap(). putImageData copies the pixels into
      // the canvas synchronously, so the byte buffer can then be
      // transferred as `data` as usual (provider byte cache).
      if (
        request.preferBitmap &&
        typeof OffscreenCanvas !== 'undefined' &&
        typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function'
      ) {
        const canvas = new OffscreenCanvas(request.outputWidth, request.outputHeight);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error(`COG worker rgba job ${request.id}: OffscreenCanvas 2d context unavailable.`);
        }
        // Flip rows vertically so the transferred ImageBitmap matches WebGL's
        // bottom-up texture origin (texImage2D ignores UNPACK_FLIP_Y_WEBGL
        // for ImageBitmap), while `data` remains top-down for RGBA caches.
        const w = request.outputWidth;
        const h = request.outputHeight;
        const rowBytes = w * 4;
        const flipped = new Uint8ClampedArray(rgba.length);
        for (let row = 0; row < h; row++) {
          const srcOffset = (h - 1 - row) * rowBytes;
          flipped.set(rgba.subarray(srcOffset, srcOffset + rowBytes), row * rowBytes);
        }
        ctx.putImageData(new ImageData(flipped, w, h), 0, 0);
        return {
          id: request.id,
          ok: true,
          kind: request.kind,
          width: request.outputWidth,
          height: request.outputHeight,
          data: toStandaloneArrayBuffer(rgba),
          bitmap: canvas.transferToImageBitmap(),
          ...(returnedSamples ? { samples: returnedSamples } : {}),
        };
      }
      if (
        request.preferBitmap &&
        typeof createImageBitmap === 'function' &&
        typeof ImageData !== 'undefined'
      ) {
        const bitmap = await createImageBitmap(
          new ImageData(
            rgba as Uint8ClampedArray<ArrayBuffer>,
            request.outputWidth,
            request.outputHeight,
          ),
          { imageOrientation: 'flipY', premultiplyAlpha: 'none' },
        );
        return {
          id: request.id,
          ok: true,
          kind: request.kind,
          width: request.outputWidth,
          height: request.outputHeight,
          data: toStandaloneArrayBuffer(rgba),
          bitmap,
          ...(returnedSamples ? { samples: returnedSamples } : {}),
        };
      }
      return {
        id: request.id,
        ok: true,
        kind: request.kind,
        width: request.outputWidth,
        height: request.outputHeight,
        data: toStandaloneArrayBuffer(rgba),
        ...(returnedSamples ? { samples: returnedSamples } : {}),
      };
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
        data: toStandaloneArrayBuffer(tile.heights),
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
      data: toStandaloneArrayBuffer(tile.data),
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
