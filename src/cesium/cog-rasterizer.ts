/**
 * @module cesium/cog-rasterizer
 *
 * Purpose:
 *   Backward-compatible re-export of the COG rasterizer, which moved to
 *   the framework-agnostic core (`src/core/cog-rasterize.ts`) so the
 *   Phase 3 COG Web Worker can compose RGBA tiles off the main thread
 *   without depending on the Cesium layer. Phase 2 code importing
 *   `CogTileSampleCache` / `prepareRasterSource` / `loadSourceTiles` /
 *   `composeRasterTile` from this module keeps working unchanged; new
 *   code should import them from `cesium-pmtiles/core`.
 */
export * from '../core/cog-rasterize';
