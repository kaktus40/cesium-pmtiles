import { describe, expect, it } from 'vitest';
import {
  createTiles3dByteResolver,
  query3dTilesInBounds,
  sampleSensorClipmapGrid,
} from '../src/cesium/sensor-bridge';
import type { ElevationGridOptions } from '../src/cesium/elevation-grid';
import type { ShardedPMTilesSource } from '../src/core/sharded-source';

describe('cesium-sensors bridge helpers (Lot 11)', () => {
  it('sampleSensorClipmapGrid computes sensor-centered bounds and forwards geoidOffsetMeters', async () => {
    const provider: ElevationGridOptions['provider'] = {
      readyPromise: Promise.resolve(true),
      maximumLevel: 14,
      tilingScheme: {
        getNumberOfXTilesAtLevel: (level: number) => 2 ** (level + 1),
        getNumberOfYTilesAtLevel: (level: number) => 2 ** level,
      } as unknown as import('cesium').TilingScheme,
      requestTileGeometry: async () => ({
        _buffer: new Float32Array(4).fill(100),
        _width: 2,
        _height: 2,
      }),
    };

    const grid = await sampleSensorClipmapGrid({
      provider,
      lonDeg: 2.2945,
      latDeg: 48.8584,
      rangeMeters: 1000,
      resolution: 4,
      geoidOffsetMeters: 45,
    });

    expect(grid.width).toBe(4);
    expect(grid.height).toBe(4);
    expect(grid.west).toBeLessThan(2.2945);
    expect(grid.east).toBeGreaterThan(2.2945);
    expect(grid.south).toBeLessThan(48.8584);
    expect(grid.north).toBeGreaterThan(48.8584);
    expect(grid.minHeight).toBeCloseTo(145, 2);
  });

  it('query3dTilesInBounds traverses tileset.json + subtilesets and createTiles3dByteResolver reads bytes', async () => {
    const degToRad = Math.PI / 180;
    const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]);
    const fakeSource = {
      init: async () => {},
      getMetadataResource: async (name: string) => {
        if (name !== 'tileset.json') return undefined;
        return {
          root: {
            boundingVolume: { region: [2.0 * degToRad, 48.0 * degToRad, 3.0 * degToRad, 49.0 * degToRad, 0, 200] },
            children: [
              {
                boundingVolume: { region: [2.2 * degToRad, 48.8 * degToRad, 2.4 * degToRad, 48.9 * degToRad, 0, 200] },
                content: { uri: 'sub/paris.json' },
              },
              {
                boundingVolume: { region: [10.0 * degToRad, 40.0 * degToRad, 11.0 * degToRad, 41.0 * degToRad, 0, 200] },
                content: { uri: 'sub/rome.json' },
              },
            ],
          },
        };
      },
      getSubtileset: async (uri: string) => {
        if (uri !== 'sub/paris.json') return null;
        return {
          source: 'meta',
          data: new TextEncoder().encode(
            JSON.stringify({
              root: {
                boundingVolume: { region: [2.2 * degToRad, 48.8 * degToRad, 2.4 * degToRad, 48.9 * degToRad, 0, 200] },
                content: { uri: '../14/16592/12638.glb' },
              },
            }),
          ),
        };
      },
      getTile: async (z: number, x: number, y: number) =>
        z === 14 && x === 16592 && y === 12638 ? { data: glbBytes, isGzipped: false } : null,
    } as unknown as ShardedPMTilesSource;

    const uris = await query3dTilesInBounds(fakeSource, {
      west: 2.25,
      south: 48.82,
      east: 2.35,
      north: 48.88,
    });
    expect(uris).toEqual(['14/16592/12638.glb']);

    const registry = new Map([['buildings', { source: fakeSource }]]);
    const resolveTileBytes = createTiles3dByteResolver(registry, 'buildings');
    const resolved = await resolveTileBytes('14/16592/12638.glb');
    expect(resolved).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(resolved!)).toEqual(glbBytes);
  });
});
