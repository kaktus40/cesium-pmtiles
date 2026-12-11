# Roadmap & Improvements — `cesium-pmtiles`

List of improvement suggestions for the project, ranked by effort / impact.
Boxes are checked (`- [x]`) as each suggestion is implemented and committed.

## 1. Quick wins (low effort, measurable impact)

| # | Suggestion | Status | Details |
|---|------------|--------|---------|
| 1.1 | **HTTP `Priority` hints on Range fetches** | - [x] | Add `{ priority: 'high' }` in `fetch()` for tiles in the current viewport, `'low'` for prefetch. Passed via `RangeFetchOptions`. |
| 1.2 | **Pan direction prediction** | - [x] | Measure the `(x,y)` delta between two consecutive `requestImage` calls; favour prefetch in the direction of movement. Simple heuristic in `tile-prefetch.ts`. |
| 1.3 | **Bundle splitting / tree-shaking** | - [x] | Split tsup entry points (`pmtiles.js`, `cog.js`, `sw.js`) so PMTiles-only users do not ship the COG decoder. |
| 1.4 | **ESLint + Prettier** | - [x] | Add `.eslintrc`, `.prettierrc`, `npm run lint` script, wire into `npm test` or pre-commit. |

## 2. Architecture / performance (medium effort)

| # | Suggestion | Status | Details |
|---|------------|--------|---------|
| 2.1 | **Compose in an `OffscreenCanvas` inside the worker** | - [x] | Worker draws composed pixels into an `OffscreenCanvas`, transfers `transferToImageBitmap()` result alongside the RGBA bytes (`composeBitmap`); provider returns the bitmap directly and still caches the bytes. Bytes-only fallback for older workers. |
| 2.2 | **Persistent IndexedDB cache** | - [x] | `idbCache` option on both COG providers (`true`, options, or a shared `CogIdbCache`): metadata + decoded sample/height tiles persist in IndexedDB across reloads with TTL expiry and ETag invalidation (header `ETag` captured on `TiffMetadata.etag`), LRU-bounded, graceful memory fallback. |
| 2.3 | **Adaptive quality (bandwidth-aware)** | - [x] | Opt-in `adaptiveQuality` on both COG providers: first Range requests (metadata) and tile loads are timed; slow loads lower the effective `maximumLevel` (imagery serves capped ancestors, terrain falls back to parent levels), monotone by default with optional hysteresis upgrade. |
| 2.4 | **Non-square tile size support** | - [x] | Verified with 16×48 / 48×16 GDAL fixtures (incl. partial edge blocks): sample decode, Float32 DEM decode, full-image compose and heightmap terrain are pixel-exact; fixed tiled edge blocks not being trimmed (`cog-samples.ts`). |

## 3. Ecosystem / integration

| # | Suggestion | Status | Details |
|---|------------|--------|---------|
| 3.1 | **Improved 3D Tiles 1.1 / 3.2** | - [x] | `decodeQuantizedMesh` fully parses + validates the spec extensions: oct-encoded normals (id 1, incl. float decoding), water mask (id 2), JSON metadata (id 4); unknown ids kept raw, malformed payloads throw. `quantizedMeshAcceptHeader` helper for HTTP negotiation. |
| 3.2 | **Interactive playground** | - [x] | `playground.html` sandbox: COG URL inputs (imagery, terrain, Sentinel-2-style band triplet + stretch), worker/prefetch toggles, presets, validation; loads into the shared viewer and mirrors the dataset into the page URL for shareable links. |
| 3.3 | **Built-in A/B benchmarks** | - [x] | `examples/benchmarks/compare.mjs` (`npm run benchmark`): local Range fixture server, scenarios for cold vs in-memory vs persistent cache, sequential vs parallel decode, and request coalescing — with HTTP-request/byte counts, time-to-first-tile, checksum equality, and invariant assertions (non-zero exit on regression). |

## 4. Quality / CI

| # | Suggestion | Status | Details |
|---|------------|--------|---------|
| 4.1 | **GitHub Actions CI** | - [x] | Workflow `.github/workflows/ci.yml`: `typecheck`, `test`, `build`, `validate:browser` on `ubuntu-latest` with Chromium. |
| 4.2 | **Test coverage** | - [x] | `npm run test:coverage` (v8, `src/core/**`): measured 82.9 % lines/statements, 86.8 % functions, 73.5 % branches; thresholds in `vitest.config.ts` (80/80/80/70) enforced in CI. Provider aligned to vitest 2.x, `c8` removed. |
| 4.3 | **Fixture generation in CI** | - [x] | Generator exposes module-level `JOB_SPECS` + a GDAL-free `--check` mode; CI runs `--check` before tests and, if a fixture is missing, installs GDAL via apt, regenerates, and re-checks. |

## 5. To discard (do not waste time)

| # | Suggestion | Reason |
|---|------------|--------|
| 5.1 | WASM ZSTD decoder | +400–600 KB, loading complexity; the current explicit error (re-encode to DEFLATE) is acceptable. |
| 5.2 | On-the-fly quantized-mesh from a DEM | Already discarded: too much CPU, fragile invariants. `HeightmapTerrainData` is enough. |
| 5.3 | WebSocket / WebTransport for tiles | COGs are static over HTTP Range; no gain in changing the protocol. |

---

## Legend

- `- [ ]` not started
- `- [~]` in progress
- `- [x]` done and committed

---

*Last updated: December 11, 2026*
