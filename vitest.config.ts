/**
 * @module vitest.config
 *
 * Purpose:
 *   Vitest configuration, today holding only the coverage policy
 *   (IMPROVEMENTS 4.2): `npm run test:coverage` reports v8 coverage for
 *   `src/core/**` and fails below the thresholds in `test.coverage`.
 *   Plain `npm test` is unaffected (coverage stays opt-in via the
 *   `--coverage` flag in the script).
 *
 * Key design decisions / invariants:
 *   - Only `src/core` is measured — the DOM-free core is the part the
 *     Node test suite can exercise exhaustively; Cesium providers and
 *     the Service Worker are covered by `npm run validate:browser`.
 *   - Thresholds are floors slightly below the measured baseline
 *     (lines/statements ≈ 83 %, functions ≈ 87 %, branches ≈ 73 % at
 *     introduction), so the gate catches regressions without failing
 *     on incidental churn. Raise them as coverage improves; the
 *     roadmap target is ≥ 80 % lines/functions/statements (met),
 *     branches ≥ 80 % remains the known gap (browser-only codec paths
 *     in `cog-image-codecs.ts` can only partially run under Node).
 *   - `@vitest/coverage-v8` must match the vitest major (2.x here);
 *     a mismatched provider version fails to load at all.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/core/**/*.ts'],
      reporter: ['text', 'html'],
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 70,
      },
    },
  },
});
