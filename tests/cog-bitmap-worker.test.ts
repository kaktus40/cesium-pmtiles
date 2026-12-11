/**
 * `ImageBitmap` worker-reply tests (IMPROVEMENTS 2.1):
 *
 * - `rgba` jobs with `preferBitmap` return a transferred `ImageBitmap`
 *   (worker-side `OffscreenCanvas.transferToImageBitmap()` — a canvas
 *   holding a 2d context cannot be transferred itself) *alongside* the
 *   RGBA bytes, so providers can display the bitmap and still cache
 *   the bytes for revisits.
 * - Without that support the worker replies with bytes and
 *   `composeBitmap` wraps them locally; with no `createImageBitmap`
 *   either, it rejects explicitly (callers fall back to `composeRgba`).
 * - `CogWorkerPool.composeBitmap` routes to the least-busy supporting
 *   child.
 * - `CogImageryProvider.requestImage` returns the worker bitmap
 *   directly for cold tiles (no main-thread `createImageBitmap` call),
 *   and uses the bytes path when the decoder has no `composeBitmap`.
 *
 * Browser APIs are stubbed; the fake worker runs the genuine
 * `runCogWorkerJob` in-process.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import {
  CogWorkerComposeParams,
  CogWorkerDecodeRequest,
  CogWorkerDecoder,
  CogWorkerDecoderLike,
  CogWorkerLike,
  runCogWorkerJob,
} from '../src/core/cog-worker';
import { CogWorkerPool } from '../src/core/cog-worker-pool';
import { readCogMetadata } from '../src/core/cog-decoder';
import { getCogLonLatBounds } from '../src/core/cog-geo';
import { CogImageryProvider } from '../src/cesium/cog-imagery-provider';
import { FakeWorker } from './helpers/fake-worker';
import { CogRangeServer, startCogRangeServer } from './helpers/range-server';

const rad = (deg: number) => (deg * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Slippy-map tile coordinates (WebMercator) for a lon/lat in degrees. */
function lonLatToTile(lon: number, lat: number, level: number): { x: number; y: number } {
  const n = 2 ** level;
  const latRad = rad(Math.max(-85.0511, Math.min(85.0511, lat)));
  return {
    x: Math.floor(((lon + 180) / 360) * n),
    y: Math.floor(
      ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
    ),
  };
}

/** Fake Cesium with a mathematically real WebMercator tiling scheme. */
function makeFakeImageryCesium() {
  class FakeWebMercatorTilingScheme {
    readonly rectangle = { west: -Math.PI, south: rad(-85.0511), east: Math.PI, north: rad(85.0511) };
    tileXYToRectangle(x: number, y: number, level: number) {
      const n = 2 ** level;
      const mercLat = (ty: number) => deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))));
      return {
        west: rad(-180 + (360 * x) / n),
        south: rad(mercLat(y + 1)),
        east: rad(-180 + (360 * (x + 1)) / n),
        north: rad(mercLat(y)),
      };
    }
  }
  return {
    WebMercatorTilingScheme: FakeWebMercatorTilingScheme,
    Rectangle: {
      fromDegrees: (west: number, south: number, east: number, north: number) => ({
        west: rad(west),
        south: rad(south),
        east: rad(east),
        north: rad(north),
      }),
    },
    Event: class {
      addEventListener(): void {}
    },
    Credit: class {
      constructor(public readonly text: string) {}
    },
  };
}

/** Fake `ImageData` recording its pixel buffer (subset used by the code). */
class FakeImageData {
  constructor(
    public readonly data: Uint8ClampedArray,
    public readonly width: number,
    public readonly height: number,
  ) {}
}

/** Fake transferred bitmap carrying the drawn pixels for assertions. */
class FakeImageBitmap {
  constructor(
    public readonly width: number,
    public readonly height: number,
    public readonly pixels: Uint8ClampedArray,
  ) {}
  close(): void {}
}

/** Fake `OffscreenCanvas` capturing `putImageData`, then "transferring". */
class FakeOffscreenCanvas {
  drawn: { data: Uint8ClampedArray; width: number; height: number } | undefined;
  constructor(
    public readonly width: number,
    public readonly height: number,
  ) {}
  getContext(kind: string): unknown {
    if (kind !== '2d') return null;
    return {
      putImageData: (img: FakeImageData) => {
        this.drawn = { data: img.data, width: img.width, height: img.height };
      },
    };
  }
  transferToImageBitmap(): FakeImageBitmap {
    return new FakeImageBitmap(this.width, this.height, this.drawn!.data);
  }
}

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  OffscreenCanvas?: unknown;
  ImageData?: unknown;
  createImageBitmap?: unknown;
};

const saved = {
  OffscreenCanvas: stubbedGlobals.OffscreenCanvas,
  ImageData: stubbedGlobals.ImageData,
  createImageBitmap: stubbedGlobals.createImageBitmap,
};

/** Install canvas/bitmap browser stubs; returns a restore function. */
function installBitmapStubs(
  createImageBitmapImpl?: (
    source: { width: number; height: number; data?: Uint8ClampedArray },
  ) => Promise<unknown>,
): () => void {
  stubbedGlobals.OffscreenCanvas = FakeOffscreenCanvas;
  stubbedGlobals.ImageData = FakeImageData;
  stubbedGlobals.createImageBitmap =
    createImageBitmapImpl ??
    (async (source: { width: number; height: number; data?: Uint8ClampedArray }) => ({
      width: source.width,
      height: source.height,
      pixels: source.data as Uint8ClampedArray,
      close: () => undefined,
    }));
  return () => {
    stubbedGlobals.OffscreenCanvas = saved.OffscreenCanvas;
    stubbedGlobals.ImageData = saved.ImageData;
    stubbedGlobals.createImageBitmap = saved.createImageBitmap;
  };
}

/** Remove bitmap-related globals (simulate an engine without them). */
function removeBitmapSupport(): void {
  stubbedGlobals.OffscreenCanvas = undefined;
  stubbedGlobals.createImageBitmap = undefined;
}

describe('COG worker ImageBitmap replies (2.1)', () => {
  let server: CogRangeServer;
  let url: string;
  let params: CogWorkerComposeParams;
  let centreTile: { x: number; y: number };
  const LEVEL = 9;

  beforeAll(async () => {
    server = await startCogRangeServer();
    url = `${server.baseUrl}/test_imagery.cog.tif`;
    const meta = await readCogMetadata(url, new RangeFetcher());
    const bounds = getCogLonLatBounds(meta)!;
    const centreLon = (bounds.west + bounds.east) / 2;
    const centreLat = (bounds.south + bounds.north) / 2;
    params = {
      sources: [{ url, metadata: meta }],
      mode: 'single',
      nativeCoords: new Float32Array([centreLon, centreLat]),
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
    };
    centreTile = lonLatToTile(centreLon, centreLat, LEVEL);
  });
  afterAll(async () => {
    await server.close();
  });
  afterEach(() => {
    stubbedGlobals.OffscreenCanvas = saved.OffscreenCanvas;
    stubbedGlobals.ImageData = saved.ImageData;
    stubbedGlobals.createImageBitmap = saved.createImageBitmap;
  });

  it('composeBitmap returns the worker-transferred bitmap with the composed pixels', async () => {
    const restore = installBitmapStubs();
    const decoder = new CogWorkerDecoder(new FakeWorker(new RangeFetcher()));
    try {
      const bytes = await decoder.composeRgba(params);
      const { bitmap, rgba } = await decoder.composeBitmap(params);
      // Bytes ride along with the bitmap (provider byte-cache contract).
      expect(rgba).toBeInstanceOf(Uint8ClampedArray);
      expect(Array.from(rgba!)).toEqual(Array.from(bytes));
      expect(bitmap).toBeInstanceOf(FakeImageBitmap);
      expect(bitmap.width).toBe(1);
      expect(bitmap.height).toBe(1);
      expect(Array.from((bitmap as unknown as FakeImageBitmap).pixels)).toEqual(
        Array.from(bytes),
      );
      expect((bitmap as unknown as FakeImageBitmap).pixels[3]).toBe(255);
    } finally {
      decoder.dispose();
      restore();
    }
  });

  it('worker job without bitmap support replies with bytes despite preferBitmap', async () => {
    removeBitmapSupport();
    const meta = await readCogMetadata(url, new RangeFetcher());
    const request: CogWorkerDecodeRequest = {
      id: 7,
      kind: 'rgba',
      url,
      tileX: 0,
      tileY: 0,
      sources: [{ url, metadata: meta }],
      mode: 'single',
      nativeCoords: params.nativeCoords.buffer as ArrayBuffer,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      preferBitmap: true,
    };
    const response = await runCogWorkerJob(request, new RangeFetcher());
    expect(response.ok).toBe(true);
    expect(response.data).toBeInstanceOf(ArrayBuffer);
    expect(response.bitmap).toBeUndefined();
  });

  /** Hand-rolled worker double replying with fixed bytes (older build). */
  function bytesOnlyWorker(): CogWorkerLike {
    const listeners = new Set<(e: { data: unknown }) => void>();
    return {
      postMessage(message: unknown) {
        const req = message as CogWorkerDecodeRequest;
        queueMicrotask(() => {
          for (const l of listeners) {
            l({
              data: {
                id: req.id,
                ok: true,
                kind: 'rgba',
                width: 1,
                height: 1,
                data: new Uint8ClampedArray([10, 20, 30, 255]).buffer,
              },
            });
          }
        });
      },
      addEventListener: (_t, l) => listeners.add(l),
      removeEventListener: (_t, l) => listeners.delete(l),
    };
  }

  it('composeBitmap wraps a bytes reply locally when the worker cannot bitmap', async () => {
    const restore = installBitmapStubs();
    const decoder = new CogWorkerDecoder(bytesOnlyWorker());
    try {
      const { bitmap, rgba } = (await decoder.composeBitmap(params)) as unknown as {
        bitmap: FakeImageBitmap;
        rgba?: Uint8ClampedArray;
      };
      expect(Array.from(bitmap.pixels)).toEqual([10, 20, 30, 255]);
      expect(rgba).toBeInstanceOf(Uint8ClampedArray);
      expect(Array.from(rgba!)).toEqual([10, 20, 30, 255]);
    } finally {
      decoder.dispose();
      restore();
    }
  });

  it('composeBitmap rejects explicitly when no bitmap path exists anywhere', async () => {
    removeBitmapSupport();
    const decoder = new CogWorkerDecoder(bytesOnlyWorker());
    try {
      await expect(decoder.composeBitmap(params)).rejects.toThrow(/createImageBitmap/);
    } finally {
      decoder.dispose();
    }
  });

  it('pool composeBitmap routes to the least-busy supporting child', async () => {
    const calls: string[] = [];
    const makeChild = (name: string, withBitmap: boolean): CogWorkerDecoderLike => ({
      decodeSamples: () => Promise.reject(new Error('unused')),
      decodeFloat32: () => Promise.reject(new Error('unused')),
      readMetadata: () => Promise.reject(new Error('unused')),
      composeRgba: () => Promise.reject(new Error('unused')),
      ...(withBitmap
        ? {
            composeBitmap: () => {
              calls.push(name);
              return Promise.resolve({
                bitmap: new FakeImageBitmap(1, 1, new Uint8ClampedArray([1, 2, 3, 255])) as unknown as ImageBitmap,
                rgba: new Uint8ClampedArray([1, 2, 3, 255]),
              });
            },
          }
        : {}),
      dispose: () => undefined,
    });
    const pool = new CogWorkerPool([
      makeChild('bytes-only', false),
      makeChild('bitmap', true),
    ]);
    const { bitmap, rgba } = await pool.composeBitmap(params);
    expect(bitmap).toBeInstanceOf(FakeImageBitmap);
    expect(Array.from(rgba!)).toEqual([1, 2, 3, 255]);
    expect(calls).toEqual(['bitmap']);
    pool.dispose();
  });

  it('CogImageryProvider returns the worker bitmap directly for cold tiles', async () => {
    let createImageBitmapCalls = 0;
    const restore = installBitmapStubs(async (source: { width: number; height: number }) => {
      createImageBitmapCalls++;
      return { width: source.width, height: source.height, close: () => undefined };
    });
    const worker = new FakeWorker(new RangeFetcher());
    const decoder = new CogWorkerDecoder(worker);
    const provider = new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      cogWorkerDecoder: decoder,
      tileWidth: 16,
      tileHeight: 16,
    });
    try {
      await provider.readyPromise;
      const bitmap = await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(bitmap).toBeInstanceOf(FakeImageBitmap);
      expect((bitmap as unknown as FakeImageBitmap).pixels.length).toBe(16 * 16 * 4);
      // The whole point of 2.1: no main-thread wrap/copy for this tile.
      expect(createImageBitmapCalls).toBe(0);
      const rgbaJobs = worker.requests.filter((r) => r.kind === 'rgba');
      expect(rgbaJobs).toHaveLength(1);
      expect(rgbaJobs[0]?.preferBitmap).toBe(true);

      // Revisit: served from the byte cache the bitmap compose populated
      // (fresh local wrap, no second worker job).
      const revisit = await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(revisit).toBeDefined();
      expect(revisit).not.toBeInstanceOf(FakeImageBitmap);
      expect(createImageBitmapCalls).toBe(1);
      expect(worker.requests.filter((r) => r.kind === 'rgba')).toHaveLength(1);
    } finally {
      provider.dispose();
      decoder.dispose();
      restore();
    }
  });

  it('CogImageryProvider falls back to bytes when the decoder lacks composeBitmap', async () => {
    const sources: string[] = [];
    const restore = installBitmapStubs(async (source: unknown) => {
      sources.push(source instanceof FakeImageData ? 'imageData' : 'other');
      const s = source as { width: number; height: number };
      return { width: s.width, height: s.height, close: () => undefined };
    });
    const real = new CogWorkerDecoder(new FakeWorker(new RangeFetcher()));
    const bytesOnlyDecoder: CogWorkerDecoderLike = {
      decodeSamples: (...a) => real.decodeSamples(...a),
      decodeFloat32: (...a) => real.decodeFloat32(...a),
      readMetadata: (u) => real.readMetadata(u),
      composeRgba: (p) => real.composeRgba(p),
      dispose: () => real.dispose(),
    };
    const provider = new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      cogWorkerDecoder: bytesOnlyDecoder,
      tileWidth: 16,
      tileHeight: 16,
    });
    try {
      await provider.readyPromise;
      const bitmap = await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(bitmap).toBeDefined();
      expect(sources).toEqual(['imageData']);
    } finally {
      provider.dispose();
      restore();
    }
  });
});
