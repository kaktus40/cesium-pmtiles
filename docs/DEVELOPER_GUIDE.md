# Developer Guide (Step-by-Step) — `cesium-pmtiles`

This guide explains **simply** how the project works, what each file does, and how to modify, build, and test it — even if you are new to TypeScript, PMTiles, or CesiumJS.

---

## 1. Core Concept: How to Read 45 GB Without Downloading It

A `.pmtiles` archive works like a book with an **index at the beginning**:
1. The browser fetches only the **first 16,384 bytes** (`Range: bytes=0-16383`) from the static server.
2. Those 16 KiB contain the **127-byte header** and usually the entire **root directory** (`root_dir`).
3. To fetch a tile `(z, x, y)`, the client computes its **Hilbert curve ID** (`zxyToTileId`), looks up its exact `(offset, length)` in the directory, and requests **only those few kilobytes** via `Range: bytes=start-end`.
4. If the archive is split into **shards** (e.g., `*_p0.pmtiles` .. `*_p3.pmtiles` via `<stem>.shards.json`), the tile is routed by column modulo: `shardIndex = x % shard_count`.

```text
Browser (CesiumJS)
   │  requests /__pmtiles__/terrain/10/1338/390.terrain
   ▼
Service Worker (dist/pmtiles-sw.js)
   │  1) Computes shard = 1338 % 4 = 2
   │  2) Computes tileId = zxyToTileId(10, 1338, 390)
   │  3) Looks up [offset, length] in cached index
   │  4) Calls fetch(url, { headers: { Range: "bytes=..." } })
   ▼
Static Server (GitHub Pages / Apache / Nginx / S3)
   │  Returns HTTP 206 Partial Content (a few KB only)
   ▼
Service Worker
   │  Decompresses gzip (0x1f 0x8b) if needed and returns bytes to CesiumJS
```

> **Writer contract (why `scripts/validate-paris-datasets.mjs` exists):** step 3 only works if the archive writer computed each `tile_id` with the standard Hilbert curve over exactly the coordinates it advertises (subtileset URIs for buildings, `layer.json` ranges for terrain). A writer using a truncated/masked coordinate still produces a spec-valid header, readable metadata and the correct payload count — but every lookup misses, because the stored IDs decode to a constant `x` per zoom instead of the advertised columns. The validator samples real advertised coordinates through `ShardedPMTilesSource.getTile` and checks the decompressed payload magic (`glTF` / `RIFF`), which turns that silent dataset corruption into a loud pre-publication failure. Shard placement is part of the same contract: payloads belong to shard `x % shard_count` computed from the advertised `x`.

---

## 2. Source Code Layout (`src/`)

### Layer 1: Pure Core (`src/core/`) — *zero DOM or CesiumJS dependency*

| File | Purpose |
| :--- | :--- |
| [types.ts](../src/core/types.ts) | TypeScript interfaces (PMTiles header, `.shards.json` manifest, `DatasetConfig`, `SqliteRangeAdapter`). |
| [varint.ts](../src/core/varint.ts) | Unsigned LEB128 varint decoder using 64-bit `BigInt` (required for archives > 4 GB). |
| [hilbert.ts](../src/core/hilbert.ts) | Converts `(z, x, y)` to `tile_id` (`BigInt`) and flips Y between TMS and XYZ (`flipY`). |
| [gzip.ts](../src/core/gzip.ts) | Detects `0x1f 0x8b` magic bytes and decompresses via native `DecompressionStream('gzip')`. |
| [range-fetcher.ts](../src/core/range-fetcher.ts) | Sends HTTP `Range` requests, coalesces concurrent identical requests (*in-flight coalescing*), retries `429`/`503`, and **aborts immediately** (`AbortController`) if a server returns `200 OK` on a file `> 10 MiB`. |
| [archive.ts](../src/core/archive.ts) | Reads a single `.pmtiles` file (16 KiB initial read, `root_dir`/`leaf_dirs` decoding, bounded 256-entry leaf LRU + 128-entry raw-tile LRU — both promise-cached so concurrent misses coalesce, failures/absences evict, `412` ETag invalidation). |
| [subtileset-resolver.ts](../src/core/subtileset-resolver.ts) | Resolves 3D Tiles 1.1 `sub/*.json` from **3 sources**: inline `json_metadata.subtilesets`, HTTP Range SQLite (`meta_sqlite` + `createSqlJsHttpvfsAdapter`), or static `sub/*.json` files. External resolutions are promise-LRU cached per URI (`cacheSize`, default 128; failures evict, `null` caches). |
| [sharded-source.ts](../src/core/sharded-source.ts) | Main entry point: loads `.pmtiles` or `.shards.json`, routes tiles by `x % shard_count`, and handles `yScheme` (`'tms'` vs `'xyz'`). External `tileset.json`/static metadata resources are promise-cached per URL; `invalidate()` clears archive + subtileset + metadata caches. |
| [cog-types.ts](../src/core/cog-types.ts) | COG/TIFF interfaces & constants (`TiffMetadata`, `CogOverview`, layout/endian/BigTIFF fields, compressions, photometrics, sample formats). |
| [cog-ifd.ts](../src/core/cog-ifd.ts) | TIFF header/IFD parsing primitives: classic (magic 42) and BigTIFF (43), either byte order, 12- or 20-byte entries, inline (4/8-byte) vs. offset tag values. |
| [cog-decompress.ts](../src/core/cog-decompress.ts) | Stream tile decompression: None (1), LZW (5, TIFF variant), Deflate (8/32946) and ZSTD (50000, where offered) via `DecompressionStream`, PackBits (32773); precise errors for LZMA/exotic codes. |
| [cog-image-codecs.ts](../src/core/cog-image-codecs.ts) | JPEG (7/OJPEG 6, incl. tag-347 table splicing) and WebP (50001) tiles via browser/worker `createImageBitmap` + `OffscreenCanvas`. |
| [cog-predictor.ts](../src/core/cog-predictor.ts) | Undoes TIFF predictors 2 (integer differencing, incl. 64-bit samples) and 3 (floating-point byte planes, any sample count / either planar layout / either byte order). |
| [cog-geo.ts](../src/core/cog-geo.ts) | COG georeferencing (bounds, extent → pixels) and overview-level selection (`selectOverview`). |
| [cog-samples.ts](../src/core/cog-samples.ts) | Typed-sample block fetching for tiled/stripped, chunky/planar-separate files: Range fetch, decompress/image-decode, predictor undo, de-interleaving, endian-aware typed conversion (sub-byte → Float64/half-float). |
| [cog-rgba.ts](../src/core/cog-rgba.ts) | Samples→RGBA conversion (palette/gray/gray+alpha/RGB(A)/CMYK/YCbCr/CIE-Lab); re-exported from `cog-samples.ts`. |
| [cog-worker.ts](../src/core/cog-worker.ts) | Phase 3 Web Worker protocol + client: `metadata`/`samples`/`float32`/`rgba` jobs, transferable results, `CogWorkerDecoderLike` interface; extended sample-format rebuild. Entry point: [`src/worker/cog-worker.ts`](../src/worker/cog-worker.ts) → `dist/cog-worker.js`. |
| [cog-worker-job.ts](../src/core/cog-worker-job.ts) | Worker-side job execution (`runCogWorkerJob`): pure, Node-testable half of the protocol that runs inside `dist/cog-worker.js`. Kept separate from the wire types/client so the worker bundle stays focused. |
| [cog-worker-pool.ts](../src/core/cog-worker-pool.ts) | `CogWorkerPool` (least-busy-first routing over N workers) + `createCogWorkerPool()` / `createCogWorkerDecoderForUrl()`. Metadata send-once stays **per child**; `dispose()` terminates every child. Implements `CogWorkerDecoderLike`. |
| [cog-decoder.ts](../src/core/cog-decoder.ts) | COG orchestration: `readCogMetadata` (classic/BigTIFF, either endian, tiled/stripped, per-level codec fields), `decodeCogTile` (RGBA), `decodeCogTileFloat32` (any numeric single-band → heights). See §6. |
| [cog-rasterize.ts](../src/core/cog-rasterize.ts) | Pure (Cesium-free) per-pixel reprojection rendering: `prepareRasterSource`, `loadSourceTiles`, `computeTileNativeCoords`, `composeRasterTile`, `sampleBilinearHeightGrid`, and the `CogTileSampleCache` LRU. Runs identically on the main thread and inside worker `rgba` jobs. `src/cesium/cog-rasterizer.ts` is now a re-export shim for the old Phase 2 path. |
| [promise-lru-cache.ts](../src/core/promise-lru-cache.ts) | The single shared promise-LRU: coalescing `getOrLoad`, true-LRU recency on hits, failure/absence self-eviction, optional `onEvict` release and prefix invalidation. Replaces every hand-rolled cache loop (archive tiles/leafs, COG samples/heights/rgba, PMTiles bitmaps/meshes, SW decompressed/metadata bodies, subtilesets, external metadata). |
| [cog-idb-cache.ts](../src/core/cog-idb-cache.ts) | Persistent cross-reload cache (2.2): `CogIdbCache` over a `CogIdbStore` (IndexedDB adapter with in-memory fallback) storing COG metadata + decoded sample/height tiles with TTL expiry and ETag invalidation; `resolveCogIdbCache` normalises the providers' `idbCache` option. |
| [adaptive-quality.ts](../src/core/adaptive-quality.ts) | Bandwidth-aware zoom cap (2.3): `AdaptiveQualityController` turns measured load durations into an effective maximum level (−1 per slow load, −2 per severe, floor at `minimumLevel`, optional hysteresis upgrade); `resolveAdaptiveQualityController` normalises the providers' `adaptiveQuality` option. |
| [native-coords-cache.ts](../src/core/native-coords-cache.ts) | Bounded LRU (default 256) of per-pixel native-CRS coordinates computed by `computeTileNativeCoords` (`cog-rasterize.ts`), keyed by `${level}/${x}/${y}`. `CogImageryProvider` reuses cached `Float32` pairs on tile revisits to skip the O(width × height) lon/lat → Mercator → native CRS trigonometric loop. `0` disables caching. |
| [array-buffer.ts](../src/core/array-buffer.ts) | `toStandaloneArrayBuffer()` — zero-copy when a view spans its whole buffer, exact-size copy fallback. Shared by gzip/COG/quantized-mesh decoders, the worker `rgba` path, the SW and the resource hook. |

### Layer 2: CesiumJS Integration (`src/sw/` & `src/cesium/`)

- **Mode A — Service Worker ([pmtiles-sw.ts](../src/sw/pmtiles-sw.ts))** *(Recommended)*:
  Intercepts `/__pmtiles__/<alias>/...` and returns standard HTTP responses (`200` or `404` when missing). Bundled as a standalone **IIFE** (`dist/pmtiles-sw.js`) for full cross-browser compatibility (including Firefox). Decompressed `.terrain`/`.glb` bodies are promise-LRU cached (`decompressedTileCacheSize`, default 128); complete HTTP responses (body + content type + ETag — serialised metadata `tileset.json`/`layer.json`/`sub/*.json` and tiles alike) are cached per alias+resource (`fullResponseCacheSize`, default 128; the older separate `metadataCacheSize` option is deprecated/no-op); re-registering a dataset drops all its entries. Productions pass through a bounded priority queue (`maxConcurrentRequests`, default 16, prop. 11): `classifySwRequestPriority` tiers metadata (0) ahead of terrain/GLB (1) ahead of imagery/vector (2), coarser zoom first within a tier, FIFO otherwise — the queue lives inside the full-response cache producer, so concurrent duplicates still coalesce onto one queued production. The router logic lives in `src/sw/pmtiles-sw-router.ts` (Node/coverage-gated, prop. 6); `src/sw/pmtiles-sw.ts` is only the `ServiceWorkerGlobalScope` bootstrap. All shared buffers are safe because `new Response(buffer)` copies and never detaches the source.
- **Mode B — Direct Providers (`src/cesium/`)** *(When Service Workers are unavailable, e.g., non-HTTPS or Private Browsing)*:
  - [tile-prefetch.ts](../src/cesium/tile-prefetch.ts): shared neighbour-prefetch helpers (`neighborTileCoords`, `tileGridBounds`, `scheduleTilePrefetch`) used by all four direct providers — opt-in `prefetchNeighbors` warms same-level orthogonal neighbours after each served tile.
  - [imagery-provider.ts](../src/cesium/imagery-provider.ts): `PMTilesImageryProvider` (`createImageBitmap`) with a bounded decoded-`ImageBitmap` LRU (`tileCacheMaxEntries`, default 96; evicted bitmaps are closed).
  - [terrain-provider.ts](../src/cesium/terrain-provider.ts) & [quantized-mesh.ts](../src/cesium/quantized-mesh.ts): `PMTilesTerrainProvider` with built-in `quantized-mesh-1.0` binary decoder (`decodeQuantizedMesh`) and a decoded-mesh LRU (`tileCacheMaxEntries`, default 96). The decoder fully parses the spec extensions (3.1): oct-encoded normals (id 1, raw bytes + `decodeOctEncodedNormals` float vectors), water mask (id 2, 1 or 65536 bytes), and JSON metadata (id 4, length-prefixed UTF-8 → `metadata`/`metadataText`); lengths are validated (`RangeError`/`SyntaxError` on malformed tiles), unknown ids are kept raw in the `extensions` map, and `quantizedMeshAcceptHeader` builds the spec negotiation header for HTTP consumers.
  - [resource-hook.ts](../src/cesium/resource-hook.ts): `installPMTilesResourceHook` for `pmtiles://<alias>/...` URLs. Decompressed `.glb`/`.terrain` bodies are cached per installation (`PromiseLruCache`, 128 entries), but each call still returns a defensive copy — Cesium loaders may transfer/detach the handed-out `ArrayBuffer` (e.g. Draco workers).
  - [building-style.ts](../src/cesium/building-style.ts): `createBuildingStyleShader(...)` — builds a `Cesium3DTileStyle` (height gradient, `COLOR_0` metadata) + a `CustomShader` that blends draped imagery over vertex colors. Exposes `setDrapeAlpha()` and `setDrapingEnabled()`.
  - [offline-viewer.ts](../src/cesium/offline-viewer.ts): `createOfflineViewer(...)` — builds a Cesium `Viewer` configured for fully local/air-gapped operation (no ion token, no default basemap, no external geocoder).
  - [cog-imagery-provider.ts](../src/cesium/cog-imagery-provider.ts): `CogImageryProvider` — streams imagery directly from a COG/TIFF (Range + overviews); optional worker metadata + tile decode. See §6. The exposed coverage `rectangle` is inset ~1e-7° per edge: an edge exactly on a terrain tile boundary (e.g. a COG with `south = 0`, the equator) makes Cesium clamp a neighbouring terrain tile's imagery rectangle to a zero-height line, `Rectangle.intersection` return `undefined`, and rendering halt with `reading 'west'` — pixel mapping still uses the exact bounds.
  - [cog-terrain-provider.ts](../src/cesium/cog-terrain-provider.ts): `CogTerrainProvider` — streams numeric single-band DEM heights (Float32 recommended) into `HeightmapTerrainData` (heightmap-only; on-the-fly quantized-mesh generation was removed as impractical in the browser); optional worker metadata + decode. See §6.4/§6.12.

---

## 3. Development Commands

```bash
# 1. Type-check TypeScript without emitting files
npm run typecheck

# 2. Build library (.js + .d.ts) and Service Worker into dist/
npm run build

# 3. Run unit and integration tests
npm test

# 4. Run tests in watch mode
npm run test:watch

# 5. Automated browser validation (needs the build above + a Chromium/Chrome binary;
#    CHROMIUM_PATH overrides detection). Exits non-zero on any failed check.
npm run validate:browser
```

### Generated Files (`dist/`) & GitHub Actions CI
`npm run build` (via `tsup`) generates:
- `dist/index.js` + `dist/index.d.ts` (full API)
- `dist/core/index.js` + `dist/core/index.d.ts` (DOM-free core)
- `dist/cesium/index.js` + `dist/cesium/index.d.ts` (direct providers)
- `dist/pmtiles.js` + `dist/pmtiles.d.ts` (PMTiles-only Cesium entry, `cesium-pmtiles/pmtiles`)
- `dist/cog.js` + `dist/cog.d.ts` (COG-only Cesium entry, `cesium-pmtiles/cog`)
- `dist/pmtiles-sw.js` (standalone IIFE Service Worker)
- `dist/cog-worker.js` (standalone IIFE COG decode/metadata Web Worker; serve it at the `cogWorkerUrl` path)

**Granular entries & the import-graph invariant (IMPROVEMENTS 1.3):** `src/entries/pmtiles.ts` and `src/entries/cog.ts` are opt-in subpath entries so PMTiles-only users never ship the COG decoder (and vice versa). The invariant that makes this work: *PMTiles-side modules (`imagery-provider`, `terrain-provider`, `resource-hook`, `sw/pmtiles-sw`) import core symbols from their defining modules (`core/range-fetcher`, `core/sharded-source`, …), never from the `../core` barrel* — a barrel import pulls the `cog-*` modules into the PMTiles graph. ESM code splitting then keeps shared helpers (`tile-prefetch`, `offline-viewer`) in common chunks. Verified by `tests/bundle-entries.test.ts` (entry export surfaces) and `npm run test:bundle` (`examples/bundle-split-smoke.mjs`: built `dist/pmtiles.js` graph contains no COG markers — 91 KB vs 177 KB for the cog graph at v0.4.0 — plus per-entry size budgets at measured +10%, wired into CI after the build step and into the release workflow before `npm publish`, so a leak or sudden graph growth blocks publication; raise a budget only deliberately). The root and `/cesium` entries remain full-API for convenience.

The [ci.yml](../.github/workflows/ci.yml) workflow automatically runs these checks and uploads `dist/` as a downloadable GitHub Actions artifact (`cesium-pmtiles-dist`), while [release.yml](../.github/workflows/release.yml) creates a GitHub Release (and publishes to npm when `NPM_TOKEN` is configured) on `v*` tags.

**Generated TIFF fixtures in CI (IMPROVEMENTS 4.3):** the `tests/cog-all-tiffs.test.ts` fixtures under `examples/COG/` are generated by `examples/generate-tiff-fixtures.py` (GDAL). The generator keeps its expected outputs in the module-level `JOB_SPECS` list and supports a `--check` mode that only verifies presence — it needs neither GDAL nor numpy, so it runs anywhere. The CI workflow runs `--check` before the tests; if any fixture is missing it installs `python3-gdal`/`gdal-bin` via apt, regenerates with the plain script, and re-checks. Locally, plain `python3 examples/generate-tiff-fixtures.py` regenerates everything (delete stray `*.aux.xml` sidecars GDAL may drop afterwards).

**Test coverage (IMPROVEMENTS 4.2, extended item 5):** `npm run test:coverage` runs the unit suite under v8 coverage for `src/core/**`, `src/cesium/**` **and** `src/sw/pmtiles-sw-router.ts` with per-glob threshold floors (policy lives in `vitest.config.ts`; CI runs it as its own step). The cesium glob became measurable once `building-style.ts`, `offline-viewer.ts` and the `resource-hook.ts` branches gained fake-Cesium/stub-source tests (`tests/building-style.test.ts`, `tests/offline-viewer.test.ts`, `tests/resource-hook.test.ts`): measured ≈ **91 % lines, 83 % branches, 95 % functions** on `src/cesium/`, floored at 85/85/90/75 (lines/statements/functions/branches) as a ratchet below baseline; the core floors stay 80/80/80/65 (branches re-based at the vitest 5 upgrade, whose instrumentation counts core branches at 68.2 % for identical code). Since prop. 6 the glob also covers `src/sw/pmtiles-sw-router.ts` (the router extracted from the SW entry so it carries no Service Worker globals; measured ≈ **97.5 % lines, 81 % branches, 100 % functions**, floored at 94/94/95/76) — the thin `ServiceWorkerGlobalScope` bootstrap in `src/sw/pmtiles-sw.ts` stays outside the glob and relies on `npm run validate:browser`. `@vitest/coverage-v8` must match the vitest major version — 5.x here (vitest and its coverage provider are always bumped together; a mismatched pair fails to install/load). Measured baseline at introduction: **82.9 % lines/statements, 86.8 % functions, 73.5 % branches** on `src/core/`. The enforced floors are 80 % lines/statements/functions and 65 % branches — the ≥ 80 % roadmap target is met for lines/functions/statements, while branches remain the known gap (the browser-only `createImageBitmap` paths in `cog-image-codecs.ts` mostly run under the Chromium validation, not Node). Reports land in `coverage/` (git-ignored). Raise the floors in `vitest.config.ts` as coverage improves.

### Observability & Preloading
`ShardedPMTilesSource` exposes `warmup()` (preloads all shard headers and root directories in parallel) and `getStats()` (`rangeRequests`, `bytesTransferred`, `tileRequests`, `leafCacheHits`, `leafCacheMisses`).

---

### 3.1 New Helpers: Offline Viewer & Building Style

Two new helpers were added in `src/cesium/` for offline / air-gapped deployments:

#### `createOfflineViewer(options)`

Creates a Cesium `Viewer` with offline-safe defaults:
- `Cesium.Ion.defaultAccessToken = ''` (no ion requests).
- `baseLayerPicker: false`, `geocoder: false`, `imageryProvider: false` (no external basemap).
- `requestRenderMode: true`, `maximumRenderTimeChange: Infinity` (reduces render loop churn).

Usage:
```ts
const viewer = createOfflineViewer({
  cesium: Cesium,
  container: 'cesiumContainer',
  terrainProvider: new PMTilesTerrainProvider({ source, cesium: Cesium }),
  imageryProvider: false,
});
```

#### `createBuildingStyleShader(options)`

Builds a `Cesium3DTileStyle` + `CustomShader` pair for 3D building tiles. The style reads `height` / `levels` / `usage` / `wall_material` / `roof_material` / `_FEATURE_ID_0` from feature metadata. The `CustomShader` blends draped ortho imagery over `COLOR_0` vertex colors when present.

Key options:
- `heightProperty` / `levelsProperty` — metadata property names (defaults: `height`, `levels`).
- `maxHeightMeters` — normalizes the height gradient (default: `60`).
- `enableDraping` — when `false`, drape alpha starts at 0 so no ortho textures are bound (useful on coarse 3D tiles / low texture-unit GPUs). Default: `true`.

Returned members:
- `style` — `Cesium3DTileStyle` to assign to `tileset.style`.
- `customShader` — `CustomShader` to assign to `tileset.customShader`.
- `setDrapeAlpha(alpha)` — sets drape alpha clamped to `[0, 1]`.
- `setDrapingEnabled(enabled)` — enables/disables runtime draping at the shader level.
- `applyHoverHighlight(feature)` / `clearHoverHighlight(state)` — feature hover highlighting.

Usage:
```ts
const { style, customShader, setDrapeAlpha, setDrapingEnabled } =
  createBuildingStyleShader({ cesium: Cesium, maxHeightMeters: 60 });
tileset.style = style;
tileset.customShader = customShader;
setDrapeAlpha(1.0);
// or disable draping entirely:
setDrapingEnabled(false);
```

---

## 4. Common Pitfalls Already Handled

1. **Why `BigInt` everywhere?**  
   In JavaScript, bitwise operators (`<<`, `&`, `|`) truncate numbers to **32 bits** (4 GB max). Shards can reach 45 GB and `zxyToTileId` exceeds `2^32` at `z >= 16`. All offsets and `tileId` values stay in `bigint` and are only converted to `Number` when formatting `Range: bytes=${start}-${end}`.
2. **Why does the Service Worker decompress `.terrain` / `.glb` itself?**  
   A synthetic `Response` created in JavaScript inside a Service Worker with `Content-Encoding: gzip` is **not** automatically gunzipped by the browser. The Service Worker therefore calls `decompressGzip()` before returning the buffer to CesiumJS.
3. **Why IIFE for `pmtiles-sw.js` and placing it next to `index.html`?**  
   Compiling as IIFE avoids `{ type: 'module' }` Service Worker compatibility gaps in Firefox, and placing `pmtiles-sw.js` alongside `index.html` allows `scope: './'` on static hosts like GitHub Pages that do not support custom `Service-Worker-Allowed` headers.
4. **`TMS` vs `XYZ` Y-axis convention**  
   `quantized-mesh-1.0` terrain tiles from `cesium-export` use **TMS** (`y = 0` at the south), whereas standard web imagery templates use **XYZ** (`y = 0` at the north). Always verify `yScheme` if tiles appear vertically flipped.
5. **Gzipped `meta_sqlite` BLOBs**  
   `cesium-export` stores `subtilesets.data` in `*_meta.sqlite` compressed with Gzip. `SubtilesetResolver` detects `0x1f 0x8b` and decompresses automatically.

---

## 6. Cloud Optimized GeoTIFF (COG) — imagery & terrain without pre-tiling

### 6.1 What is a COG?

A **Cloud Optimized GeoTIFF (COG)** is a regular GeoTIFF reorganized so it can be read efficiently over the web with HTTP `Range` requests. A classic GeoTIFF is read from start to finish; a COG instead puts a *table of contents* (the TIFF header + IFDs) and the tile data in an order that lets you fetch only what you need:

1. Read the first few kilobytes (header + directory) to learn where every internal tile lives.
2. Fetch only the internal tiles overlapping your screen area, one `Range: bytes=start-end` request each (the server answers `206 Partial Content`).
3. Reduced-resolution copies (**overviews**) are embedded in the same file, so zooming out needs far fewer bytes.

Think of a book with a detailed table of contents at the front: you read the index first, then only the chapters you need — never the whole book.

### 6.2 Why COGs with cesium-pmtiles?

Before COGs, showing aerial imagery in CesiumJS meant pre-cutting it into thousands of PNG/WebP files (`{z}/{x}/{y}.png`) and hosting a tile pyramid. With a COG you keep **one `.tif` file**; the static server only needs HTTP `Range` + CORS. cesium-pmtiles ships two providers for this:

- **`CogImageryProvider`** (`src/cesium/cog-imagery-provider.ts`) — COG/TIFF imagery (grayscale, RGB(A), palette, CMYK, …) → `ImageBitmap` tiles.
- **`CogTerrainProvider`** (`src/cesium/cog-terrain-provider.ts`) — single-band numeric DEM COGs/TIFFs (Float32 recommended) → `HeightmapTerrainData`.

Both work in Mode B (direct providers, no Service Worker) and in workers.

### 6.3 How the internal decoder works

The code is split by responsibility under `src/core/` (pure TypeScript, no DOM/CesiumJS):

| Module | Role |
| :--- | :--- |
| `cog-ifd.ts` | TIFF header + IFD parsing for classic/BigTIFF in either byte order (entry size and inline-value size follow the flavour), inline vs. offset tag values. |
| `cog-decompress.ts` | Stream block decompression: None (1), LZW (5), Deflate (8/32946), PackBits (32773), ZSTD (50000) where the runtime offers it. |
| `cog-image-codecs.ts` | JPEG/WebP image-codec tiles via `createImageBitmap` (tag-347 JPEG table splicing). |
| `cog-predictor.ts` | Undo TIFF predictors (2 = integer differencing, 3 = floating-point byte planes for any sample count/layout). |
| `cog-geo.ts` | Georeferencing math (bounds, extent → pixels) + overview selection. |
| `cog-decoder.ts` | Orchestration: `readCogMetadata` (fetches IFDs/tag arrays beyond the initial 8 KiB window on demand, incl. GeoKeys -> `metadata.crs`; per-level layout/codec/endian copied to overviews), `decodeCogTile` (RGBA), `decodeCogTileFloat32` (any numeric single-band → heights). |
| `cog-samples.ts` | Typed-sample block fetching (`decodeCogTileSamples`): tiled/stripped × chunky/planar-separate, endian-aware conversion to every supported typed array, samples→RGBA conversion. |
| `cog-worker.ts` / `../worker/cog-worker.ts` | Phase 3 worker protocol/client (`metadata`/`samples`/`float32` jobs) and the thin built-worker entry. |
| `cog-projection.ts` | GeoKey parsing and lon/lat <-> native CRS math (UTM/transverse Mercator series, EPSG:3857). |
| `cog-resample.ts` | Bilinear sampling + 16-bit stretch helpers (pure, unit-tested). |
| `../cesium/cog-rasterizer.ts` | Per-pixel reprojection rendering: decoded-tile cache, bbox tile loading, RGBA composition for single/bands modes. |
| `cog-types.ts` | Shared interfaces (`TiffMetadata`, `CogOverview`, `DecodedTile`, `DecodedFloatTile`). |

**Step 1 — TIFF header (8 bytes classic, 16 bytes BigTIFF).** Byte order (`II` little-endian / `MM` big-endian — **both supported**), magic `42` (classic, 32-bit offsets) or `43` (BigTIFF, 64-bit offsets/counts), then the offset of the first IFD. `parseTiffHeader` (`cog-ifd.ts`) returns the byte order plus the flavour-dependent entry/inline sizes.

**Step 2 — IFDs.** A classic IFD entry is 12 bytes (tag, type, count, value-or-offset); a BigTIFF entry is 20 bytes with 64-bit count/value fields. Values totalling ≤ 4 bytes (classic) or ≤ 8 bytes (BigTIFF) are stored *inline* in the entry; larger arrays (tile offsets…) live at the file offset given by the entry. GDAL COGs chain reduced-resolution IFDs through the *next-IFD pointer* (overview IFDs carry tag 254 = 1); `readCogMetadata` walks that chain into `metadata.overviews`, copying each level's own layout, compression, photometric, planar configuration, bits, predictor, sample format, endianness and JPEG tables so overviews may use different codecs than the main IFD.

**Step 3 — Locate internal blocks.** Two layouts exist:
- **Tiled**: tags **322** (TileWidth), **323** (TileLength), **324** (TileOffsets), **325** (TileByteCounts). (Not 330–333 — those are a common mix-up with another TIFF variant.)
- **Stripped**: tags **273** (StripOffsets), **278** (RowsPerStrip), **279** (StripByteCounts); a “block” is the full image width × rows-per-strip (the last strip may be shorter).

Samples are then either **chunky** (all channels of a pixel together: R G B R G B…) or **planar-separate** (one whole plane of blocks per channel, stored plane-major: all blocks of plane 0, then plane 1…). `TiffMetadata.layout`/`littleEndian`/`isBigTiff` record the flavour; de-interleaving to chunky order happens in `cog-samples.ts`.

**Step 4 — Fetch, decompress, un-predict, convert.** For each Cesium tile, the provider computes which internal tiles overlap, fetches only those byte ranges, decompresses (stream codecs, or the browser image decoder for JPEG/WebP — these store finished pixels and are never predictor-undone), undoes the predictor, de-interleaves planes, reinterprets bytes in the file's byte order as typed samples, then converts to RGBA bytes (imagery) or Float32 heights (terrain).

**Predictors (tag 317)** — smooth data compresses better as *differences*:
- **1 = none**: samples stored directly.
- **2 = horizontal differencing** (integers): each sample stores `value − previous sample`; decoding is a per-row cumulative sum with stride = samples-per-pixel (chunky) or 1 (inside one plane). Big-endian blocks are byte-swapped to little-endian first; 64-bit samples use a `BigUint64Array` cumulative sum.
- **3 = floating-point predictor** (float DEM/imagery): each row's floats are split into byte *planes* (all most-significant bytes first, then the next plane, …), the planes are concatenated and differenced as one byte stream. Decoding = cumulative-sum the row with stride = samples-per-pixel (chunky) or 1 (planar-separate), then scatter planes back; the output is normalised to little-endian bytes regardless of file byte order. Works for Float32/Float64/half-floats and any sample count. Verified byte-for-byte against GDAL files generated with `-co PREDICTOR=3` (see `tests/cog-decoder.test.ts`, `tests/cog-all-tiffs.test.ts`).

**Overview selection** (`selectOverview` in `cog-geo.ts`): given a desired pixel width across the whole image, pick the *coarsest* resolution (full or overview) that still meets it — never under-samples, never wastefully fetches full resolution when zoomed out. Example (full = 1024, overviews = [512, 256]): desired 800 → full; 300 → 512; 100 → 256.

### 6.4 The terrain path (numeric DEM → Cesium heightmap)

`CogTerrainProvider` works in Cesium's `GeographicTilingScheme` (like `PMTilesTerrainProvider`):

1. `initialize()` validates single-band **numeric** samples (any supported depth/format — Float32 recommended) + EPSG:4326 georeferencing (tags 33550/33922; projected DEMs are rejected with a reproject instruction), then registers `TileAvailability` for every tile intersecting the COG extent, up to a max level derived from the COG pixel size. In worker mode the metadata parse itself runs in the worker.
2. `requestTileGeometry(x, y, level)` maps the Cesium tile rectangle to COG pixels (`cogExtentToPixels`), picks the overview matching the zoom, stitches the covering internal blocks into a local grid (via `decodeCogTileFloat32`, which converts any numeric single-band samples to Float32 — in the worker when configured), and bilinearly resamples onto a 65×65 (configurable) grid.
3. It returns `Cesium.HeightmapTerrainData` (the only COG terrain encoding — see §6.12). Cesium's heightmap convention (verified in its `createVerticesFromHeightmap` worker: `latitude = north − granularityY * row`) is *row 0 = north edge, rows southward* — identical to COG pixel order, so no flip is needed.
4. No-data samples (GDAL_NODATA tag 42113, or NaN) are excluded from bilinear weights (renormalised); fully missing samples fall back to the tile minimum height, so partial DEM coverage degrades to a flat skirt instead of spikes.

### 6.5 Support matrix (current)

| Capability | Status |
| :--- | :--- |
| Flavours: classic TIFF (42) + BigTIFF (43), little/big-endian | ✅ Both flavours and byte orders supported (`parseTiffHeader`) |
| Layouts: tiled + stripped; chunky + planar-separate | ✅ Supported (plane-major blocks de-interleaved in `cog-samples.ts`) |
| Compression: None (1), LZW (5), Deflate (8/32946), PackBits (32773) | ✅ Supported (Deflate via `DecompressionStream`) |
| Compression: JPEG (7/OJPEG 6) + WebP (50001) | ✅ Browser/worker `createImageBitmap` (`cog-image-codecs.ts`, tag-347 splicing); explicit error under Node |
| Compression: ZSTD (50000) | ⚠️ Where the runtime exposes `DecompressionStream('zstd')`; otherwise an explicit ZSTD error. Pre-flight with `isZstdSupported()` (`src/core/runtime-support.ts`) — there is deliberately no WASM fallback decoder |
| Compression: CCITT fax (2/3/4, 32771), LZMA (34925), others | ❌ Recognised, currently fail with a precise re-encode error (never silent garbage) |
| Predictor 1 / 2 / 3 | ✅ Supported (3: any sample count, chunky or planar, either byte order, Float32/64/half) |
| Samples: 1/2/4-bit, 8/16/32/64-bit int (signed/unsigned), Float32/64, half-float | ✅ Supported (uniform depth per level; half → Float32; 64-bit ints → Float64 numbers) |
| Imagery: grayscale, gray+alpha, RGB(A), palette (320), CMYK, YCbCr, CIE-Lab | ✅ `convertTileToRgba` / `cog-rasterizer.ts` compose RGBA |
| Terrain: numeric single-band EPSG:4326 DEM (Float32 recommended) | ✅ `CogTerrainProvider` (heightmap) |
| Overviews (IFD chain) + per-zoom selection | ✅ Supported, incl. per-level codec/endian overrides |
| Georeferencing | ✅ EPSG:4326 via tags 33550/33922 (exact) + projected imagery via GeoKeys; terrain requires EPSG:4326 |

### 6.6 Full usage examples

```ts
import {
  CogImageryProvider,
  CogTerrainProvider,
  RangeFetcher,
  createOfflineViewer,
} from 'cesium-pmtiles';

const fetcher = new RangeFetcher(); // shared: caps concurrency, coalesces ranges

const viewer = createOfflineViewer({
  cesium: Cesium,
  container: 'cesiumContainer',
  imageryProvider: false,
});

// Imagery COG (8-bit)
const imagery = new CogImageryProvider({
  url: './data/ortho.cog.tif',
  cesium: Cesium,
  rangeFetcher: fetcher,
});
await imagery.readyPromise;
viewer.imageryLayers.addImageryProvider(imagery);

// Terrain DEM COG (single-band numeric, EPSG:4326; Float32 recommended)
const terrain = new CogTerrainProvider({
  url: './data/dem.cog.tif',
  cesium: Cesium,
  rangeFetcher: fetcher,
  width: 65, // optional heightmap samples per tile (default 65)
  height: 65,
});
await terrain.readyPromise;
viewer.terrainProvider = terrain;
```

#### HTTP Priority hints (viewport vs. prefetch) {#http-priority-hints}

`RangeFetcher.fetchRange` (see `src/core/range-fetcher.ts` and `RangeFetchOptions`
in `src/core/types.ts`) accepts an optional `priority` hint (`'high' | 'low' | 'auto'`),
forwarded verbatim to the underlying `fetch()` call as
`{ priority: <hint> }`. The hint is a *suggestion* to the browser's scheduler,
not a server directive — the server never sees it.

**Why it matters:** browsers run a fixed number of concurrent HTTP connections
per host (typically 6 on HTTP/1.1, more on HTTP/2 streams). When Cesium pans
fast, the fetcher queues both the tiles the user is about to see *and* speculative
neighbours prefetched ahead of time. Without a hint the two compete on equal
footing: a burst of low-value prefetches can starve the very tiles that need to
appear on screen now, causing visible lag.

**How to use it:**

```ts
// Visible viewport tiles — kernel of the UX, favour immediately.
await fetcher.fetchRange(url, start, end, { priority: 'high' });

// Neighbour prefetch (see `tile-prefetch.ts`) — speculative, yield to real work.
await fetcher.fetchRange(url, start, end, { priority: 'low' });

// Default: do not send the hint (browser default scheduling).
await fetcher.fetchRange(url, start, end);
```

**Trade-offs & caveats:**

| Aspect | Details |
|--------|---------|
| Browser support | Chrome, Firefox, Safari, and Edge all honour `fetch({ priority })` since 2023-2024. Older engines silently ignore the unknown property — degradation is graceful (the request still succeeds). |
| No effect on servers | The hint never leaves the browser process. It does not map to any HTTP header and is invisible to CDNs, proxies, or origin servers. |
| Complements in-flight coalescing | `priority` applies per *logical* request. When several concurrent ranges coalesce into one merged `Range` request, a single hint is used — the caller's `priority` on the trigger request wins. |
| Not a substitute for caps | This is a scheduler nudge, not a concurrency control. `RangeFetcher` still caps concurrent fetches (`maxConcurrency`, default 6). |
| Workers | Inside a `Web Worker` the same hint applies and is forwarded the same way (`src/worker/cog-worker.ts` rides the same `RangeFetcher`). |

**Recette — measuring the effect:** open DevTools → Network tab, filter by
`206` requests, and watch the *Priority* column (Chrome) during a fast pan.
You should see `High` on the tiles filling the viewport and `Low` on the
speculative neighbour prefetches queued around the edges. Without the hint,
every `Range` read shows `Medium`. Regression test:
`tests/range-coalescing.test.ts` ("passes priority hint to the underlying
fetch`) asserts the hint reaches the mocked `fetch` verbatim.

#### Pan-direction prediction (prefetch along the movement) {#pan-direction-prediction}

Neighbour prefetch is speculative: when the user pans east, the west neighbour
is almost certainly wasted work. `PanDirectionTracker` +
`directionalNeighborCoords` (`src/cesium/tile-prefetch.ts`) make the prefetch
*directional* without changing its cost model:

- Each provider calls `tracker.observe(x, y, level)` for the tile it has just
  genuinely served, then prefetches `directionalNeighborCoords(...)` instead of
  the plain neighbour set.
- The tracker folds each step into an exponentially smoothed velocity
  (`0.5 * old + 0.5 * step`). One clean one-tile step is enough to yield a
  direction; alternating jitter cancels out; a zoom-level change resets the
  velocity (tile indices rescale across levels, so cross-level deltas would be
  meaningless).
- `direction()` returns the dominant-axis unit step in tile-index space
  (`{ dx, dy }`, following the provider's Y convention — scheme-agnostic) once
  the smoothed speed reaches 0.5 tile per served tile, else `{ dx: 0, dy: 0 }`.
- With a direction, the neighbour set is reordered: the tile one step along
  the pan first (the most likely next request), then the tile two steps ahead
  (the likely next viewport centre), then the remaining neighbours. The extra
  two-ahead tile is the *only* added speculative cost, and only while the user
  is actually moving. At world edges or with no direction, the result is
  exactly the plain neighbour set.

**Why ordering matters:** `scheduleTilePrefetch` fires loads on a microtask in
array order, so the predicted tiles enter each provider's cache (and the
`RangeFetcher` queue) first. Combined with the HTTP Priority hints above, a
loader that tags viewport work `'high'` and prefetch `'low'` lets the browser
scheduler finish the predicted tiles ahead of the merely speculative ones.

**Recette — verifying the prediction:** in DevTools → Network, pan steadily
east and watch the `206` requests for the next tile: the tile directly east of
the viewport (and the one beyond it) should be fetched *before* the west
neighbour. Regression tests: `tests/tile-prefetch.test.ts` covers the tracker
(east/west/row steps, jitter cancellation, zoom reset) and the ordering
(two-ahead inclusion, edge degradation, no duplication).

### 6.7 Preparing your own COGs (GDAL)

```bash
sudo apt-get install gdal-bin   # Ubuntu/Debian; see https://gdal.org/download.html

# Imagery (8-bit): DEFLATE + predictor 2 is ideal, tiles 256/512, overviews on
gdal_translate input.tif ortho.cog.tif -of COG \
  -co COMPRESS=DEFLATE -co PREDICTOR=2 -co BLOCKSIZE=256 \
  -co OVERVIEW_RESAMPLING=NEAREST

# DEM terrain (Float32): the floating-point predictor (3) compresses best
gdal_translate dem.tif dem.cog.tif -of COG -ot Float32 \
  -co COMPRESS=DEFLATE -co PREDICTOR=3 -co BLOCKSIZE=256 \
  -co OVERVIEW_RESAMPLING=AVERAGE

# Verify the result is a tiled COG with overviews
gdalinfo dem.cog.tif | grep -E "Block=|Overviews|COMPRESSION"
```

Notes: DEM COGs must be EPSG:4326 (reproject first if needed, e.g. `gdalwarp -t_srs EPSG:4326`). Set a GDAL_NODATA value on DEMs with voids so they are masked instead of rendered as spikes.

### 6.8 Hosting a COG for the web

Your static server must answer, for `.tif` files:

- `206 Partial Content` on `Range: bytes=start-end` requests
- `Accept-Ranges: bytes`
- `Access-Control-Allow-Origin: *` (CORS) if the file is on another origin
- Stable `ETag` / cache headers (the library revalidates by range, not full re-download)

The local demo server (`examples/cesium-demo/serve-demo.mjs`) already does all of this and serves `examples/COG/` under `/cog/`. GitHub Pages and S3/R2-class object storage satisfy these requirements out of the box. (Its default port is 18081 — 8080 is often taken by other local tooling; override with `PORT=…`.)

Unsure whether a given host qualifies? `diagnoseRangeHost(url)` (`src/core/host-diagnostic.ts`) issues one bounded `Range: bytes=0-1023` probe and grades the response: `206` + well-formed `Content-Range` + readable body are the strict essentials for streaming (the reader learns slice offsets/totals from `Content-Range`; some hosts still serve correct ranges without advertising `Accept-Ranges`), while `Accept-Ranges`/`Content-Length`/`ETag` are advisories. A rejected fetch is reported as a failing “reachable” check (the usual cross-origin cause: missing `Access-Control-Allow-Origin`, or `Content-Range`/`ETag` not listed in `Access-Control-Expose-Headers`) instead of throwing. The playground’s “Test host” button and the demo’s `compat.html` page (browser capability matrix via `detectRuntimeCapabilities()`) are the two in-browser front-ends for these probes.

### 6.8b Demo page organization: three phases, one page each, one shared viewer

The demo pages under `examples/cesium-demo/` follow the project's phases strictly, so a reader never has to guess which technology a tab exercises. Each phase page is a <em>host</em>: explanatory header + sub-case tabs + the shared viewer embedded in an `<iframe>` below. Switching tabs only changes the iframe's `viewer.html?…` source (and the page hash, e.g. `cog.html#jpeg`) — the reader stays on the phase page. Build-script-free by design: each host page's tabs are a small `PRESETS` map (id → viewer query params + title/summary/points) rendered by ~40 lines of vanilla JS at the bottom of the page; that map is the single source of truth to edit when adding a sub-case.

Why tabs instead of links? Anything the viewer can switch live must not be a navigation: buildings appearance (drape/solid/off, alpha, level) is controlled <em>inside</em> the viewer, so `paris.html` has exactly two tabs — the only thing that genuinely needs a viewer reload is the delivery mode, because Service Worker registration happens at page load. Likewise every COG sub-case lives on the one `cog.html` (Phase 2, main-thread decoding) instead of a link gallery, and the worker variants of the same datasets live on their own `phase3.html` (Phase 3), each tab explaining that sub-case's subtlety next to the viewer it drives.

| Page | Phase | Content |
| :--- | :--- | :--- |
| `index.html` | — (entry point) | Presentation index: three phase cards in reading order + an "advanced" viewer card listing the query parameters. Also forwards legacy `/?cog=…` bookmarks to `viewer.html`. |
| `paris.html` | **Phase 1** | Paris PMTiles only, embedded viewer. Tabs: Service Worker mode (Mode A, default) and direct-provider mode (Mode B, `?sw=off` — the viewer skips SW registration when forced). Buildings variants are the viewer's live controls, explained on the page, not tabs. No COG links. |
| `cog.html` | **Phase 2** | COG streaming only, embedded viewer, main-thread decoding, fetched directly by the browser (no proxy anywhere). Tabs (each with its subtlety explained): Sentinel-2 bands (UTM composition + stretch), Sentinel-2 TCI (single file), synthetic ground-truth pair, JPEG-in-TIFF, WebP-in-TIFF, Int16 DEM, Float64 DEM. The Paris-area Sentinel tile sits here — labelled a COG example — because phase follows the *format*, not the geography. No PMTiles links. Remote Copernicus/WorldCover pairs are deliberately absent: their buckets disable CORS and this demo ships no proxy, so they could not work on GitHub Pages (§6.10 keeps them as GDAL-verification records only). |
| `phase3.html` | **Phase 3** | Web Worker decoding only, embedded viewer. Explains the worker protocol (jobs, transferable results, metadata sent once, worker-side fetching, `createImageBitmap`/ZSTD limits), then tabs re-run Phase 2 datasets with `?worker=1`: synthetic pair, Sentinel-2 bands, JPEG-in-TIFF, WebP-in-TIFF — each tab naming its Phase 2 counterpart for A/B comparison. |
| `playground.html` | sandbox (3.2, v2 item 6) | Interactive "load any COG or PMTiles archive" host: URL inputs for imagery / terrain / a Sentinel-2-style R-G-B triplet (+ stretch), a PMTiles fieldset (terrain / imagery / buildings archives → viewer `?terrain=&imagery=&buildings=`, plus imageryExt/imageryScheme), `?worker=1` / `?prefetch=1` / `?idbCache=1` / `?adaptiveQuality=1` toggles (the last two pass through for both families; the viewer badge reports when the resolved mode ignores them), preset chips (incl. the bundled Paris PMTiles set), and validation messages. The two families are mutually exclusive — any `?cog*=` parameter puts the viewer in COG mode where PMTiles params are ignored, so the form rejects a mix explicitly instead of silently loading the wrong dataset. On Load it sets the embedded viewer's query string, mirrors it into its own URL (`history.replaceState`, shareable links), and records the parameter set in `localStorage` (key `cesium-pmtiles-playground-history-v1`, ≤ 8 entries, de-duplicated): "Recent" chips restore a dataset in one click and past URLs feed the inputs' `<datalist>` suggestions; storage failures degrade silently. No proxy — pasted URLs must themselves be CORS + Range capable, exactly like every preset. |
| `compat.html` | diagnostics | Browser-capability matrix page (no Cesium): imports `detectRuntimeCapabilities()` / `isZstdSupported()` from the built `dist/core/index.js` and explains which feature each capability gates — ZSTD (TIFF 50000) first, with the GDAL DEFLATE re-encode remedy; gzip/deflate, `createImageBitmap`, `OffscreenCanvas`, IndexedDB, Service Worker, Worker, COOP/COEP flag. A failed bundle import is reported as “run `npm run build`” rather than blank rows. Cross-links the playground’s `diagnoseRangeHost()` “Test host” button, which grades a pasted URL’s host (206/Content-Range/CORS) before Load. |
| `viewer.html` | shared | The single Cesium viewer, usable standalone or embedded. No parameters = Phase 1 (Paris PMTiles). Any `?cog*=` parameter = Phase 2 (ellipsoid terrain unless `?cogTerrain=` supplies a DEM; buildings controls hidden); `?worker=1` = Phase 3 decoding. The HUD badge reflects the parameters, and the HUD links follow the same order everywhere: Demo index → Phase 1 → Phase 2 → Phase 3. Optimisation knobs are URL parameters (`?workerPool=N`, `?prefetch=1`, `?idbCache=1`, `?adaptiveQuality=1`, demo-only `?aqTargetMs=N` forcing the adaptive thresholds): the COG providers receive `idbCache: true` / `adaptiveQuality: …`, the PMTiles direct providers (Mode B / `?sw=off`) receive `adaptiveQuality: …` only. A second HUD badge (`#knobBadge`, refreshed in `main()` once the Service Worker outcome is settled) states which knobs the resolved mode honours — `IDB CACHE IGNORED (COG ONLY)` / `ADAPTIVE QUALITY IGNORED (SW MODE)` instead of silently doing nothing — and `window.__cesiumPmtilesKnobs` exposes the resolved set for browser automation. The same toggles exist on `playground.html`. The HUD stats panel also sums the providers' observability counters (`core/provider-stats.ts`, prop. 5: every direct provider counts requests, tile-cache hits/misses, worker jobs, persistent IndexedDB hits, adaptive-cap rewrites and failures behind `getStats()`; `CogTerrainProvider` counts its internal height-tile cache) and `window.__cesiumPmtilesProviderStats()` returns the per-provider snapshots — in Mode A they read zero by design, since no direct tile provider runs. |

The rule when adding examples: PMTiles datasets/modes go on `paris.html`, main-thread COG datasets go on `cog.html`, worker variants go on `phase3.html` (as a tab, with the subtlety written into its `points`), user-supplied COG URLs go through `playground.html` (never bake a new remote URL into the preset pages without checking its CORS/Range behaviour first), and `index.html` only gains content if a *phase-level* concept is added. GitHub Pages (`.github/workflows/pages.yml`) publishes the same pages side by side (explicit `cp` list — new host pages must be added there, and to `serve-demo.mjs`'s page allowlist).

### 6.8c A/B benchmarks (IMPROVEMENTS 3.3)

`examples/benchmarks/compare.mjs` (`npm run benchmark`, or `--json` for machine-readable output) is the runnable with-vs-without comparison for the performance options: it spins up a localhost Range server over `examples/COG/test_imagery.cog.tif` (with request/byte counters and an `ETag` header), then runs core-level scenarios — (A) cold metadata + first tile with no caches (the time-to-first-tile proxy for browser time-to-first-render), (B) `CogTileSampleCache` cold vs warm revisit, (C) `CogIdbCache` first session vs a simulated reload (new instances over the same store; real IndexedDB via the `fake-indexeddb` devDependency when installed, memory store otherwise — identical request counts), (D) 8 distinct tiles sequential vs `Promise.all`, and (E) the same tile ×4 sequential vs concurrent, which exercises `RangeFetcher`'s in-flight coalescing. Assertions (exit 1 on failure): warm/persisted revisits make **zero** HTTP requests, concurrent duplicates coalesce strictly below sequential repeats, and decoded samples are checksum-identical across modes. Typical localhost output: cold = 2 requests / 60 KB; warm = 0; coalesced duplicates = 1 request instead of 4. Timings on loopback are indicative only — the request/byte counts are the portable signal.

**Real-browser benchmark (follow-up item 4).** `examples/benchmarks/browser-benchmark.mjs` (`npm run benchmark:browser`) reuses the validation harness (ephemeral Range server + headless Chromium over CDP, `CHROMIUM_PATH` override) but measures instead of asserting pixels: per-run `performance.now()` around `CogImageryProvider.requestImage` for the centre level-9 tile of `test_imagery.cog.tif` (256×256, fresh provider per run, median of 3), stopping after the bitmap is drawn to an `OffscreenCanvas` and read back non-empty — so the number is time-to-first-tile-bitmap through the real browser links (Worker thread, `ImageBitmap` transfer/compose, real IndexedDB), explicitly **not** a Viewer frame time (no WebGL/GPU path is exercised; headless software rasterisation would say nothing about real GPUs). The server counts COG requests/bytes globally (`/__count`/`__reset` endpoints, reset per phase), which makes the worker's own fetcher observable too — the invariant set (exit 1 on regression) is: every mode yields opaque pixels, cold main/worker first tiles fetch (> 0 requests), warm repeats and persistent reloads (init *and* tile) fetch exactly 0. Observed on the dev machine: cold main ≈ 28 ms, cold worker ≈ 31 ms, persistent reload ≈ 32 ms (local compose from IndexedDB samples — on loopback, resampling dominates and milliseconds converge; the difference that matters is traffic: cold = 6 requests / 302 840 bytes, persistent = 0), warm repeat ≈ 0.6 ms.

### 6.9 Testing with the included files

Six synthetic COGs (same San Francisco extent, so imagery drapes on terrain) live in `examples/COG/`:

| File | Content | Notes |
| :--- | :--- | :--- |
| `test_imagery.cog.tif` | RGB 8-bit imagery, 1024×1024 | DEFLATE, 256 px tiles, overviews 512/256 |
| `test_terrain.cog.tif` | Float32 DEM, 1024×1024 | DEFLATE, predictor 1 |
| `test_terrain_fp.cog.tif` | Float32 DEM, 1024×1024 | DEFLATE, predictor 3 (GDAL default for floats) |
| `test_imagery_lzw.cog.tif` | RGB 8-bit imagery, 1024×1024 | LZW (GDAL default), predictor 2 |
| `test_terrain_lzw.cog.tif` | Float32 DEM, 1024×1024 | LZW, predictor 3 |
| `test_terrain_int16_demo.cog.tif` / `test_terrain_float64_demo.cog.tif` | Int16 / Float64 DEM, 1024×1024 | Same sine-wave heights/extent as `test_terrain.cog.tif`, re-encoded (`examples/generate-demo-terrain-fixtures.py`). These are the files the Phase 2 "Int16/Float64 DEM" tabs display — *not* the 64×64 ramp unit fixtures below, whose linear ramp over lon/lat 0..64° renders as an invisible tilted plane at globe scale |
| `test_palette.cog.tif` | Paletted 8-bit, 512×512 | ColorMap tag 320, DEFLATE |
| `test_imagery16.cog.tif` | RGB 16-bit imagery, small tile | DEFLATE, predictor 2 |
| `test_s2_{red,green,blue}.cog.tif` | uint16 single-band, 512×512 | Sentinel-2-shaped UTM EPSG:32631 fixtures for band composition |

```bash
PORT=18081 node examples/cesium-demo/serve-demo.mjs --cog-dir ./examples/COG
curl -s -o /dev/null -w "%{http_code}\n" -H "Range: bytes=0-1023" \
  http://127.0.0.1:18081/cog/test_terrain.cog.tif   # expect 206
```

### All-TIFF fixtures (GDAL-generated, 64×64, EPSG:4326)

`examples/generate-tiff-fixtures.py` regenerates 23 small fixtures into `examples/COG/test_*.tif` (every pixel follows a closed-form formula in that script's `sources()`, which the tests assert exactly):

| Group | Files | Proves |
| :--- | :--- | :--- |
| Layouts | `test_tiled_planar`, `test_stripped_planar`, `test_stripped_chunky`, `test_stripped_gray` | planar-separate de-interleaving, stripped blocks |
| Endian / flavour | `test_bigendian`, `test_bigtiff`, `test_bigtiff_be` | `MM` classic, BigTIFF LE, BigTIFF+BE+predictor 3 |
| Predictor 3 multi-sample | `test_predictor3_rgb`, `test_predictor3_planar` | chunky + planar float predictor, byte-exact |
| Terrain sample formats | `test_terrain_float64`, `test_terrain_int16`, `test_half_float` | Float64/Int16/half → Float32 heights via `decodeCogTileFloat32` + providers |
| Other sample formats | `test_tiff_uint32`, `test_int8`, `test_1bit` | Uint32/Int8 signedness, 1-bit unpacking |
| Photometrics | `test_cmyk`, `test_rgba`, `test_gray_alpha` | CMYK→RGB, RGB+alpha, gray+alpha RGBA conversion |
| Image/stream codecs | `test_jpeg` (YCbCr, tag 347), `test_webp` (lossless), `test_zstd`, `test_lzma`, `test_ccitt4` | browser codecs + explicit-error paths |

Automated coverage: `tests/cog-all-tiffs.test.ts` (exact values over HTTP 206; JPEG/WebP assert the Node `createImageBitmap` error, ZSTD/LZMA/CCITT assert precise codec errors, plus worker `readMetadata` + Int16 heightmap terrain through a fake Cesium, and the demo Int16/Float64 conversions checked against the Float32 source heights), `tests/cog-decoder.test.ts` (metadata, Deflate/LZW, predictors 1–3, overviews, error cases), and `npm run validate:browser` (real Chromium: worker + JPEG/WebP + both providers). Regenerate fixtures with `python3 examples/generate-tiff-fixtures.py` (needs GDAL/Python `osgeo`; delete stray `*.aux.xml` afterwards — the script documents this), and the demo DEM conversions with `python3 examples/generate-demo-terrain-fixtures.py`.

### 6.14 Persistent Range Cache (OPFS), Auth, MVT Picking, DEM Styling & Elevation Grids

```mermaid
flowchart LR
  P["Cesium Provider<br/>(PMTiles / COG / MVT)"] --> RF["RangeFetcher<br/>(headers, signUrl, 1-shot 401/403 retry)"]
  RF -->|"cache hit (ETag match)"| OPFS["OpfsRangeCache<br/>(Origin Private File System .bin)"]
  RF -->|"cache miss -> HTTP 206"| S["Static / Authenticated Origin"]
  S -->|"write-through"| OPFS
```

- **Why OPFS instead of IndexedDB for raw byte ranges (`src/core/opfs-cache.ts`)**: `RangeFetcher` reads raw `Uint8Array` slices (`206 Partial Content`). Storing those slices in IndexedDB incurs structured-clone serialization on every read/write, whereas OPFS (`navigator.storage.getDirectory()`) writes flat binary `.bin` files keyed by SHA-256 hash of `${url}|${start}-${end}|${etag}` (with a 64-bit FNV-1a fallback when `crypto.subtle` is absent). `PMTilesArchive.loadHeaderAndRoot()` passes `skipPersistentCache: true` so archive updates with a new `ETag` never serve stale directories or tiles. Every OPFS error degrades silently to a network fetch.
- **Authenticated Range requests (`src/core/range-fetcher.ts`, `src/core/sharded-source.ts`)**: `RangeAuthOptions` supports dynamic `headers` (sync/async), `signUrl` (presigned S3/R2 URLs), and `onUnauthorized` (called once per request on HTTP `401`/`403` to refresh a token before retrying).
- **Terrain fallback availability & 3D Tiles 1.1 MIME types (`src/cesium/terrain-provider.ts`, `src/sw/pmtiles-sw-router.ts`, `src/cesium/resource-hook.ts`)**: When a terrain archive's `layer.json` omits `available` ranges, `registerFallbackAvailability` populates `TileAvailability` up to `derivedMaximumLevel` (using `layer.json.bounds` when present) so `Cesium.sampleTerrainMostDetailed` still works. Both the Service Worker router and the Mode B resource hook map `.ktx2` (`image/ktx2`), `.spz` (`application/octet-stream`), `.bin` (`application/octet-stream`), and `.gltf` (`model/gltf+json`) cleanly.
- **MVT feature picking (`src/core/mvt-decoder.ts`, `src/cesium/vector-imagery-provider.ts`)**: `PMTilesVectorImageryProvider` caches decoded `MvtLayer[]` arrays by `${level}/${x}/${y}` and reuses them in `pickFeatures(x, y, level, longitude, latitude)` (point-in-polygon ray casting, point-to-segment distance for linestrings, point radius check) so clicking features populates Cesium's `InfoBox` with zero extra network or decode cost.
- **COG DEM `GDAL_METADATA` & Lambertian hillshade (`src/core/cog-decoder.ts`, `src/core/cog-rasterize.ts`)**: `readCogMetadata` parses TIFF tag `42112` (`GDAL_METADATA` XML) for `STATISTICS_MINIMUM` / `STATISTICS_MAXIMUM` so `demRender` works without manual elevation bounds. `composeRasterTile` precomputes per-tile `PreparedDemRender` constants (`prepareDemRender`) once per tile before the 65,536-pixel loop for `colormap` and central-difference `hillshade`. All `ImageBitmap` outputs (`PMTilesImageryProvider`, `CogImageryProvider`, `cog-worker-job.ts`) flip vertically (`imageOrientation: 'flipY'` or row-flip) because WebGL `texImage2D` ignores `UNPACK_FLIP_Y_WEBGL` for `ImageBitmap` sources.
- **Local elevation grid sampling (`src/cesium/elevation-grid.ts`)**: `sampleElevationGrid` fetches each intersecting terrain tile once via `requestTileGeometry` and interpolates heights directly in JS (barycentric for quantized-mesh, bilinear for heightmap) — ideal for feeding [`cesiumjs-open-sensor`](https://github.com/kaktus40/CesiumJs-open-sensor) clipmaps without a WebGL globe readback.
- **Offline precaching, `.subtree` & LBVH sharing (`src/core/precache.ts`, `src/cesium/resource-hook.ts`)**: `precacheBounds` enumerates Web Mercator or Geographic tiles over a bounding box with bounded concurrency to warm `OpfsRangeCache`. Both `PMTilesSwRouter` and `installPMTilesResourceHook` serve 3D Tiles 1.1 `.subtree` files (`application/octet-stream`), and `fetchPMTilesResourceBytes()` exposes cached `.glb`/`.b3dm` `ArrayBuffer`s to external LBVH decoders.
- **Multi-COG routing & FlatGeobuf Range queries (`src/cesium/multi-cog-imagery-provider.ts`, `src/core/fgb-decoder.ts`)**: `MultiCogImageryProvider` routes requests across spatial mosaics (`rectangle` intersection) or temporal dates (`setActiveIndex`). `fgb-decoder.ts` parses FlatGeobuf v3 headers and traverses 40-byte Hilbert R-tree nodes via `RangeFetcher` with zero external dependencies.

Then open `http://127.0.0.1:18081/viewer.html?cog=cog/test_imagery.cog.tif&cogTerrain=cog/test_terrain.cog.tif` — terrain COG at the bottom, imagery draped on the same extent. For a quick no-browser comparison of the comparable Phase 2 modes, run `node examples/step2-cog-smoke.mjs` (after `npm run build`): it serves the same fixtures locally and prints Range-request counts/bytes for single-file imagery vs the three-band composite vs Float32 terrain. `node examples/step3-cog-worker-smoke.mjs` compares worker-vs-direct decoding (byte-identical, same Range traffic) and reports the heightmap payload size.

### 6.10 Real public COGs (tested against the live files)

The synthetic fixtures of §6.9 prove the codec; the following **public, real-world COGs** prove compatibility with data as published by major producers. Both pairs were verified live (metadata parse + tile decode compared pixel-for-pixel against GDAL `/vsicurl/` reads):

| File | Format (main IFD) | Extent | Size |
| :--- | :--- | :--- | :--- |
| Copernicus DEM `..._N48_00_E002_00_DEM.tif` (Paris) | 3600×3600 Float32, DEFLATE (8), predictor 3, 1024px tiles, overviews 1800/900/450, EPSG:4326, no GDAL_NODATA | lon 2–3, lat 48–49 | 46 MB |
| Copernicus DEM `..._N45_00_E006_00_DEM.tif` (Mont Blanc) | same | lon 6–7, lat 45–46 | 42 MB |
| WorldCover `..._N48E000_Map.tif` (Paris) | 36000×36000 uint8 **paletted** (photometric 3, ColorMap), DEFLATE, predictor 1, 1024px tiles, overviews down to 562, EPSG:4326, nodata 0 | lon 0–3, lat 48–51 | 74 MB |
| WorldCover `..._N45E006_Map.tif` (Alps) | same | lon 6–9, lat 45–48 | 106 MB |

Spot checks that passed exactly: Copernicus summit pixel (Mont Blanc, col 3114 / row 604 of the N45E006 tile) = **4772.1 m**, identical to GDAL; WorldCover RGBA at (0,0), (100,100), (500,200), (1000,1000) = ESA palette colours of classes 10/10/30/40, identical to GDAL.

URLs follow predictable patterns (SW-corner coordinates in the name): `https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N{lat}_00_E{lon}_00_DEM/Copernicus_DSM_COG_10_N{lat}_00_E{lon}_00_DEM.tif` (1° tiles) and `https://esa-worldcover.s3.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N{lat}E{lon}_Map.tif` (3° tiles). Full copy-paste demo URLs are in the User Guide §6.

**What the real files forced us to fix**

1. **Metadata beyond the first 8 KiB.** WorldCover's first IFD references a 1296-entry `TileOffsets` array, a 1296-entry `TileByteCounts` array and a 768-entry `ColorMap`, followed by six overview IFDs each carrying their own arrays — far beyond the initial header window, which crashed the old parser (`Offset is outside the bounds of the DataView`). `readCogMetadata` now keeps a small cache of fetched windows and fetches any IFD/tag array on demand with a dedicated Range request (`decodeIfdValues` in `cog-ifd.ts` decodes the fetched slices). Regression test: *"fetches tag arrays located beyond the first 8 KiB window on demand"* (crafted TIFF + fake fetcher, no network).
2. **Paletted imagery.** WorldCover is photometric=3: samples are palette indices. `TiffMetadata.colorMap` / `CogOverview.colorMap` (tag 320, stored per IFD) are now parsed, and `convertTileToRgba` maps index → RGB from the R/G/B uint16 planes. Regression test: *"decodes paletted imagery via the TIFF ColorMap"* against `test_palette.cog.tif`.

**CORS (and why there is no demo proxy).** Both AWS buckets answer browsers with *"CORS is not enabled for this bucket"* (OPTIONS preflight → 403): the files are perfectly readable by curl/GDAL, and by Node.js `fetch`, but browser `fetch()` cross-origin is blocked from *any* origin. Automated tests therefore stay on local fixtures (no network dependency), and the §6.10 verification used GDAL/Node reads rather than browser demos. The demo intentionally ships **no proxy**: `serve-demo.mjs` is a plain static + Range server, and `viewer.html` uses COG URLs exactly as given, so the identical pages run on GitHub Pages. Shipped presets therefore only use CORS-enabled buckets (Sentinel-2's `sentinel-cogs` serves `Access-Control-Allow-Origin: *`) or same-origin files. (An earlier localhost proxy experiment was removed: it broke the static-hosting story and, under tile load, added latency and intermittent 502s.) To view CORS-less COGs in a browser, host a CORS-enabled (or same-origin) copy — the providers simply `fetch()` the URL they are given.

### 6.11 Projected COGs and Sentinel-2 band composites (UTM / 16-bit)

Real satellite COGs (Sentinel-2 L2A) differ from the geographic 8-bit COGs of §6.1-6.10 in three ways, each now handled:

1. **Projected CRS.** `ModelPixelScale`/`ModelTiepoint` are in UTM metres and the CRS is declared only in the GeoKey directory (tag 34735 SHORT + tag 34736 DOUBLE parameters). `readCogMetadata` parses both into `TiffMetadata.crs` via `crsFromGeoKeys` (`cog-projection.ts`): model type 1024, projected EPSG key 3072 (32601-32660 / 32701-32760 map to UTM presets; 3857 to WebMercator), and — for user-defined CRS (32767) — explicit transverse Mercator keys 3074/3079/3080/3081/3082/3091. Unknown projected CRS yield kind `unsupported`, and providers reject them with a clear error instead of treating metres as degrees. `origin.lon/lat`/`pixelScale` keep their names but now carry **native units**. Conversions lon/lat <-> native use the EPSG Guidance Note 7-2 transverse Mercator series (`projectLonLat`/`unprojectToLonLat`, millimetre-accurate inside a UTM zone; unit tests compare against PROJ/GDAL reference points, e.g. (2.35E, 48.85N) -> E 452314.89 / N 5410984.89 in EPSG:32631, and round-trip to <1e-7 degrees). `getCogLonLatBounds` edge-samples the native rectangle for Cesium's `provider.rectangle`; `CogTerrainProvider` refuses non-geographic CRS explicitly (reproject DEMs to EPSG:4326 first).
2. **16-bit samples.** `decodeCogTile` converts unsigned 16-bit chunky RGB/grayscale (predictor 2 undoes differences on `Uint16Array` views in `cog-predictor.ts`). `decodeCogTileSamples` returns raw typed samples (now `Uint8/Int8/Uint16/Int16/Uint32/Int32/Float32/Float64Array`, sub-byte unpacked to `Uint8Array`) with predictor undo, planar de-interleaving and endian-aware conversion in one place (`fetchTypedTileSamples`/`bytesToTypedSamples` in `cog-samples.ts`); `decodeCogTile` builds RGBA on top with an optional `uint16StretchMax` ceiling (default 65535 full range, see `sampleToByte` in `cog-resample.ts`). Planar-separate COGs are de-interleaved plane-major to chunky order (§6.13).
3. **Bands as separate COGs.** `CogImageryProvider` accepts `{redUrl, greenUrl, blueUrl, uint16StretchMax}` ("bands mode") for natural colour from Sentinel-2 B04/B03/B02. Init validates single-band COGs sharing dimensions, origin, pixel size and CRS. Rendering is unified in `cog-rasterizer.ts` for both modes: the provider projects every output pixel WebMercator -> lon/lat -> native metres, selects per-source overviews by native pixel size (`selectOverviewByNativePixelSize`; target resolution derives from the Cesium level: degrees via 156543.03392/2^level/111320, metres with a cos(latitude) factor), streams only overlapping internal tiles through a 96-entry decoded-tile cache (1-pixel margin for bilinear corners), then composeRasterTile resamples: bilinear with no-data corners replaced by the centre value, no-data/outside pixels transparent, palettes nearest-neighbour.

**Live verification (5 Aug 2024, tile 31UDP, 0% cloud, bucket `sentinel-cogs`, CORS `*`):** B04/B03/B02 are 10980x10980 uint16 DEFLATE predictor-2 COGs in EPSG:32631 (98.3/95.5/93.8 MB; TCI.tif 143.9 MB, 8-bit RGB). Our decoder matches GDAL exactly at lon/lat (2.35, 48.65): TCI RGB = 112/71/37 and B04 sample = 1098. (The 2024-08-30 acquisition is 100% cloud — its all-white TCI is the data, not a bug; the `sentinel-2-c1-l2a` collection's TCI conversions were likewise observed blank, hence the classic `sentinel-2-l2a` collection.)

**New fixtures & tests:** `test_imagery16.cog.tif` (16-bit RGB, predictor 2) and `test_s2_{red,green,blue}.cog.tif` (uint16 bands, EPSG:32631, DEFLATE+predictor 2, 10 m pixels, nodata-0 patch) in `examples/COG/`; `tests/cog-projection.test.ts` (TM vs PROJ references, GeoKey parsing incl. double-parameter and unsupported cases, bilinear/stretch helpers) and additions to `tests/cog-decoder.test.ts` (16-bit RGB exact pixels, UTM metadata + uint16 samples exact values, three-band composition incl. nodata transparency, provider bands-mode rectangle from UTM bounds).

### 6.12 Phase 3 — Web Worker decoding

**Worker protocol (`src/core/cog-worker.ts`, entry `src/worker/cog-worker.ts` → `dist/cog-worker.js`).** Providers accept any `CogWorkerDecoderLike` — a single-worker `CogWorkerDecoder` (existing instance, shareable between imagery and terrain) or `cogWorkerUrl` (owned worker), or a multi-worker `CogWorkerPool` (`cogWorkerPoolSize > 1`, least-busy-first routing, metadata send-once **per child**). Jobs are `{id, kind, url, metadata, overview, tileX, tileY}` with `kind` = `metadata` | `samples` | `float32` | `rgba`; `runCogWorkerJob` (worker side, pure and Node-testable) calls `readCogMetadata` / `decodeCogTileSamples` / `decodeCogTileFloat32` with a worker-local `RangeFetcher`, and for `rgba` jobs decodes the overlapping internal tiles through the worker's own `CogTileSampleCache` and runs the per-pixel reprojection/stretch (`composeRasterTile`) entirely worker-side, returning transferable RGBA bytes. Zero-copy handback: when the decoded typed array spans its whole standalone `ArrayBuffer` (the common case) that buffer is transferred directly, with a byte-copy fallback only for views into larger buffers (`sampleFormat`/`bitsPerSample` ride along so the client rebuilds the exact typed array, incl. Int8/16/32 and Float64). Metadata is sent once per URL: the client tracks the exact metadata object already sent (primed by `readMetadata`) and omits it from later tile jobs; the worker caches it in a `WeakMap` keyed by its `RangeFetcher`, refreshing whenever a job carries a newer object. When a worker is configured, **both providers parse metadata in the worker** via `readMetadata` (imagery single + bands, terrain) and either inject a worker tile loader into `CogTileSampleCache` (main-thread compose) or call `composeRgba` (`rgba` jobs — `composeInWorker`, default `true`), with per-tile fallback to local compose on worker failure; without a worker everything stays on the main thread. Errors return as `{ok:false,error}` and reject only their own job. tsup builds the worker as a second IIFE entry next to `pmtiles-sw.js`; the demo passes `?worker=1` (single worker) or `?workerPool=N` (pool) → `new URL('./dist/cog-worker.js', location)` plus `?prefetch=1` for neighbour warming, and GitHub Pages ships it via the existing `cp -r dist/*` step — no server change needed. JPEG/WebP tiles also decode in the worker (it has `createImageBitmap`).

**Worker bitmap compose (IMPROVEMENTS 2.1).** Returning RGBA bytes still left the main thread one round-trip per tile: copy the bytes, wrap them in an `ImageData`, then `createImageBitmap(...)` — all to produce the `ImageBitmap` Cesium actually displays. `CogWorkerDecoder.composeBitmap` (and `CogWorkerPool.composeBitmap`, same least-busy routing) asks the worker to finish that last step itself: an `rgba` job with `preferBitmap: true` draws the composed pixels into an `OffscreenCanvas` (`putImageData`) and replies with `OffscreenCanvas.transferToImageBitmap()`. The `transferToImageBitmap()` call is not optional flair: an `OffscreenCanvas` that already holds a 2D rendering context **cannot be transferred** across a worker boundary (the browser throws a `DataCloneError` — the real-browser validation caught exactly this), whereas the resulting `ImageBitmap` transfers zero-copy. The built-in worker sends the bitmap *and* the usual `data` bytes in one reply (one compose, two transfers): `CogImageryProvider.requestImage` returns the bitmap directly for a cold tile, and feeds the accompanying bytes into its final-RGBA cache, so a revisit still re-wraps cached bytes locally with no new worker job. Concurrent cold requests for the same tile share one in-flight bitmap compose; only the caller that started it returns the bitmap (Cesium may `close()` a bitmap it owns), sharers wrap the bytes. Negotiation is per job, so old worker scripts keep working: a worker without `transferToImageBitmap` replies with bytes only and the client wraps them locally via `createImageBitmap(ImageData)`; with no bitmap path anywhere `composeBitmap` rejects and the provider falls back to the bytes path. Covered by `tests/cog-bitmap-worker.test.ts` (stubbed canvas/bitmap globals, genuine `runCogWorkerJob` in a fake worker) and the `worker composeBitmap (ImageBitmap transfer)` check in `npm run validate:browser`, which compares the transferred bitmap's centre pixel against a bytes compose of the same inputs in a real Chromium worker.

**Persistent IndexedDB cache (IMPROVEMENTS 2.2).** `src/core/cog-idb-cache.ts` adds a second cache level below the in-memory promise LRUs: an async `CogIdbStore` (IndexedDB database `cesium-pmtiles-cog-cache`, store `entries`, keyed `<kind>:<url>[#<level>#<tx>,<ty>]`) holding parsed `TiffMetadata`, decoded `DecodedSamplesTile`s and decoded Float32 height grids. Both COG providers accept `idbCache?: boolean | CogIdbCache | CogIdbCacheOptions` (normalised by `resolveCogIdbCache`): imagery checks it in `readMetadata` and inside `CogTileSampleCache.get`'s producer (an in-memory miss consults IDB before the worker loader/`decodeCogTileSamples`, and freshly decoded tiles are put back); terrain checks it in `readMetadata` and in `decodeHeightTile`'s producer, so a reload performs zero Range requests for warm COGs (asserted in `tests/cog-idb-cache.test.ts` via `RangeFetcher.httpCallCount` on a second provider over the same store). Freshness is twofold: a TTL (`ttlMs`, default 7 days; `<= 0` never expires) bounds staleness, and ETags invalidate eagerly — `readCogMetadata` now records the header response's `ETag` on `TiffMetadata.etag`, tile entries are stored under their metadata's ETag, a read that knows a different current ETag deletes the entry, and `putMetadata` with a changed ETag purges the URL's tiles. Within the TTL no revalidation request is spent, so a replaced file may serve stale tiles until expiry or until its new metadata is seen — the documented trade-off versus an `If-Match` revalidation round-trip per session. Writes prune expired entries, then least-recently-used by `lastUsedAt` (hits refresh it), at `maxEntries` (default 512; `0` disables). Every storage error (quota, private mode, blocked DB) degrades to a miss/no-op via `onError` — the cache can never break a tile request. Without IndexedDB (Node, SSR) the store falls back to process-local memory and `cache.persistent === false`; tests inject `createMemoryCogIdbStore()` or the real adapter over `fake-indexeddb` (devDependency). Worker `rgba` compose jobs decode inside the worker and originally bypassed tile persistence (their metadata still went through `readMetadata`) — closed by follow-up item 3: `CogWorkerComposeParams.returnSamples` makes `runCogWorkerJob` attach *copies* of the internal tiles used by the compose (`CogWorkerRgbaSampleWire[]`, transferred by the worker entry; the worker-side cache keeps its originals), `CogWorkerDecoder.composeRgbaWithSamples`/`composeBitmap` rebuild them as `DecodedSamplesTile`s routed by source index, and the provider stores them via the new `CogTileSampleCache.put` (memory + persistent under the source ETag) — but only when `idbCache` is enabled, so the copy+transfer cost is opt-in with persistence. Symmetrically, `CogTileSampleCache.peek`/`tryLoadSourceTiles` (over the shared `overlappingTileCoords` selection) let the provider compose a fully covered tile locally before any worker job (`tryComposeFromCache` in both the bytes and bitmap paths; the bitmap path re-checks the pending-compose map after the peek await so concurrent creators still coalesce). Tests (`tests/cog-worker-persist.test.ts`): a worker-composed tile persists and a simulated reload — fresh provider, worker and fetchers over the same store — renders identical pixels with zero worker requests and zero HTTP; without `idbCache` the flag is never sent. `dispose()` deliberately does not clear the persistent store. The Chromium validation gained an `IndexedDB persistent cache round-trip` check (real metadata + samples stored, fresh instance reads them back typed, stale ETag misses).

**Persistent OPFS byte-range cache (`src/core/opfs-cache.ts`).** `OpfsRangeCache` implements `PersistentRangeCache` on top of the Origin Private File System (`navigator.storage.getDirectory()`), storing raw `206` range payloads as SHA-256-hashed `.bin` files keyed by `${url}|${start}-${end}|${etag}` (with a 64-bit FNV-1a fallback when `crypto.subtle` is absent). Passing an `OpfsRangeCache` instance as the third argument to `RangeFetcher` intercepts `executeWithRetry` before any HTTP call and persists `206` responses asynchronously (`result.data.slice(0)`), degrading silently to network fetches if OPFS is unavailable or throws.

**Zero-dependency MVT rasterizer (`src/core/mvt-decoder.ts`, `src/cesium/vector-imagery-provider.ts`).** `decodeMvtTile` implements the Protobuf wire format and MVT v2 command-integer geometry decoding (`MoveTo`/`LineTo`/`ClosePath` with zigzag deltas) in pure TypeScript. `PMTilesVectorImageryProvider` fetches `.mvt`/`.pbf` tiles via `ShardedPMTilesSource`, decompresses gzip when needed, and rasterizes polygons, lines, points, and optional `textField` labels onto a 2D `OffscreenCanvas`/`HTMLCanvasElement` for CesiumJS `ImageryLayer`s, importing directly from `src/core/*` modules so `cesium-pmtiles/pmtiles` stays free of COG code.

**Adaptive quality (IMPROVEMENTS 2.3).** `src/core/adaptive-quality.ts` is a pure policy controller: `observe(durationMs)` drops the effective maximum level by 1 above `targetTileMs` (default 1500 ms) and by 2 above `severeTileMs` (default 2 × target), floored at `minimumLevel`; an EWMA of durations is kept for diagnostics. Upgrades are off by default (monotone cap — no resolution oscillation mid-session); with `allowUpgrade`, three consecutive fast loads (`< targetTileMs/3`) regain one level. Both COG providers accept `adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions` (normalised by `resolveAdaptiveQualityController` with their configured `maximumLevel`/`minimumLevel` as defaults): they `measure()` the metadata read (the first Range requests — the roadmap's signal, cached IDB hits excluded) and every uncached tile load (`loadRgbaTile` wrapper / bitmap-compose creator on imagery, `loadTileGeometry` wrapper on terrain; warm-cache hits are not timed). Imagery enforces the cap in `requestImage` by rewriting `(x, y, level)` to the capped ancestor (`x >> shift`) before any cache lookup — Cesium upscales the ancestor bitmap over the requested footprint. Terrain enforces it through the (already pixel-derived) `maximumLevel`: `setInitialMaximumLevel(derived)` becomes the controller ceiling after metadata, `getTileDataAvailable` answers false above the synced cap and `loadTileGeometryNow` returns `undefined`, so Cesium walks up to the parent terrain. The imagery `maximumLevel` property changed from `readonly` to mutable so the cap is observable as it moves. Tests (`tests/adaptive-quality.test.ts`) drive a deterministic fake clock (a fetcher wrapper advancing `now` per fetch) through real fixtures: metadata timing alone caps imagery below the configured maximum and the ancestor cache key proves the rewrite; terrain caps below its derived 8 and refuses level 8. The Chromium validation asserts the wiring end-to-end (observations increment, cap tracks the controller). **PMTiles parity (follow-up item 2):** the same option now exists on `PMTilesImageryProvider`/`PMTilesTerrainProvider` — imported from `core/adaptive-quality` (dependency-free, so the `pmtiles` bundle entry stays COG-free). Imagery measures the archive init (a manifest fetch for shards; a single archive loads its header lazily, so its first tile load is the signal) and each uncached fetch+decode inside the bitmap-cache loader, rewrites above-cap requests to the ancestor before any lookup (floor-division is the quadtree parent in XYZ and TMS alike), and mirrors the cap on its now-mutable `maximumLevel` (never above the configured ceiling, so `allowUpgrade` can regain levels). Terrain gained a `maximumLevel` option (default 22), clamped during init to the deepest `layer.json` availability level and then to the controller cap via `setInitialMaximumLevel`; `getTileDataAvailable`/`requestTileGeometry` refuse above-cap levels. Tests (`tests/pmtiles-adaptive-quality.test.ts`) reuse the in-memory-archive builders: a slow first tile drops imagery 4 → 2 and a deep request returns the very cached ancestor bitmap; terrain drops 10 → 9 from a slow init and refuses level 10.

**Heightmap-only COG terrain.** `CogTerrainProvider` always returns `Cesium.HeightmapTerrainData`. (Performance: a Cesium tile's covering internal DEM tiles decode in parallel through a promise-LRU height cache — `tileCacheMaxEntries`, default 96 — so shared tiles across neighbouring Cesium tiles cost one fetch/decode; rejected decodes evict themselves.) An earlier experimental quantized-mesh encoding (regular-grid and adaptive-TIN builders, `terrainEncoding: 'quantized-mesh'`) was removed: generating conforming quantized meshes on the fly per tile in the browser proved impractical (greedy mesh simplification cost, fragile edge/occlusion invariants) while Cesium's heightmap path needs none of it — Cesium triangulates the regular grid itself in its own workers. The builders (`cog-quantized-terrain.ts`, `cog-tin-terrain.ts`) and the `terrainEncoding`/`quantizedToleranceMeters`/`quantizedMaxVertices` options are gone; pre-tiled quantized-mesh PMTiles terrain (Phase 1, `PMTilesTerrainProvider` + `decodeQuantizedMesh`) is unaffected. The worker-vs-direct heightmap comparison lives in `examples/step3-cog-worker-smoke.mjs`, and `npm run validate:browser` asserts heightmap terrain from Int16 and Float64 DEMs through a real worker.

### 6.13 Reading “all TIFFs”: layouts, byte order, BigTIFF, image codecs

A TIFF is not one format but a family of file *flavours* sharing the tag-directory idea. The decoder generalises along four independent axes (all recorded on `TiffMetadata`/`CogOverview`):

1. **Byte order** — multi-byte numbers are stored either little-endian (`II`, Intel-style: least-significant byte first) or big-endian (`MM`, network-style). Every reader takes the header's endianness; samples are converted value-by-value.
2. **Classic vs. BigTIFF** — classic TIFF (magic 42) uses 32-bit offsets/counts (files < 4 GiB); BigTIFF (magic 43) widens them to 64-bit and uses 20-byte IFD entries with an 8-byte inline slot. `parseTiffHeader` branches once, the rest of the parser is flavour-agnostic.
3. **Block layout** — *tiled* files cut the image into rectangular blocks anywhere in the file; *stripped* files store horizontal bands (full width × `RowsPerStrip`) top-to-bottom. Both reduce to “a list of (offset, byteCount) blocks plus a block width/height” — stripped simply sets block width = image width. Block width and height are independent: non-square blocks (e.g. 16×48, 48×16 — GDAL fixtures `test_tiled_nonsquare_*.tif`, IMPROVEMENTS 2.4) are carried as separate `effTileW`/`effTileL` through `cogTileIndex` (`tilesPerRow` from width only), `CogTileSampleCache.get`, `loadSourceTiles` and the terrain grid math. Edge blocks are stored padded to the full block size, so predictor undo and decompression work on the padded dimensions and `fetchTypedTileSamples.finish` crops the decoded samples to the image remainder afterwards — returned tiles are the internal block size *except at image edges*, matching the `DecodedSamplesTile` contract (a full-image compose over 16×48 and 48×16 fixtures is asserted pixel-exact in `tests/cog-all-tiffs.test.ts`).
4. **Sample arrangement** — *chunky* interleaves channels per pixel (R G B R G B…); *planar-separate* stores one channel plane at a time (all R blocks, then all G, then all B — plane-major file order). Predictor strides and block indices differ accordingly; `cog-samples.ts` fetches per plane and de-interleaves to chunky.

On top of that, **JPEG/WebP-compressed tiles are finished pictures, not byte streams**: they are handed to the browser's own image decoder (`createImageBitmap` on a `Blob`, in page or worker — see `cog-image-codecs.ts`). Two TIFF quirks matter: JPEG tiles may omit their quantization/Huffman tables and reference shared tables in tag 347 (the decoder splices them in: `FFD8 <tables> <tile> FFD9`), and a file whose photometric says “YCbCr” must **not** be colour-converted twice — the browser already returns RGB, so `decodeCogTile` treats image-codec output as RGB/gray. ZSTD goes through `DecompressionStream('zstd')` when the runtime offers it and otherwise fails with a precise message. CCITT fax and LZMA have no browser-native stream decoder; adding a dependency-free fax/LZMA decoder is future work, so today they fail explicitly with a GDAL re-encode recipe instead of returning garbage bytes.

**Automated browser validation** (`examples/browser-validation.mjs`, `npm run validate:browser`): serves the built `dist/` plus fixtures from an ephemeral HTTP-206 server, launches headless Chromium, and drives it over the DevTools Protocol (CDP) WebSocket — no Puppeteer/Playwright dependency. The launch/CDP plumbing is shared by all browser drivers in `examples/lib/cdp.mjs` (`launchChromium`, `CdpClient`, `attachPage`, `waitForValue`, demo-server spawn/poll helpers) — extend that module instead of copy-pasting a new harness. On top of it sit two committed demo-page smoke checks (`npm run smoke:playground`, `npm run smoke:knobs`, both also run in CI after the validation step): `examples/smoke/playground-smoke.mjs` asserts playground v2 form behaviour (PMTiles load, COG/PMTiles exclusivity, localStorage history chips/datalists/clear) and `examples/smoke/viewer-knobs-smoke.mjs` asserts the viewer optimisation knobs (knob badge honesty, IndexedDB creation, PMTiles Mode B reporting, `workerPool=auto` clamping, playground toggle → query plumbing), each against the real demo server in Chromium. The generated page imports the *built* library and real Cesium, then asserts core decode, a real worker (metadata + tiles), JPEG/WebP decoding, `CogImageryProvider.requestImage`, the worker bitmap compose (`composeBitmap`, centre pixel vs bytes compose), heightmap terrain (Int16 and Float64 DEMs) through workers, predictor-3 heights, explicit ZSTD handling, and the IndexedDB persistent-cache round-trip (2.2); the script exits non-zero on any failure. Set `CHROMIUM_PATH` to choose the binary.

**Additional Zero-Dependency Geospatial Utilities**:
- **Orthometric vs. Ellipsoidal Heights (`geoidOffsetMeters`)**: Public DEMs (Copernicus DEM, SRTM, IGN RGE ALTI) store orthometric heights relative to a geoid (e.g. EGM96/EGM2008), whereas CesiumJS expects WGS84 ellipsoidal heights (`H_ellipsoidal = H_orthometric + N`). `CogTerrainProvider` (`src/cesium/cog-terrain-provider.ts`) and `sampleElevationGrid` (`src/cesium/elevation-grid.ts`) accept `geoidOffsetMeters` (constant or `(lon, lat) => N`) applied during heightmap/grid output without mutating cached raw DEM pixels.
- **Two-Band Spectral Indices (`bandMath`)**: `src/core/cog-rasterize.ts` (both main-thread and `src/core/cog-worker-job.ts`) supports normalized difference indices `(A - B) / (A + B)` (`NDVI`, `NDWI`, `NDBI`) over two single-band COGs (`bandAUrl` / `bandBUrl` in `CogImageryProvider`) with palette interpolation and `nodata` transparency.
- **STAC Item Resolution (`src/core/stac.ts`)**: `parseStacItem` and `fromStacItem` inspect STAC Item JSON (`assets.visual`, `eo:bands` `common_name`, `bbox`, `datetime`) to resolve COG URLs without any external STAC client.
- **FlatGeobuf CesiumJS Adapter (`src/cesium/fgb-layer.ts`)**: `loadFgbViewport` and `createFgbViewportLoader` wrap `readFgbHeader` / `queryFgbBounds` (`src/core/fgb-decoder.ts`) to stream intersecting vector features into `Cesium.GeoJsonDataSource` on `camera.moveEnd`.
- **DEM Slope / Aspect / Contour (`src/core/cog-rasterize.ts`)**: reuses the central-difference gradient `(dzdx, dzdy)` from `hillshade` to compute slope steepness (`atan(hypot(dzdx, dzdy))`), compass aspect (`atan2(dzdx, -dzdy)`), and transparent iso-elevation contour crossings.
- **RGB Elevation PMTiles (`src/core/terrain-rgb.ts`, `src/cesium/terrain-provider.ts`)**: decodes Mapbox `Terrain-RGB` and Mapzen/AWS `Terrarium` PNG/WebP tiles exclusively into `Cesium.HeightmapTerrainData` (resampling via `resampleHeightGrid`, never generating `quantized-mesh` on the fly).
- **Ecosystem Bridges (`src/cesium/sensor-bridge.ts`, `src/cesium/layers-manifest.ts`, `src/core/copc.ts`)**: sensor-centered clipmap sampling (`sampleSensorClipmapGrid`), direct 3D Tiles byte/bounds resolution (`createTiles3dByteResolver`, `query3dTilesInBounds`), `layers.json` scene mounting (`loadLayersManifest`), and LAS 1.4 / COPC octree HTTP `Range` traversal (`readCopcHeader`, `queryCopcOctree`).
- **Spatial Cache Pruning (`src/core/hilbert.ts`, `src/core/archive.ts`, `src/core/sharded-source.ts`)**: `tileIdToZxy` decodes 64-bit Hilbert curve `BigInt` tile IDs back to `(z, x, y)` coordinates so `ShardedPMTilesSource.pruneCacheOutsideBounds` can evict distant tiles from `PMTilesArchive`'s Least Recently Used (`LRU`) cache while preserving local neighborhoods and low-zoom overviews (`z <= minZoom`). Exact `memoryBytes` accounting is maintained synchronously per cache key to avoid race conditions with asynchronous promise eviction.
