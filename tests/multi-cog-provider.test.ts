import { describe, expect, it, vi } from 'vitest';
import { MultiCogImageryProvider } from '../src/cesium/multi-cog-imagery-provider';
import type { CogImageryProvider } from '../src/cesium/cog-imagery-provider';

function fakeCesium() {
  class FakeRectangle {
    constructor(
      public west: number,
      public south: number,
      public east: number,
      public north: number,
    ) {}
  }
  class FakeEvent {}
  class FakeWebMercatorTilingScheme {
    rectangle = new FakeRectangle(-Math.PI, -1.48, Math.PI, 1.48);
    tileXYToRectangle(x: number, _y: number, _level: number) {
      // Tile x=0 covers west [-1, 0], tile x=1 covers east [0, 1]
      return x === 0 ? new FakeRectangle(-1, -1, 0, 1) : new FakeRectangle(0, -1, 1, 1);
    }
  }
  return {
    Rectangle: FakeRectangle,
    Event: FakeEvent,
    Credit: class {
      constructor(public text: string) {}
    },
    WebMercatorTilingScheme: FakeWebMercatorTilingScheme,
  } as unknown as typeof import('cesium');
}

function fakeLayer(west: number, south: number, east: number, north: number, tag: string) {
  return {
    rectangle: { west, south, east, north },
    tileWidth: 256,
    tileHeight: 256,
    readyPromise: Promise.resolve(true),
    requestImage: vi.fn(async () => ({ tag }) as unknown as ImageBitmap),
    getStats: () => ({
      requests: 1,
      cacheHits: 0,
      cacheMisses: 1,
      workerJobs: 0,
      persistentHits: 0,
      adaptiveCappedRequests: 0,
      failures: 0,
      maximumLevel: 18,
    }),
    dispose: vi.fn(),
  } as unknown as CogImageryProvider;
}

describe('MultiCogImageryProvider', () => {
  it('routes spatial mosaic tiles to the intersecting layer and computes union rectangle', async () => {
    const cesium = fakeCesium();
    const westLayer = fakeLayer(-1, -1, 0, 1, 'west');
    const eastLayer = fakeLayer(0, -1, 1, 1, 'east');

    const provider = new MultiCogImageryProvider({
      layers: [westLayer, eastLayer],
      cesium,
      mode: 'mosaic',
    });
    await provider.readyPromise;

    expect(provider.rectangle.west).toBe(-1);
    expect(provider.rectangle.east).toBe(1);

    const rWest = (await provider.requestImage(0, 0, 1)) as unknown as { tag: string };
    const rEast = (await provider.requestImage(1, 0, 1)) as unknown as { tag: string };
    expect(rWest.tag).toBe('west');
    expect(rEast.tag).toBe('east');
    expect(provider.getStats().requests).toBe(2);

    provider.dispose();
    expect(westLayer.dispose).toHaveBeenCalledTimes(1);
    expect(eastLayer.dispose).toHaveBeenCalledTimes(1);
  });

  it('switches active layer in temporal mode', async () => {
    const cesium = fakeCesium();
    const date1 = fakeLayer(-1, -1, 1, 1, '2024-08-05');
    const date2 = fakeLayer(-1, -1, 1, 1, '2024-09-10');

    const provider = new MultiCogImageryProvider({
      layers: [date1, date2],
      cesium,
      mode: 'temporal',
      activeIndex: 0,
    });
    await provider.readyPromise;

    expect(((await provider.requestImage(0, 0, 1)) as unknown as { tag: string }).tag).toBe('2024-08-05');
    provider.setActiveIndex(1);
    expect(provider.activeIndex).toBe(1);
    expect(((await provider.requestImage(0, 0, 1)) as unknown as { tag: string }).tag).toBe('2024-09-10');
  });
});
