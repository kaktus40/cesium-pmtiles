/**
 * @module entries/cog
 *
 * Purpose:
 *   COG-only Cesium entry point (`cesium-pmtiles/cog` -> `dist/cog.js`).
 *   Exports the Phase 2/3 COG providers (`CogImageryProvider`,
 *   `CogTerrainProvider`), the rasterizer helpers, the shared
 *   offline-viewer helper, and the tile-prefetch helpers — with no
 *   PMTiles archive/provider code in its import graph.
 *
 * Data flow / design decisions:
 *   - COG providers decode through the core COG stack, so this entry
 *     pulls the `cog-*` core modules (and, when a worker is configured,
 *     the `dist/cog-worker.js` IIFE loaded separately by URL).
 *   - `tile-prefetch` and `offline-viewer` are shared with the PMTiles
 *     entry; tsup code splitting places them in a common chunk instead
 *     of duplicating them across bundles.
 *   - Core-layer symbols (`RangeFetcher`, `readCogMetadata`, …) are
 *     intentionally NOT re-exported here: import them from
 *     `cesium-pmtiles/core` so this entry's graph stays minimal.
 *
 * The root (`cesium-pmtiles`) and `cesium-pmtiles/cesium` entries remain
 * available and re-export everything, PMTiles included.
 */
export * from '../cesium/cog-imagery-provider';
export * from '../cesium/multi-cog-imagery-provider';
export * from '../cesium/cog-terrain-provider';
export * from '../cesium/cog-rasterizer';
export * from '../cesium/offline-viewer';
export * from '../cesium/elevation-grid';
export * from '../cesium/tile-prefetch';
