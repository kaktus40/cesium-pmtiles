import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      'core/index': 'src/core/index.ts',
      'cesium/index': 'src/cesium/index.ts',
      // Granular Cesium entries (IMPROVEMENTS 1.3): PMTiles-only users
      // import `cesium-pmtiles/pmtiles` and never ship the COG decoder;
      // COG-only users import `cesium-pmtiles/cog`. ESM code splitting
      // keeps shared helpers (tile-prefetch, offline-viewer) in common
      // chunks instead of duplicating them.
      pmtiles: 'src/entries/pmtiles.ts',
      cog: 'src/entries/cog.ts',
    },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    clean: true,
    target: 'es2022',
    external: ['cesium'],
  },
  {
    entry: {
      'pmtiles-sw': 'src/sw/pmtiles-sw.ts',
      // Phase 3: standalone COG decode worker (`dist/cog-worker.js`), loaded
      // with `new Worker(...)` by CogWorkerDecoder consumers. Classic-worker
      // IIFE like the Service Worker bundle above.
      'cog-worker': 'src/worker/cog-worker.ts',
    },
    format: ['iife'],
    outExtension() {
      return { js: '.js' };
    },
    dts: false,
    sourcemap: true,
    clean: false,
    target: 'es2022',
    noExternal: [/.*/],
  },
]);
