/**
 * Adaptive-quality tests (IMPROVEMENTS 2.3): the controller's step
 * policy (slow/severe downgrades, floor, optional upgrade hysteresis,
 * injected clock via `measure`) and both COG providers wired to it —
 * imagery serves deeper-than-cap requests from the capped ancestor,
 * terrain reports above-cap levels unavailable. Provider tests use a
 * RangeFetcher wrapper that advances a fake clock per fetch, so "slow
 * link" is deterministic without real waiting.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdaptiveQualityController,
  resolveAdaptiveQualityController,
} from '../src/core/adaptive-quality';
import { readCogMetadata } from '../src/core/cog-decoder';
import { getCogLonLatBounds } from '../src/core/cog-geo';
import { RangeFetcher } from '../src/core/range-fetcher';
import { CogImageryProvider } from '../src/cesium/cog-imagery-provider';
import { CogTerrainProvider } from '../src/cesium/cog-terrain-provider';
import { CogRangeServer, startCogRangeServer } from './helpers/range-server';

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  ImageData?: unknown;
  createImageBitmap?: unknown;
};

describe('AdaptiveQualityController policy', () => {
  it('starts at the initial maximum and only drops on slow loads', () => {
    const c = new AdaptiveQualityController({
      initialMaximumLevel: 12,
      targetTileMs: 1000,
      severeTileMs: 2000,
    });
    expect(c.maximumLevel).toBe(12);
    expect(c.observe(999)).toBe(12); // below target: no change
    expect(c.observe(1000)).toBe(12); // at target: not slow (strict >)
    expect(c.observe(1001)).toBe(11); // slow: -1
    expect(c.observe(2000)).toBe(10); // slow (not > severe): -1
    expect(c.observe(2001)).toBe(8); // severe: -2
    expect(c.observations).toBe(5);
    expect(c.lastDurationMs).toBe(2001);
    expect(c.capLevel(15)).toBe(8);
    expect(c.capLevel(3)).toBe(3);
    expect(c.isCapped(9)).toBe(true);
    expect(c.isCapped(8)).toBe(false);
  });

  it('never descends below minimumLevel and ignores invalid durations', () => {
    const c = new AdaptiveQualityController({
      initialMaximumLevel: 3,
      minimumLevel: 1,
      targetTileMs: 10,
      severeTileMs: 20,
    });
    expect(c.observe(Number.NaN)).toBe(3);
    expect(c.observe(-5)).toBe(3);
    expect(c.observations).toBe(0);
    expect(c.observe(100)).toBe(1); // severe -2 would hit 1, floor holds
    expect(c.observe(100)).toBe(1);
  });

  it('is monotone by default and upgrades with hysteresis when allowed', () => {
    const monotone = new AdaptiveQualityController({ targetTileMs: 1000 });
    monotone.observe(5000);
    expect(monotone.maximumLevel).toBe(16);
    for (let i = 0; i < 6; i++) monotone.observe(10);
    expect(monotone.maximumLevel).toBe(16); // fast loads never raise it

    const upgrading = new AdaptiveQualityController({
      initialMaximumLevel: 12,
      targetTileMs: 1000,
      allowUpgrade: true,
    });
    upgrading.observe(5000); // severe -> 10
    expect(upgrading.maximumLevel).toBe(10);
    upgrading.observe(10);
    upgrading.observe(10);
    expect(upgrading.maximumLevel).toBe(10); // two fast: not enough yet
    upgrading.observe(10);
    expect(upgrading.maximumLevel).toBe(11); // third consecutive fast: +1
    upgrading.observe(500); // not fast enough (< target/3 = 333): streak resets
    upgrading.observe(10);
    upgrading.observe(10);
    expect(upgrading.maximumLevel).toBe(11);
  });

  it('measure() times with the injected clock and observes failures too', async () => {
    let now = 0;
    const c = new AdaptiveQualityController({
      initialMaximumLevel: 12,
      targetTileMs: 1000,
      now: () => now,
    });
    const value = await c.measure(async () => {
      now += 1500; // slow but not severe
      return 42;
    });
    expect(value).toBe(42);
    expect(c.maximumLevel).toBe(11);
    await expect(
      c.measure(async () => {
        now += 3000; // severe, and the load fails
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(c.maximumLevel).toBe(9);
    expect(c.observations).toBe(2);
  });

  it('setInitialMaximumLevel clamps the ceiling and reset() restores it', () => {
    const c = new AdaptiveQualityController({
      initialMaximumLevel: 18,
      targetTileMs: 100,
      severeTileMs: 200,
      allowUpgrade: true,
    });
    c.observe(500); // -> 16
    c.setInitialMaximumLevel(8); // terrain-style derived limit
    expect(c.initialMaximumLevel).toBe(8);
    expect(c.maximumLevel).toBe(8);
    c.observe(500);
    c.observe(500);
    expect(c.maximumLevel).toBe(4);
    c.reset();
    expect(c.maximumLevel).toBe(8);
    expect(c.observations).toBe(0);
    expect(c.lastDurationMs).toBeUndefined();
  });

  it('resolveAdaptiveQualityController normalises the provider option', () => {
    expect(resolveAdaptiveQualityController(undefined)).toBeUndefined();
    expect(resolveAdaptiveQualityController(false)).toBeUndefined();
    expect(resolveAdaptiveQualityController({ enabled: false })).toBeUndefined();
    const fromTrue = resolveAdaptiveQualityController(true, { initialMaximumLevel: 7 });
    expect(fromTrue).toBeInstanceOf(AdaptiveQualityController);
    expect(fromTrue!.initialMaximumLevel).toBe(7);
    const merged = resolveAdaptiveQualityController(
      { targetTileMs: 5 },
      { initialMaximumLevel: 9, minimumLevel: 2 },
    );
    expect(merged!.initialMaximumLevel).toBe(9);
    expect(merged!.minLevel).toBe(2);
    expect(merged!.targetMs).toBe(5);
    const instance = new AdaptiveQualityController();
    expect(resolveAdaptiveQualityController(instance)).toBe(instance);
  });
});

const rad = (deg: number) => (deg * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Slippy-map tile coordinates (WebMercator) for a lon/lat. */
function lonLatToTile(lon: number, lat: number, level: number): { x: number; y: number } {
  const n = 2 ** level;
  const latRad = rad(Math.max(-85.0511, Math.min(85.0511, lat)));
  return {
    x: Math.floor(((lon + 180) / 360) * n),
    y: Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n),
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
        west: rad(west), south: rad(south), east: rad(east), north: rad(north),
      }),
    },
    Event: class { addEventListener(): void {} },
    Credit: class { constructor(public readonly text: string) {} },
  };
}

/** Minimal fake Cesium sufficient for CogTerrainProvider. */
function makeFakeTerrainCesium() {
  class FakeGeographicTilingScheme {
    readonly ellipsoid = {};
    positionToTileXY(): { x: number; y: number } { return { x: 0, y: 0 }; }
    tileXYToRectangle(): { west: number; south: number; east: number; north: number } {
      return { west: rad(0), south: rad(0), east: rad(64), north: rad(64) };
    }
    getNumberOfXTilesAtLevel(): number { return 2; }
  }
  class FakeHeightmapTerrainData {
    constructor(public readonly options: Record<string, unknown>) {}
  }
  return {
    GeographicTilingScheme: FakeGeographicTilingScheme,
    Cartographic: class {
      constructor(public readonly longitude: number, public readonly latitude: number, public readonly height = 0) {}
    },
    HeightmapTerrainData: FakeHeightmapTerrainData,
    Event: class { addEventListener(): void {} },
    Credit: class { constructor(public readonly text: string) {} },
    TileAvailability: class {
      addAvailableTileRange(): void {}
      isTileAvailable(): boolean { return true; }
    },
    TerrainProvider: { getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000 },
  };
}

/**
 * A RangeFetcher stand-in whose every fetch advances `clock.now` by
 * `advanceMs` (a deterministic slow link) while delegating to a real
 * fetcher against the fixture server.
 */
function slowLinkFetcher(real: RangeFetcher, clock: { now: number }, advanceMs: number): RangeFetcher {
  return {
    fetchRange: (...args: unknown[]) => {
      clock.now += advanceMs;
      return (real.fetchRange as (...a: unknown[]) => unknown)(...args);
    },
  } as unknown as RangeFetcher;
}

describe('adaptive quality in the COG providers (simulated slow link)', () => {
  let server: CogRangeServer;

  beforeAll(async () => {
    server = await startCogRangeServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it('CogImageryProvider caps maximumLevel from metadata timing and serves ancestors', async () => {
    const url = `${server.baseUrl}/test_imagery.cog.tif`;
    const meta = await readCogMetadata(url, new RangeFetcher());
    const bounds = getCogLonLatBounds(meta)!;
    const LEVEL = 12;
    const centre = lonLatToTile((bounds.west + bounds.east) / 2, (bounds.south + bounds.north) / 2, LEVEL);

    // Browser pixel stubs (Node has no ImageData/createImageBitmap).
    const savedImageData = stubbedGlobals.ImageData;
    const savedCreateImageBitmap = stubbedGlobals.createImageBitmap;
    stubbedGlobals.ImageData = class {
      constructor(public readonly data: Uint8ClampedArray, public readonly width: number, public readonly height: number) {}
    };
    stubbedGlobals.createImageBitmap = async (img: { width: number; height: number }) => ({
      width: img.width, height: img.height, close: () => undefined,
    });
    try {
      const clock = { now: 0 };
      const provider = new CogImageryProvider({
        url,
        cesium: makeFakeImageryCesium() as unknown as typeof import('cesium'),
        rangeFetcher: slowLinkFetcher(new RangeFetcher(), clock, 250),
        maximumLevel: LEVEL,
        tileWidth: 16,
        tileHeight: 16,
        adaptiveQuality: { targetTileMs: 100, severeTileMs: 200, now: () => clock.now },
      });
      await provider.readyPromise;
      // Metadata over the slow link already lowered the cap.
      expect(provider.adaptiveQuality!.observations).toBeGreaterThanOrEqual(1);
      expect(provider.maximumLevel).toBeLessThan(LEVEL);
      const cap = provider.maximumLevel;

      const bitmap = await provider.requestImage(centre.x, centre.y, LEVEL);
      expect(bitmap).toBeDefined();
      // The bytes were composed for the capped ancestor tile.
      const shift = LEVEL - cap;
      const ancestorKey = `${cap}/${Math.floor(centre.x / 2 ** shift)}/${Math.floor(centre.y / 2 ** shift)}`;
      const rgbaCache = (provider as unknown as { _rgbaCache: Map<string, unknown> })._rgbaCache;
      expect(rgbaCache.get(ancestorKey)).toBeDefined();
      expect(rgbaCache.get(`${LEVEL}/${centre.x}/${centre.y}`)).toBeUndefined();
    } finally {
      stubbedGlobals.ImageData = savedImageData;
      stubbedGlobals.createImageBitmap = savedCreateImageBitmap;
    }
  });

  it('CogTerrainProvider caps below the derived maximum and refuses deeper levels', async () => {
    const url = `${server.baseUrl}/test_terrain_int16.tif`;
    const clock = { now: 0 };
    const provider = new CogTerrainProvider({
      url,
      cesium: makeFakeTerrainCesium() as unknown as typeof import('cesium'),
      rangeFetcher: slowLinkFetcher(new RangeFetcher(), clock, 250),
      width: 65,
      height: 65,
      adaptiveQuality: { targetTileMs: 100, severeTileMs: 200, now: () => clock.now },
    });
    await provider.readyPromise;
    // Pixel-derived ceiling for this fixture (1-degree pixels) is 8.
    expect(provider.adaptiveQuality!.initialMaximumLevel).toBe(8);

    const data = await provider.requestTileGeometry(0, 0, 0);
    expect(data).toBeDefined();
    // The slow first tile load dropped the cap below the derived max.
    expect(provider.adaptiveQuality!.maximumLevel).toBeLessThan(8);
    expect(provider.getTileDataAvailable(0, 0, 8)).toBe(false);
    expect(await provider.requestTileGeometry(0, 0, 8)).toBeUndefined();
  });

  it('providers without the option are unaffected (no controller, full range)', async () => {
    const url = `${server.baseUrl}/test_terrain_int16.tif`;
    const provider = new CogTerrainProvider({
      url,
      cesium: makeFakeTerrainCesium() as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
      width: 65,
      height: 65,
    });
    await provider.readyPromise;
    expect(provider.adaptiveQuality).toBeUndefined();
    expect(provider.getTileDataAvailable(0, 0, 8)).toBe(true);
    expect(await provider.requestTileGeometry(0, 0, 8)).toBeDefined();
  });
});
