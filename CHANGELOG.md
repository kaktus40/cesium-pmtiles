# Changelog

All notable changes to `cesium-pmtiles` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions are published to npm by pushing a `v*` tag (`.github/workflows/release.yml`,
Trusted Publishing with `--provenance`). Note that npm only ever carried
`0.1.0`, `0.2.1`, `0.2.2`, `0.3.1` and `0.4.0`: the `v0.2.0` tag and the
`0.3.0` version bump existed in git but were superseded before publication
(their changes are folded into `0.2.1` / `0.3.1` below).

## [Unreleased]

## [0.6.5] — 2026-12-30

### Added

- **Selective spatial cache management** on `ShardedPMTilesSource` (`pruneCacheOutsideBounds`,
  `clearCache`, `getCacheStats`) and `RangeFetcher` (`clearPersistentCache`,
  `getPersistentCacheStats`), plus `maxZoom` hard ceiling on `sampleElevationGrid` /
  `sampleSensorClipmapGrid`.

## [0.6.4] — 2026-12-25

### Added

- **Turnkey static `meta_sqlite` helper (`createStaticSqlJsHttpvfsAdapter`)**
  in `src/core/subtileset-resolver.ts` and static HTML demo
  [meta-sqlite.html](examples/cesium-demo/meta-sqlite.html) for loading
  `shards.json` + `meta_sqlite` datasets without a backend.
- **Wide-grid `sampleElevationGrid` / `sampleSensorClipmapGrid` optimization**:
  added `estimateElevationGridTiles()`, bounded `concurrency` (default `6`),
  and `onProgress(loadedTiles, totalTiles)` in `src/cesium/elevation-grid.ts`.

## [0.6.3] — 2026-12-23

### Added

- **COG DEM `slope`, `aspect`, and `contour` modes** on `DemRenderOptions`
  (`src/core/cog-rasterize.ts`, `src/core/cog-worker-job.ts`).
- **RGB-encoded elevation PMTiles (`Terrain-RGB` and `Terrarium`)** on
  `PMTilesTerrainProvider` (`encoding: 'terrain-rgb' | 'terrarium'`,
  decoding exclusively into `Cesium.HeightmapTerrainData` via
  `src/core/terrain-rgb.ts`).
- **`cesium-sensors` integration helpers** (`src/cesium/sensor-bridge.ts`):
  `sampleSensorClipmapGrid`, `createTiles3dByteResolver`, and
  `query3dTilesInBounds`.
- **`cesium-gpuTiler` `layers.json` manifest loader** (`loadLayersManifest`
  in `src/cesium/layers-manifest.ts`) with automatic `geoidOffsetMeters`
  propagation.
- **COPC (`.copc.laz`) HTTP `Range` octree prototype** (`readCopcHeader`
  and `queryCopcOctree` in `src/core/copc.ts`).

## [0.6.2] — 2026-12-19

### Added

- **Vertical datum / geoid offset (`geoidOffsetMeters`)** on
  `CogTerrainProvider` and `sampleElevationGrid` (constant or
  `(lonDeg, latDeg) => offsetMeters`).
- **CesiumJS FlatGeobuf viewport adapter** (`loadFgbViewport` and
  `createFgbViewportLoader` in `src/cesium/fgb-layer.ts`).
- **STAC Item resolver** (`parseStacItem` and `fromStacItem` in
  `src/core/stac.ts`) mapping STAC assets (`visual`, `red`, `green`,
  `blue`, `nir`) to `CogImageryProvider` options.
- **Two-band COG spectral indices (`bandMath`)**: normalized difference
  `(A - B) / (A + B)` (`ndvi`, `ndwi`, `ndbi`) in `cog-rasterize.ts`,
  `cog-worker-job.ts`, and `CogImageryProvider` (`bandAUrl` / `bandBUrl`).

## [0.6.1] — 2026-12-19

### Added

- **Offline bounds precaching** (`precacheBounds` in `src/core/precache.ts`):
  warms `OpfsRangeCache` over a geographic bounding box and zoom range
  (`'web-mercator'` or `'geographic'`, bounded `concurrency`, `AbortSignal`).
- **3D Tiles 1.1 implicit `.subtree` & LBVH bridge**: `.subtree` MIME routing
  (`application/octet-stream`) in `PMTilesSwRouter` and
  `installPMTilesResourceHook`, plus `fetchPMTilesResourceBytes()` for
  sharing cached `.glb`/`.b3dm` payloads with `cesiumjs-open-sensor` LBVH.
- **Metadata filtering on building style**: `showExpression` option on
  `createBuildingStyleShader()` (`src/cesium/building-style.ts`).
- **Multi-COG mosaic & temporal switching**: `MultiCogImageryProvider`
  (`src/cesium/multi-cog-imagery-provider.ts`) supporting spatial mosaics
  and temporal layer switching via `setActiveIndex()`.
- **Zero-dependency FlatGeobuf HTTP Range reader**: `readFgbHeader()` and
  `queryFgbBounds()` (`src/core/fgb-decoder.ts`) with packed Hilbert
  R-tree spatial index traversal over `RangeFetcher` / `OpfsRangeCache`.
- **SPZ2 / KTX2 / `.subtree` end-to-end smoke script**:
  `examples/step4-spz2-ktx2-smoke.mjs`.

## [0.6.0] — 2026-12-19

### Changed

- Demo buildings datasets refreshed and published to the R2 bucket:
  `buildings_3dtiles` regenerated, plus two new variants —
  `buildings_3dtiles_fine_z18` (fine solid tiles down to z18) and
  `buildings_3dtiles_drape` (ortho-textured draped GLBs, 30 shards).
  The viewer gains a **Dataset** selector switching between the three
  variants (reload via `?buildings=` manifest, same R2/relative base as
  the preset). The first regeneration shipped archives whose Hilbert
  `tile_id`s collapsed to a constant `x` per zoom (payloads present but
  unreachable by coordinate); the corrected regeneration uses standard
  addressing and matching `x % shard_count` routing, guarded before
  publication by the new `scripts/validate-paris-datasets.mjs` (samples
  real subtileset GLB URIs, terrain `layer.json` ranges and the imagery
  centre tile through the library; 12/12 required).
  `scripts/publish-r2-data.mjs` gained `--concurrency=N`,
  `--only-buildings` (buildings-only refresh) and `--wipe` (delete the
  planned objects, verify 404, then re-upload from zero); the full
  bucket now holds ~3.4 GB.

### Added

- **OPFS persistent byte-range cache** (`src/core/opfs-cache.ts`):
  `OpfsRangeCache` implements `PersistentRangeCache` on top of the Origin
  Private File System (`persistentCache: true` on `ShardedPMTilesSource` /
  `PMTilesSwRouter`), storing `206` ranges as flat `.bin` files with
  ETag validation and silent network fallback.
- **Authenticated Range requests** (`RangeAuthOptions` on `RangeFetcher`
  and `ShardedPMTilesSource`): dynamic `headers`, `signUrl`, and 1-shot
  `onUnauthorized` `401`/`403` credential refresh.
- **MVT feature picking & demo** (`PMTilesVectorImageryProvider.pickFeatures()`
  for points, linestrings, and polygons + `examples/cesium-demo/mvt-demo.html`).
- **Client-side COG DEM styling & `GDAL_METADATA`** (`demRender`:
  `'hillshade'` and `'colormap'` modes on `CogImageryProvider` /
  `cog-rasterize.ts`, automatic `STATISTICS_MINIMUM` / `STATISTICS_MAXIMUM`
  from TIFF tag `42112`, `?cogDemMode=` and `?cogZFactor=` in `viewer.html`).
- **Local elevation grid sampling** (`sampleElevationGrid` in
  `src/cesium/elevation-grid.ts`, exported from `cesium`, `pmtiles`, and
  `cog` entries + `examples/cesium-demo/sensors.html` integrating
  `cesiumjs-open-sensor`).
- **Terrain fallback availability & 3D Tiles 1.1 MIME types**:
  `PMTilesTerrainProvider.registerFallbackAvailability()` when `layer.json`
  omits `available`, plus `.ktx2`, `.spz`, `.bin`, and `.gltf` MIME mapping
  in `PMTilesSwRouter` and `installPMTilesResourceHook`.
- **Runtime capability probes** — `isZstdSupported()` and
  `detectRuntimeCapabilities()` (`core/runtime-support.ts`, exported from
  the root, `core` and `cog` entries) report native
  `DecompressionStream('zstd')` availability plus gzip/deflate,
  `createImageBitmap`, `OffscreenCanvas`, IndexedDB, Service Worker /
  Web Worker and cross-origin-isolation support. There is deliberately
  no WASM ZSTD fallback; applications pre-flight with these probes and
  re-encode ZSTD COGs to DEFLATE with GDAL where unsupported. The demo
  gains a `/compat.html` capability-matrix page rendering them.
- **Host diagnostic** — `diagnoseRangeHost(url)` (`core/host-diagnostic.ts`)
  grades a static host with one bounded 1 KiB Range probe (206 status,
  `Content-Range`, CORS readability, advisory `Accept-Ranges` /
  `Content-Length` / `ETag`) and never throws. The playground’s new
  “Test host (Range / CORS)” button fronts it.

### Changed

- The release workflow now runs the same gates as CI before publishing
  (`lint` and `test:coverage` added; `typecheck` already covers tests).
- Demo datasets moved off GitHub Pages to a public Cloudflare R2 bucket:
  `scripts/publish-r2-data.mjs` mirrors `examples/pmtiles_demo/` (`data/`),
  the Paris COGs (`paris-cog/`) and the demo COG fixtures (`cog/`) to the
  bucket configured in the gitignored `.env`; `pages.yml` no longer emits
  those resources (the site is just the HTML/JS shell + Cesium assets) and
  the demo pages reference the R2 public URL on `github.io` (same-origin
  relative paths locally).

## [0.4.1] — 2026-12-11

Changes committed on `main` after `0.4.0`.

### Added

- **Provider observability** — every direct provider (`CogImageryProvider`,
  `CogTerrainProvider`, `PMTilesImageryProvider`, `PMTilesTerrainProvider`)
  now exposes `getStats()` snapshots (`requests`, `cacheHits`, `cacheMisses`,
  `workerJobs`, `persistentHits`, `adaptiveCappedRequests`, `failures`,
  effective `maximumLevel`) from the new `core/provider-stats.ts`
  (`ProviderStatsCollector`, re-exported from the root and `cesium` entries).
  The demo viewer HUD sums them live and exposes
  `window.__cesiumPmtilesProviderStats()`; in Service Worker Mode A they
  read zero by design.
- **Service Worker production queue** — `PMTilesSwRouter` productions pass
  through a bounded priority queue (`maxConcurrentRequests`, default 16;
  `0` disables): metadata/subtileset first, then terrain/GLB, then
  imagery/vector; coarser zoom first within a tier, FIFO otherwise.
  `classifySwRequestPriority` / `SwRequestPriority` are exported from the
  root and `pmtiles` entries.
- Demo: `?workerPool=auto` sizes the COG worker pool from
  `navigator.hardwareConcurrency` (clamped 1..4, default 2).
- Animated README screencast (`docs/assets/paris-demo.gif`, Paris 3D orbit)
  with a reproducible capture script (`npm run capture:gif`, needs
  `ffmpeg`).
- CI/release safety nets: per-entry bundle size budgets in
  `npm run test:bundle` (wired into CI and the release workflow before
  publish), Dependabot (weekly npm + GitHub Actions), committed browser
  smokes (`npm run smoke:playground`, `npm run smoke:knobs`,
  `npm run smoke:browser`) on a shared CDP harness
  (`examples/lib/cdp.mjs`).

### Changed

- CI, Pages and release workflows unified on Node 24 with current action
  majors; `@eslint/js` aligned to `eslint@9`. Strict `npm ci` everywhere
  (the `--legacy-peer-deps` workarounds are gone).
- `PMTilesSwRouter` extracted from `src/sw/pmtiles-sw.ts` into
  `src/sw/pmtiles-sw-router.ts` (no Service Worker globals), joining the
  coverage gate (ratchet 94/94/95/76). The bootstrap file keeps only the
  `ServiceWorkerGlobalScope` listeners + CacheStorage config persistence.

### Deprecated

- Router option `metadataCacheSize`: superseded by `fullResponseCacheSize`
  (metadata is cached as complete responses). Accepted but a no-op.

## [0.4.0] — 2026-12-11

### Added

- COG streaming (Phase 2/3): `CogImageryProvider` / `CogTerrainProvider`
  read Cloud Optimized GeoTIFFs by HTTP `Range` (tiled and stripped TIFF,
  classic and BigTIFF, little/big-endian, predictors 1–3, sub-byte to
  64-bit numeric samples, JPEG/WebP-in-TIFF via `createImageBitmap`,
  projected COGs reprojected per pixel, single-band EPSG:4326 DEM terrain).
- Optional Web Worker decoding (`cogWorkerDecoder` / pool): the worker
  decodes internal tiles and composes final RGBA (`composeInWorker`),
  returning transferred `ImageBitmap`s (2.1); neighbour prefetch with
  pan-direction prediction (1.2); worker-composed tiles are persisted and
  can later compose fully from cache with zero worker/network (item 3).
- Persistent IndexedDB caches (`idbCache`: metadata + decoded imagery
  samples / terrain heights, TTL + ETag invalidation, LRU-bounded) (2.2).
- Bandwidth-aware adaptive quality (`adaptiveQuality`): measured load
  times lower the served zoom cap; imagery serves capped ancestors,
  terrain parents — on COG and PMTiles providers (2.3, item 2).
- Granular bundle entries `cesium-pmtiles/pmtiles` and
  `cesium-pmtiles/cog` (COG-free PMTiles graph verified by
  `examples/bundle-split-smoke.mjs`) (1.3).
- HTTP `Priority` hints on Range fetches (1.1).
- Quantized-mesh 1.0 extensions fully parsed/validated: oct-encoded
  vertex normals, water mask, JSON metadata (3.1).
- Playground sandbox v2 (PMTiles archive inputs, history) (3.2, item 6)
  and viewer knobs `?idbCache=1` / `?adaptiveQuality=1` with an explicit
  HUD knob badge (`window.__cesiumPmtilesKnobs`).
- Benchmarks: built-in A/B comparisons (`npm run benchmark`, 3.3) and a
  real-Chromium benchmark (`npm run benchmark:browser`, item 4).
- Quality gates: coverage floors for `src/core` (4.2) and `src/cesium`
  (item 5), CI regeneration of TIFF fixtures (4.3).

### Changed

- `CogTerrainProvider` is heightmap-only (`HeightmapTerrainData`);
  on-the-fly quantized-mesh generation was removed.
- Paris COGs are published on GitHub Pages under `/paris-cog/`, alongside
  the full PMTiles showcase.

## [0.3.1] — 2026-12-10

### Added

- Offline viewer, building style shader and runtime ortho-drape controls
  in the demo.
- Single zoom-18 Paris dataset committed under `examples/pmtiles_demo/`
  for the GitHub Pages demo.

### Fixed

- Imagery provider rectangle inset at exact tile-boundary edges
  (COG seam artefacts).

## [0.2.2] — 2026-12-08

### Added

- 3D Tiles support for sharded datasets via static `meta_dir` /
  `tileset_json` manifests (in addition to `meta_sqlite`).
- Imagery `rectangle` option to constrain a provider to its archive extent.

## [0.2.1] — 2026-12-08

### Fixed

- Release workflow fixed for npm Trusted Publishing (OIDC provenance).
- Service Worker config persisted across worker restarts; demo
  re-configures on `controllerchange`.

## [0.1.0] — 2026-12-07

### Added

- Initial release: zero-backend PMTiles v3 client over HTTP `Range`
  (Hilbert index, `x % shard_count` routing for sharded archives up to
  45–50 GB per shard).
- CesiumJS integration in two modes: Service Worker router (Mode A,
  `cesium-pmtiles/sw` → `dist/pmtiles-sw.js`) and direct providers
  (Mode B) for imagery, quantized-mesh terrain and 3D Tiles / vector tiles.
- Paris 3D demo (terrain + WebP imagery + 3D Tiles buildings) and
  GitHub Actions (CI, Pages, tag-triggered npm release).
