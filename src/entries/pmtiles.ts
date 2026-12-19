/**
 * @module entries/pmtiles
 *
 * Purpose:
 *   PMTiles-only Cesium entry point (`cesium-pmtiles/pmtiles` ->
 *   `dist/pmtiles.js`). Exports the direct PMTiles providers, the
 *   `Cesium.RequestScheduler` resource hook (Mode B), the quantized-mesh
 *   decoder, the building style shader helper, the offline viewer
 *   helper, and the Service Worker router — with **no COG decoder
 *   code** in its import graph.
 *
 * Data flow / design decisions:
 *   - The PMTiles-side provider modules import core symbols from their
 *     defining modules (`core/range-fetcher`, `core/sharded-source`, …)
 *     rather than the `../core` barrel, so bundlers never traverse the
 *     `cog-*` modules when only this entry is imported. Together with
 *     tsup code splitting, PMTiles-only users ship only the chunks this
 *     entry actually reaches.
 *   - `PMTilesSwRouter` is re-exported here (as in the root entry) for
 *     apps that register the Service Worker router (Mode A) alongside
 *     direct providers; the standalone SW script itself remains the
 *     IIFFE `dist/pmtiles-sw.js` (`cesium-pmtiles/sw`).
 *   - Core-layer symbols (`RangeFetcher`, `ShardedPMTilesSource`, …)
 *     are intentionally NOT re-exported here: import them from
 *     `cesium-pmtiles/core` so this entry's graph stays minimal.
 *
 * The root (`cesium-pmtiles`) and `cesium-pmtiles/cesium` entries remain
 * available and re-export everything, COG included.
 */
export * from '../cesium/imagery-provider';
export * from '../cesium/vector-imagery-provider';
export * from '../cesium/terrain-provider';
export * from '../cesium/resource-hook';
export * from '../cesium/quantized-mesh';
export * from '../cesium/building-style';
export * from '../cesium/offline-viewer';
export * from '../cesium/elevation-grid';
export * from '../cesium/tile-prefetch';
export {
  classifySwRequestPriority,
  PMTilesSwRouter,
  type PMTilesSwOptions,
  type SwDatasetConfig,
  type SwRequestPriority,
} from '../sw/pmtiles-sw-router';
