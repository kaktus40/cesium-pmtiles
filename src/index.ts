/**
 * Root entry point of `cesium-pmtiles`.
 *
 * This barrel intentionally contains no runtime logic: it re-exports the
 * framework-agnostic `@cesium-pmtiles/core` layer, the CesiumJS integration
 * (`cesium` subpath), and the Service Worker router so consumers can import
 * everything from the package root while still being able to tree-shake via
 * the documented subpath exports.
 */
export * from './core';
export * from './cesium';
export {
  classifySwRequestPriority,
  PMTilesSwRouter,
  type PMTilesSwOptions,
  type SwDatasetConfig,
  type SwRequestPriority,
} from './sw/pmtiles-sw-router';
