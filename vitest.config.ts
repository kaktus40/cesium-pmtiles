/**
 * @module vitest.config
 *
 * Purpose:
 *   Vitest configuration, today holding only the coverage policy:
 *   `npm run test:coverage` reports v8 coverage for `src/core/**`,
 *   `src/cesium/**` and `src/sw/pmtiles-sw-router.ts`, and fails
 *   below the per-glob thresholds in `test.coverage`. Plain
 *   `npm test` is unaffected (coverage stays opt-in via the
 *   `--coverage` flag in the script).
 *
 * Key design decisions / invariants:
 *   - Three globs, three floors (IMPROVEMENTS 4.2 for core, follow-up
 *     item 5 for cesium, prop. 6 for the SW router): the DOM-free core
 *     and the Cesium providers are exercised by the Node suite through
 *     fake-Cesium doubles, so both belong in the gate; the Service
 *     Worker *router* (`src/sw/pmtiles-sw-router.ts`, extracted from
 *     the SW entry so it carries no SW globals) is likewise driven
 *     directly in Node (`PMTilesSwRouter` + fake `fetchImpl`) and
 *     joins the gate, while the thin `ServiceWorkerGlobalScope`
 *     bootstrap (`src/sw/pmtiles-sw.ts`: listeners + CacheStorage
 *     config persistence) stays out of the glob and relies on
 *     `npm run validate:browser` in real Chromium. Each glob's
 *     thresholds are ratchets set slightly below its measured baseline
 *     at introduction (core ≈ 84 % lines; cesium ≈ 91 % lines after
 *     the building-style/offline-viewer/resource-hook tests of item 5;
 *     sw-router ≈ 97 % lines at extraction), so the gate catches
 *     regressions without failing on incidental churn. Raise them as
 *     coverage improves; branches remain the loosest floor
 *     (browser-only codec paths in `cog-image-codecs.ts`, provider
 *     edge cases behind real Cesium objects).
 *   - `@vitest/coverage-v8` must match the vitest major (5.x here);
 *     a mismatched provider version fails to load at all. The vitest
 *     2→5 upgrade changed branch instrumentation (core measured
 *     68.2 % branches under v5 vs ~75 % under v2 for identical code),
 *     so the core branches floor was re-based 70 → 65 at the upgrade;
 *     every other floor still passes with margin.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/core/**/*.ts', 'src/cesium/**/*.ts', 'src/sw/pmtiles-sw-router.ts'],
      reporter: ['text', 'html'],
      thresholds: {
        'src/core/**/*.ts': {
          lines: 80,
          statements: 80,
          functions: 80,
          branches: 65,
        },
        'src/cesium/**/*.ts': {
          lines: 85,
          statements: 85,
          functions: 90,
          branches: 75,
        },
        'src/sw/pmtiles-sw-router.ts': {
          lines: 94,
          statements: 94,
          functions: 95,
          branches: 76,
        },
      },
    },
  },
});
