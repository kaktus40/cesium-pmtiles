import { describe, expect, it, vi } from 'vitest';
import { loadLayersManifest } from '../src/cesium/layers-manifest';
import type { RangeFetcher } from '../src/core/range-fetcher';

describe('loadLayersManifest (Lot 12)', () => {
  it('mounts terrain with geoidOffsetMeters, imagery layers, and 3D Tiles from layers.json', async () => {
    const addedImagery: unknown[] = [];
    const addedPrimitives: unknown[] = [];
    const tilesetUrls: string[] = [];

    const fakeCesium = {
      GeographicTilingScheme: class {},
      WebMercatorTilingScheme: class {},
      Event: class {},
      Credit: class {},
      TileAvailability: class {
        addAvailableTileRange() {}
      },
      TerrainProvider: {
        getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000,
      },
      Resource: { prototype: { _makeRequest: vi.fn() } },
      Cesium3DTileset: {
        fromUrl: async (url: string) => {
          tilesetUrls.push(url);
          return { url };
        },
      },
    } as unknown as typeof import('cesium');

    const fakeViewer = {
      terrainProvider: undefined,
      imageryLayers: {
        addImageryProvider: (provider: unknown) => {
          const layer = { provider, alpha: 1 };
          addedImagery.push(layer);
          return layer;
        },
      },
      scene: {
        primitives: {
          add: (p: unknown) => addedPrimitives.push(p),
        },
      },
    } as unknown as import('cesium').Viewer;

    // Minimal PMTiles v3 127-byte header
    const header = new Uint8Array(127);
    header.set([0x50, 0x4d, 0x54, 0x69, 0x6c, 0x65, 0x73], 0); // "PMTiles"
    header[7] = 3; // version 3
    const dv = new DataView(header.buffer);
    dv.setBigUint64(8, 127n, true); // rootOffset
    dv.setBigUint64(16, 0n, true); // rootLength
    dv.setBigUint64(24, 127n, true); // metaOffset
    dv.setBigUint64(32, 2n, true); // metaLength ("{}")
    const pmtilesBuf = new Uint8Array(129);
    pmtilesBuf.set(header, 0);
    pmtilesBuf.set([0x7b, 0x7d], 127); // "{}"

    const fakeFetcher = {
      fetchRange: async (_url: string, start: number, len: number) =>
        pmtilesBuf.slice(start, start + len),
    } as unknown as RangeFetcher;

    const loaded = await loadLayersManifest(
      {
        terrain: {
          url: 'https://cdn.example/terrain.pmtiles',
          encoding: 'terrain-rgb',
          geoidOffsetMeters: 45,
        },
        imagery: [
          {
            id: 'ortho',
            url: 'https://cdn.example/ortho.pmtiles',
            alpha: 0.8,
          },
        ],
        tiles3d: [
          {
            id: 'buildings',
            url: 'https://cdn.example/buildings.pmtiles',
          },
        ],
      },
      {
        cesium: fakeCesium,
        viewer: fakeViewer,
        rangeFetcher: fakeFetcher,
      },
    );

    expect(loaded.terrainProvider).toBeDefined();
    expect(fakeViewer.terrainProvider).toBe(loaded.terrainProvider);
    expect(addedImagery).toHaveLength(1);
    expect((addedImagery[0] as { alpha: number }).alpha).toBe(0.8);
    expect(tilesetUrls).toEqual(['pmtiles://buildings/tileset.json']);
    expect(addedPrimitives).toHaveLength(1);
    loaded.destroy();
  });
});
