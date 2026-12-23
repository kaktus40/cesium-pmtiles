/**
 * Core barrel for the framework-agnostic layer.
 *
 * Exports PMTiles v3 parsing/range fetching/shard routing plus the Phase 2
 * COG stack (metadata, decompression, predictors, sampling, projection,
 * georeferencing, resampling, decoding). No CesiumJS dependency lives here,
 * so the same modules can run in workers, Node.js tests, or the Service
 * Worker router.
 */
export * from './types';
export * from './array-buffer';
export * from './promise-lru-cache';
export * from './varint';
export * from './hilbert';
export * from './gzip';
export * from './mvt-decoder';
export * from './fgb-decoder';
export * from './copc';
export * from './stac';
export * from './terrain-rgb';
export * from './range-fetcher';
export * from './archive';
export * from './subtileset-resolver';
export * from './sharded-source';
export * from './cog-types';
export * from './cog-ifd';
export * from './cog-decompress';
export * from './runtime-support';
export * from './host-diagnostic';
export * from './cog-image-codecs';
export * from './cog-predictor';
export * from './cog-samples';
export * from './cog-projection';
export * from './cog-geo';
export * from './cog-resample';
export * from './cog-rasterize';
export * from './cog-decoder';
export * from './cog-metadata-cache';
export * from './cog-idb-cache';
export * from './opfs-cache';
export * from './precache';
export * from './adaptive-quality';
export * from './provider-stats';
export * from './cog-worker';
export * from './native-coords-cache';
export * from './cog-worker-pool';
