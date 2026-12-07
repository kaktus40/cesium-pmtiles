import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      'core/index': 'src/core/index.ts',
      'cesium/index': 'src/cesium/index.ts',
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
