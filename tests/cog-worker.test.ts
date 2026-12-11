/**
 * Phase 3 tests: Web Worker COG decoding (protocol + client over a fake
 * worker double running the real `runCogWorkerJob`), the imagery tile cache
 * through the worker loader, and `CogTerrainProvider` heightmap terrain
 * (main thread + worker) with a minimal fake Cesium namespace — against
 * the bundled fixtures in `examples/COG/` served over real HTTP 206.
 *
 * (The former COG quantized-mesh/TIN terrain encoding was removed: mesh
 * generation on the fly in the browser proved impractical; COG terrain is
 * heightmap-only now.)
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import {
  CogWorkerDecodeRequest,
  CogWorkerDecoder,
  CogWorkerLike,
  runCogWorkerJob,
} from '../src/core/cog-worker';
import { decodeCogTileFloat32, decodeCogTileSamples, readCogMetadata } from '../src/core/cog-decoder';
import {
  CogTileSampleCache,
  composeRasterTile,
  loadSourceTiles,
  prepareRasterSource,
} from '../src/cesium/cog-rasterizer';
import { CogTerrainProvider } from '../src/cesium/cog-terrain-provider';

/**
 * In-process fake worker: runs the genuine worker-side job handler
 * (`runCogWorkerJob`) with its own RangeFetcher, then delivers the response
 * to registered listeners — exercising the exact client protocol without a
 * browser Worker.
 */
class FakeWorker implements CogWorkerLike {
  private readonly listeners = new Set<(event: { data: unknown }) => void>();
  terminated = false;
  /** Every request posted by the client, for protocol assertions. */
  readonly requests: CogWorkerDecodeRequest[] = [];

  constructor(private readonly fetcher: RangeFetcher) {}

  postMessage(message: unknown): void {
    const request = message as CogWorkerDecodeRequest;
    this.requests.push(request);
    void runCogWorkerJob(request, this.fetcher).then((response) => {
      queueMicrotask(() => {
        for (const listener of this.listeners) listener({ data: response });
      });
    });
  }

  addEventListener(
    _type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: 'message',
    listener: (event: { data: unknown }) => void,
  ): void {
    this.listeners.delete(listener);
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** Minimal fake Cesium namespace sufficient for CogTerrainProvider. */
function makeFakeCesium() {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  class FakeGeographicTilingScheme {
    readonly ellipsoid = {};
    positionToTileXY(): { x: number; y: number } {
      return { x: 0, y: 0 };
    }
    tileXYToRectangle(): { west: number; south: number; east: number; north: number } {
      // Whole fixture extent (test_terrain: -122.6..-120.552, 35.852..37.9).
      return { west: rad(-122.6), south: rad(35.852), east: rad(-120.552), north: rad(37.9) };
    }
    getNumberOfXTilesAtLevel(): number {
      return 2;
    }
  }
  class FakeCartesian3 {
    constructor(
      public readonly x: number,
      public readonly y: number,
      public readonly z: number,
    ) {}
  }
  class FakeBoundingSphere {
    constructor(
      public readonly center: FakeCartesian3,
      public readonly radius: number,
    ) {}
  }
  class FakeCartographic {
    constructor(
      public readonly longitude: number,
      public readonly latitude: number,
      public readonly height = 0,
    ) {}
  }
  class FakeHeightmapTerrainData {
    constructor(public readonly options: Record<string, unknown>) {}
  }
  return {
    GeographicTilingScheme: FakeGeographicTilingScheme,
    Cartesian3: FakeCartesian3,
    BoundingSphere: FakeBoundingSphere,
    Cartographic: FakeCartographic,
    HeightmapTerrainData: FakeHeightmapTerrainData,
    Event: class {
      addEventListener(): void {}
    },
    Credit: class {
      constructor(public readonly text: string) {}
    },
    TileAvailability: class {
      addAvailableTileRange(): void {}
      isTileAvailable(): boolean {
        return true;
      }
    },
    TerrainProvider: {
      getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000,
    },
  };
}

describe('COG worker decoding + heightmap terrain (Phase 3)', () => {
  let server: Server;
  let baseUrl: string;
  const cogDir = join(process.cwd(), 'examples/COG');

  beforeAll(async () => {
    server = createServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0]!;
      const filePath = join(cogDir, reqPath);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        res.writeHead(404);
        res.end();
        return;
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', `"${st.size}-${st.mtimeMs}"`);
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number(match[1]);
        const end = match[2] !== undefined ? Math.min(Number(match[2]), st.size - 1) : st.size - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': end - start + 1,
        });
        createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Length': st.size });
        createReadStream(filePath).pipe(res);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('decodes typed samples through the worker client identical to the direct path', async () => {
    const directFetcher = new RangeFetcher();
    const workerFetcher = new RangeFetcher();
    const decoder = new CogWorkerDecoder(new FakeWorker(workerFetcher));
    const url = `${baseUrl}/test_s2_red.cog.tif`;
    const meta = await readCogMetadata(url, directFetcher);

    const direct = await decodeCogTileSamples(url, directFetcher, meta, 0, 0);
    const viaWorker = await decoder.decodeSamples(url, meta, 0, 0);

    expect(viaWorker.width).toBe(direct.width);
    expect(viaWorker.height).toBe(direct.height);
    expect(viaWorker.samplesPerPixel).toBe(1);
    expect(viaWorker.bitsPerSample).toBe(16);
    expect(viaWorker.data).toBeInstanceOf(Uint16Array);
    expect(Array.from(viaWorker.data)).toEqual(Array.from(direct.data));
    // Spot-check the known fixture values (red = 500 + x + 2y).
    expect((viaWorker.data as Uint16Array)[20 * 256 + 10]).toBe(550);
    decoder.dispose();
  });

  it('decodes Float32 heights through the worker client identical to the direct path', async () => {
    const directFetcher = new RangeFetcher();
    const decoder = new CogWorkerDecoder(new FakeWorker(new RangeFetcher()));
    const url = `${baseUrl}/test_terrain_fp.cog.tif`; // predictor 3 fixture
    const meta = await readCogMetadata(url, directFetcher);

    const direct = await decodeCogTileFloat32(url, directFetcher, meta, 0, 0);
    const viaWorker = await decoder.decodeFloat32(url, meta, 0, 0);

    expect(viaWorker.heights).toBeInstanceOf(Float32Array);
    expect(viaWorker.heights.length).toBe(direct.heights.length);
    expect(Array.from(viaWorker.heights)).toEqual(Array.from(direct.heights));
    expect(viaWorker.heights[200 + 100 * 256]).toBeCloseTo(175.48, 1);
    decoder.dispose();
  });

  it('rejects with the decoder message when a worker job fails', async () => {
    const decoder = new CogWorkerDecoder(new FakeWorker(new RangeFetcher()));
    const url = `${baseUrl}/test_s2_red.cog.tif`;
    const meta = await readCogMetadata(url, new RangeFetcher());
    // Tile far outside the image: the decoder must reject, not hang.
    await expect(decoder.decodeSamples(url, meta, 10_000_000, 0)).rejects.toThrow(/out of range/);
    decoder.dispose();
  });

  it('feeds the imagery tile cache through the worker loader', async () => {
    const fetcher = new RangeFetcher();
    const decoder = new CogWorkerDecoder(new FakeWorker(new RangeFetcher()));
    const files = [
      `${baseUrl}/test_s2_red.cog.tif`,
      `${baseUrl}/test_s2_green.cog.tif`,
      `${baseUrl}/test_s2_blue.cog.tif`,
    ];
    const metas = await Promise.all(files.map((u) => readCogMetadata(u, fetcher)));
    const sources = files.map((url, i) => prepareRasterSource({ url, metadata: metas[i]! }));
    const cache = new CogTileSampleCache(fetcher, 96, (source, tx, ty) =>
      decoder.decodeSamples(
        source.url,
        source.metadata,
        tx * source.effTileW,
        ty * source.effTileL,
        source.overview,
      ),
    );
    const bbox = { minX: 450000, minY: 5404880, maxX: 455120, maxY: 5410000 };
    await Promise.all(sources.map((s) => loadSourceTiles(cache, s, bbox)));

    // Same ground-truth pixel as the main-thread bands test: R/G/B stretched.
    const centre = new Float32Array([450000 + 2005, 5410000 - 2005]);
    const rgba = composeRasterTile({
      sources,
      mode: 'bands',
      nativeCoords: centre,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 3000,
    });
    expect(Array.from(rgba)).toEqual([94, 179, 238, 255]);
    decoder.dispose();
  });

  it('serves heightmap terrain data by default', async () => {
    const fakeCesium = makeFakeCesium();
    const provider = new CogTerrainProvider({
      url: `${baseUrl}/test_terrain.cog.tif`,
      cesium: fakeCesium as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      width: 17,
      height: 17,
    });
    await provider.readyPromise;

    const data = (await provider.requestTileGeometry(0, 0, 0)) as unknown as {
      options: { buffer: Float32Array; minimumHeight: number; maximumHeight: number };
    };
    expect(data).toBeInstanceOf(fakeCesium.HeightmapTerrainData);
    expect(data.options.buffer).toBeInstanceOf(Float32Array);
    expect(data.options.buffer.length).toBe(17 * 17);
    expect(data.options.minimumHeight).toBeLessThan(data.options.maximumHeight);
  });

  it('sends metadata once per URL, then omits it (worker-side cache)', async () => {
    const worker = new FakeWorker(new RangeFetcher());
    const decoder = new CogWorkerDecoder(worker);
    const url = `${baseUrl}/test_terrain_fp.cog.tif`;
    const meta = await decoder.readMetadata(url);

    const first = await decoder.decodeFloat32(url, meta, 0, 0);
    const second = await decoder.decodeFloat32(url, meta, 0, 0);

    const tileJobs = worker.requests.filter((r) => r.kind === 'float32');
    expect(tileJobs).toHaveLength(2);
    // readMetadata primed the worker cache, so both tile jobs omit the
    // metadata payload yet still decode identically.
    expect(tileJobs[0]?.metadata).toBeUndefined();
    expect(tileJobs[1]?.metadata).toBeUndefined();
    expect(Array.from(second.heights)).toEqual(Array.from(first.heights));

    // A fresh metadata object for the same URL is sent again (refresh).
    const reparsed = await readCogMetadata(url, new RangeFetcher());
    await decoder.decodeFloat32(url, reparsed, 0, 0);
    const tileJobsAfter = worker.requests.filter((r) => r.kind === 'float32');
    expect(tileJobsAfter[2]?.metadata).toBe(reparsed);
    decoder.dispose();
  });

  it('caches decoded DEM tiles across terrain requests (counted fetches)', async () => {
    let fetchCount = 0;
    const countingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount++;
      return fetch(input, init);
    }) as typeof fetch;
    const fetcher = new RangeFetcher(countingFetch);
    const provider = new CogTerrainProvider({
      url: `${baseUrl}/test_terrain.cog.tif`,
      cesium: makeFakeCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher,
      width: 17,
      height: 17,
    });
    await provider.readyPromise;

    fetchCount = 0;
    await provider.requestTileGeometry(0, 0, 0);
    const firstRequests = fetchCount;
    expect(firstRequests).toBeGreaterThan(0);

    // Same tile again: fully served from the height cache.
    fetchCount = 0;
    const cached = (await provider.requestTileGeometry(0, 0, 0)) as unknown as {
      options: { buffer: Float32Array };
    };
    expect(fetchCount).toBe(0);
    expect(cached.options.buffer).toBeInstanceOf(Float32Array);

    // With the cache disabled, the same request fetches again.
    const uncached = new CogTerrainProvider({
      url: `${baseUrl}/test_terrain.cog.tif`,
      cesium: makeFakeCesium() as unknown as typeof import('cesium'),
      rangeFetcher: fetcher,
      width: 17,
      height: 17,
      tileCacheMaxEntries: 0,
    });
    await uncached.readyPromise;
    fetchCount = 0;
    await uncached.requestTileGeometry(0, 0, 0);
    expect(fetchCount).toBe(firstRequests);
  });

  it('prefetchNeighbors warms same-level terrain neighbours (opt-in)', async () => {
    const provider = new CogTerrainProvider({
      url: `${baseUrl}/test_terrain.cog.tif`,
      cesium: makeFakeCesium() as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      width: 17,
      height: 17,
      prefetchNeighbors: true,
    });
    // Count internal geometry loads per tile coordinate.
    const loads: Array<[number, number, number]> = [];
    const internal = provider as unknown as {
      loadTileGeometry: (
        x: number,
        y: number,
        level: number,
      ) => Promise<{ options: { buffer: Float32Array } } | undefined>;
    };
    const original = internal.loadTileGeometry.bind(provider);
    internal.loadTileGeometry = async (x: number, y: number, level: number) => {
      loads.push([x, y, level]);
      return original(x, y, level);
    };
    await provider.readyPromise;

    await provider.requestTileGeometry(0, 0, 0);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    // Level 0 geographic grid is 2x1: only the east neighbour exists.
    expect(loads).toContainEqual([1, 0, 0]);
    expect(loads).toHaveLength(2);
    provider.dispose();
  });

  it('serves heightmap terrain decoded through the worker', async () => {
    const fakeCesium = makeFakeCesium();
    const decoder = new CogWorkerDecoder(new FakeWorker(new RangeFetcher()));
    const provider = new CogTerrainProvider({
      url: `${baseUrl}/test_terrain.cog.tif`,
      cesium: fakeCesium as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      width: 17,
      height: 17,
      cogWorkerDecoder: decoder,
    });
    await provider.readyPromise;

    const data = (await provider.requestTileGeometry(0, 0, 0)) as unknown as {
      options: { buffer: Float32Array; minimumHeight: number; maximumHeight: number };
    };
    expect(data).toBeInstanceOf(fakeCesium.HeightmapTerrainData);
    expect(data.options.buffer).toBeInstanceOf(Float32Array);
    expect(data.options.buffer.length).toBe(17 * 17);
    expect(data.options.minimumHeight).toBeLessThan(data.options.maximumHeight);
    decoder.dispose();
  });
});
