/**
 * Non-regression tests for the granular bundle entries
 * (`src/entries/pmtiles.ts` -> `cesium-pmtiles/pmtiles`,
 * `src/entries/cog.ts` -> `cesium-pmtiles/cog`, IMPROVEMENTS 1.3):
 *
 * - The PMTiles entry exposes the PMTiles providers/hook/router and
 *   NONE of the COG providers.
 * - The COG entry exposes the COG providers and NONE of the PMTiles
 *   providers.
 *
 * The built-bundle side (no COG code in the `dist/pmtiles.js` import
 * graph) is verified by `examples/bundle-split-smoke.mjs` after
 * `npm run build`; these source-level tests guard the entry surfaces
 * in the regular test suite.
 */
import { describe, expect, it } from 'vitest';
import * as pmtiles from '../src/entries/pmtiles';
import * as cog from '../src/entries/cog';

describe('granular bundle entries (1.3)', () => {
  it('pmtiles entry exposes the PMTiles surface', () => {
    expect(typeof pmtiles.PMTilesImageryProvider).toBe('function');
    expect(typeof pmtiles.PMTilesTerrainProvider).toBe('function');
    expect(typeof pmtiles.installPMTilesResourceHook).toBe('function');
    expect(typeof pmtiles.decodeQuantizedMesh).toBe('function');
    expect(typeof pmtiles.createBuildingStyleShader).toBe('function');
    expect(typeof pmtiles.createOfflineViewer).toBe('function');
    expect(typeof pmtiles.PMTilesSwRouter).toBe('function');
    // Shared helpers used by both entries.
    expect(typeof pmtiles.PanDirectionTracker).toBe('function');
    expect(typeof pmtiles.directionalNeighborCoords).toBe('function');
  });

  it('pmtiles entry exposes no COG providers', () => {
    expect('CogImageryProvider' in pmtiles).toBe(false);
    expect('CogTerrainProvider' in pmtiles).toBe(false);
  });

  it('cog entry exposes the COG surface', () => {
    expect(typeof cog.CogImageryProvider).toBe('function');
    expect(typeof cog.CogTerrainProvider).toBe('function');
    expect(typeof cog.createOfflineViewer).toBe('function');
    expect(typeof cog.PanDirectionTracker).toBe('function');
  });

  it('cog entry exposes no PMTiles providers', () => {
    expect('PMTilesImageryProvider' in cog).toBe(false);
    expect('PMTilesTerrainProvider' in cog).toBe(false);
    expect('installPMTilesResourceHook' in cog).toBe(false);
  });
});
