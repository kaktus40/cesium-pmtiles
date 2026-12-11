/**
 * `CogImageryProvider` worker-compose tests (optimisation points 2, 5, 6):
 * with a worker decoder the provider sends `rgba` jobs (decode+resample
 * in the worker) instead of raw `samples` jobs, caches final RGBA tiles
 * so Cesium revisits cost zero worker jobs, optionally prefetches
 * same-level neighbours, and falls back to the local sample path when the
 * worker compose fails. Browser APIs (`ImageData`/`createImageBitmap`)
 * are stubbed; tiles are 16x16 for speed against the real COG fixtures.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import { CogWorkerDecoderLike } from '../src/core/cog-worker';
import { CogWorkerDecoder } from '../src/core/cog-worker';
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

interface CapturedImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  ImageData?: unknown;
  createImageBitmap?: unknown;
};

const savedImageData = stubbedGlobals.ImageData;
const savedCreateImageBitmap = stubbedGlobals.createImageBitmap;

/** Install ImageData/createImageBitmap stubs capturing wrapped pixels. */
function installImageStubs(captured: CapturedImage[]): () => void {
  class FakeImageData {
    constructor(
      public readonly data: Uint8ClampedArray,
      public readonly width: number,
      public readonly height: number,
    ) {}
  }
  stubbedGlobals.ImageData = FakeImageData;
  stubbedGlobals.createImageBitmap = async (img: CapturedImage) => {
    captured.push({ data: img.data, width: img.width, height: img.height });
    return { width: img.width, height: img.height, close: () => undefined };
  };
  return () => {
    stubbedGlobals.ImageData = savedImageData;
    stubbedGlobals.createImageBitmap = savedCreateImageBitmap;
  };
}

/** Let queued microtasks/timers (prefetch scheduling) drain. */
async function flushPrefetch(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

/**
 * Wait until the worker-job count stops growing (in-flight prefetches
 * settled), so disposing the decoder afterwards stays silent.
 */
async function flushUntilQuiet(countJobs: () => number): Promise<void> {
  let last = -1;
  let stable = 0;
  for (let i = 0; i < 100 && stable < 3; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const c = countJobs();
    if (c === last) stable++;
    else {
      stable = 0;
      last = c;
    }
  }
}

describe('CogImageryProvider worker compose + RGBA cache + prefetch', () => {
  let server: CogRangeServer;
  let url: string;
  let centreTile: { x: number; y: number };
  const LEVEL = 9;

  beforeAll(async () => {
    server = await startCogRangeServer();
    url = `${server.baseUrl}/test_imagery.cog.tif`;
    const meta = await readCogMetadata(url, new RangeFetcher());
    const bounds = getCogLonLatBounds(meta)!;
    centreTile = lonLatToTile(
      (bounds.west + bounds.east) / 2,
      (bounds.south + bounds.north) / 2,
      LEVEL,
    );
  });
  afterAll(async () => {
    await server.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeProvider(decoder: CogWorkerDecoderLike | CogWorkerDecoder, extra = {}) {
    return new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      cogWorkerDecoder: decoder,
      tileWidth: 16,
      tileHeight: 16,
      ...extra,
    });
  }

  it('composes in the worker (rgba jobs only) and caches final RGBA tiles', async () => {
    const captured: CapturedImage[] = [];
    const restore = installImageStubs(captured);
    const worker = new FakeWorker(new RangeFetcher());
    const decoder = new CogWorkerDecoder(worker);
    const provider = makeProvider(decoder);
    try {
      await provider.readyPromise;
      await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(captured).toHaveLength(1);
      expect(captured[0]?.data.length).toBe(16 * 16 * 4);
      expect([...captured[0]!.data].some((b, i) => i % 4 === 3 && b === 255)).toBe(true);

      const rgbaJobs = () => worker.requests.filter((r) => r.kind === 'rgba');
      expect(rgbaJobs()).toHaveLength(1);
      expect(worker.requests.filter((r) => r.kind === 'samples')).toHaveLength(0);

      // Repeat request: fresh bitmap wrap, but no new worker compose.
      await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(captured).toHaveLength(2);
      expect(Array.from(captured[1]!.data)).toEqual(Array.from(captured[0]!.data));
      expect(rgbaJobs()).toHaveLength(1);
    } finally {
      provider.dispose();
      decoder.dispose();
      restore();
    }
  });

  it('prefetchNeighbors warms same-level neighbours in the RGBA cache', async () => {
    const captured: CapturedImage[] = [];
    const restore = installImageStubs(captured);
    const worker = new FakeWorker(new RangeFetcher());
    const decoder = new CogWorkerDecoder(worker);
    const provider = makeProvider(decoder, { prefetchNeighbors: true });
    try {
      await provider.readyPromise;
      await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      await flushPrefetch();
      const rgbaJobs = () => worker.requests.filter((r) => r.kind === 'rgba').length;
      const afterPrefetch = rgbaJobs();
      expect(afterPrefetch).toBeGreaterThan(1); // centre + >=1 neighbour

      await provider.requestImage(centreTile.x + 1, centreTile.y, LEVEL);
      expect(rgbaJobs()).toBe(afterPrefetch); // east neighbour was warmed
      // Drain this request's own prefetch before disposal (silent teardown).
      await flushUntilQuiet(rgbaJobs);
    } finally {
      provider.dispose();
      decoder.dispose();
      restore();
    }
  });

  it('falls back to local sample decode when the worker compose fails', async () => {
    const captured: CapturedImage[] = [];
    const restore = installImageStubs(captured);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // Reference capture via a healthy worker-compose provider.
    const goodWorker = new FakeWorker(new RangeFetcher());
    const goodDecoder = new CogWorkerDecoder(goodWorker);
    const good = makeProvider(goodDecoder);
    await good.readyPromise;
    await good.requestImage(centreTile.x, centreTile.y, LEVEL);
    const expected = Array.from(captured[captured.length - 1]!.data);
    good.dispose();
    goodDecoder.dispose();

    // Failing compose, working raw-sample decode -> local compose path.
    const worker = new FakeWorker(new RangeFetcher());
    const decoder = new CogWorkerDecoder(worker);
    const failing: CogWorkerDecoderLike = {
      decodeSamples: (...args) => decoder.decodeSamples(...args),
      decodeFloat32: (...args) => decoder.decodeFloat32(...args),
      readMetadata: (...args) => decoder.readMetadata(...args),
      composeRgba: async () => {
        throw new Error('worker compose unavailable');
      },
      dispose: () => decoder.dispose(),
    };
    const provider = makeProvider(failing);
    try {
      await provider.readyPromise;
      await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(Array.from(captured[captured.length - 1]!.data)).toEqual(expected);
      expect(warn).toHaveBeenCalled();
      expect(worker.requests.filter((r) => r.kind === 'samples').length).toBeGreaterThan(0);
      expect(worker.requests.filter((r) => r.kind === 'rgba')).toHaveLength(0);
    } finally {
      provider.dispose();
      decoder.dispose();
      restore();
    }
  });
});
