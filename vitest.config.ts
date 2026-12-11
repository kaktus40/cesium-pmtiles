/**
 * @module vitest.config
 *
 * Purpose:
 *   Vitest configuration, today holding only the coverage policy:
 *   `npm run test:coverage` reports v8 coverage for `src/core/**` and
 *   `src/cesium/**` and fails below the per-glob thresholds in
 *   `test.coverage`. Plain `npm test` is unaffected (coverage stays
 *   opt-in via the `--coverage` flag in the script).
 *
 * Key design decisions / invariants:
 *   - Two globs, two floors (IMPROVEMENTS 4.2 for core, follow-up
 *     item 5 for cesium): the DOM-free core and the Cesium providers
 *     are both exercised by the Node suite through fake-Cesium
 *     doubles, so both belong in the gate; the Service Worker entry
 *     (`src/sw/**`) still relies on `npm run validate:browser` plus
 *     its dedicated Node harness tests and stays out of the coverage
 *     glob. Each glob's thresholds are ratchets set slightly below
 *     its measured baseline at introduction (core ≈ 84 % lines;
 *     cesium ≈ 91 % lines after the building-style/offline-viewer/
 *     resource-hook tests of item 5), so the gate catches regressions
 *     without failing on incidental churn. Raise them as coverage
 *     improves; branches remain the loosest floor (browser-only codec
 *     paths in `cog-image-codecs.ts`, provider edge cases behind real
 *     Cesium objects).
 *   - `@vitest/coverage-v8` must match the vitest major (2.x here);
 *     a mismatched provider version fails to load at all.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/core/**/*.ts', 'src/cesium/**/*.ts'],
      reporter: ['text', 'html'],
      thresholds: {
        'src/core/**/*.ts': {
          lines: 80,
          statements: 80,
          functions: 80,
          branches: 70,
        },
        'src/cesium/**/*.ts': {
          lines: 85,
          statements: 85,
          functions: 90,
          branches: 75,
        },
      },
    },
  },
});
