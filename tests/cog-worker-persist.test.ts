/**
 * Worker-`rgba` persistence tests (follow-up item 3, closing the 2.2
 * gap): with `idbCache` enabled, worker compose jobs return copies of
 * the decoded internal sample tiles (`returnSamples`), the provider
 * stores them in the persistent cache, and a simulated reload (new
 * provider + new worker + new fetchers over the same store) serves
 * the same tile purely from that cache — zero worker jobs and zero
 * HTTP requests. Without `idbCache` the flag is never sent, so the
 * copy+transfer cost is only paid when persistence is wanted.
 *
 * Browser APIs (`ImageData`/`createImageBitmap`) are stubbed; the fake
 * worker runs the genuine `runCogWorkerJob` in-process.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import { CogWorkerDecoder } from '../src/core/cog-worker';
import { CogIdbCache, createMemoryCogIdbStore } from '../src/core/cog-idb-cache';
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

describe('worker rgba tiles persist into the sample/IndexedDB cache (item 3)', () => {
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

  it('worker-composed tiles survive a reload with zero worker jobs and zero HTTP', async () => {
    const captured: CapturedImage[] = [];
    const restore = installImageStubs(captured);
    // One shared store across both "sessions" (new cache objects below
    // simulate the reload; the memory store stands in for IndexedDB).
    const store = createMemoryCogIdbStore();
    const persistent1 = new CogIdbCache({ store });

    const workerFetcher1 = new RangeFetcher();
    const worker1 = new FakeWorker(workerFetcher1);
    const decoder1 = new CogWorkerDecoder(worker1);
    const fetcher1 = new RangeFetcher();
    const first = new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher1,
      cogWorkerDecoder: decoder1,
      tileWidth: 16,
      tileHeight: 16,
      idbCache: persistent1,
    });
    try {
      await first.readyPromise;
      await first.requestImage(centreTile.x, centreTile.y, LEVEL);
      expect(captured).toHaveLength(1);
      const expected = Array.from(captured[0]!.data);
      expect(expected.some((b, i) => i % 4 === 3 && b === 255)).toBe(true);

      // The compose really went through the worker, asked for samples,
      // and the returned internal tiles landed in the persistent cache
      // (metadata entry + >= 1 sample entries).
      const rgbaJobs = worker1.requests.filter((r) => r.kind === 'rgba');
      expect(rgbaJobs).toHaveLength(1);
      expect(rgbaJobs[0]!.returnSamples).toBe(true);
      expect(await persistent1.entryCount()).toBeGreaterThan(1);
      expect(workerFetcher1.httpCallCount).toBeGreaterThan(0);
    } finally {
      first.dispose();
      decoder1.dispose();
    }

    // Simulated reload: everything fresh except the persistent store.
    const persistent2 = new CogIdbCache({ store });
    const workerFetcher2 = new RangeFetcher();
    const worker2 = new FakeWorker(workerFetcher2);
    const decoder2 = new CogWorkerDecoder(worker2);
    const fetcher2 = new RangeFetcher();
    const second = new CogImageryProvider({
      url,
      cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher2,
      cogWorkerDecoder: decoder2,
      tileWidth: 16,
      tileHeight: 16,
      idbCache: persistent2,
    });
    try {
      await second.readyPromise;
      await second.requestImage(centreTile.x, centreTile.y, LEVEL);

      // Identical pixels, served locally from the persistent samples:
      // no worker job of any kind and no HTTP on either fetcher.
      expect(captured).toHaveLength(2);
      expect(Array.from(captured[1]!.data)).toEqual(Array.from(captured[0]!.data));
      expect(worker2.requests).toHaveLength(0);
      expect(fetcher2.httpCallCount).toBe(0);
      expect(workerFetcher2.httpCallCount).toBe(0);
    } finally {
      second.dispose();
      decoder2.dispose();
      restore();
    }
  });

  it('without idbCache the worker is never asked to return samples', async () => {
    const captured: CapturedImage[] = [];
    const restore = installImageStubs(captured);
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
      await provider.requestImage(centreTile.x, centreTile.y, LEVEL);
      const rgbaJobs = worker.requests.filter((r) => r.kind === 'rgba');
      expect(rgbaJobs).toHaveLength(1);
      expect(rgbaJobs[0]!.returnSamples).toBeUndefined();
    } finally {
      provider.dispose();
      decoder.dispose();
      restore();
    }
  });
});
