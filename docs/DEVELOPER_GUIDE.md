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
| [archive.ts](../src/core/archive.ts) | Reads a single `.pmtiles` file (16 KiB initial read, `root_dir`/`leaf_dirs` decoding, bounded 256-entry LRU cache, `412` ETag invalidation). |
| [subtileset-resolver.ts](../src/core/subtileset-resolver.ts) | Resolves 3D Tiles 1.1 `sub/*.json` from **3 sources**: inline `json_metadata.subtilesets`, HTTP Range SQLite (`meta_sqlite` + `createSqlJsHttpvfsAdapter`), or static `sub/*.json` files. |
| [sharded-source.ts](../src/core/sharded-source.ts) | Main entry point: loads `.pmtiles` or `.shards.json`, routes tiles by `x % shard_count`, and handles `yScheme` (`'tms'` vs `'xyz'`). |
| [cog-types.ts](../src/core/cog-types.ts) | COG/TIFF interfaces & constants (`TiffMetadata`, `CogOverview`, compressions, sample formats). |
| [cog-ifd.ts](../src/core/cog-ifd.ts) | TIFF header/IFD parsing primitives (little-endian readers, inline-vs-offset tag values). |
| [cog-decompress.ts](../src/core/cog-decompress.ts) | COG tile decompression: None (1), LZW (5, TIFF variant), Deflate (8) via `DecompressionStream`, PackBits (32773). |
| [cog-predictor.ts](../src/core/cog-predictor.ts) | Undoes TIFF predictors 2 (integer differencing) and 3 (floating-point byte planes). |
| [cog-geo.ts](../src/core/cog-geo.ts) | COG georeferencing (bounds, extent → pixels) and overview-level selection (`selectOverview`). |
| [cog-decoder.ts](../src/core/cog-decoder.ts) | COG orchestration: `readCogMetadata`, `decodeCogTile` (RGBA), `decodeCogTileFloat32` (heights). See §6. |

### Layer 2: CesiumJS Integration (`src/sw/` & `src/cesium/`)

- **Mode A — Service Worker ([pmtiles-sw.ts](../src/sw/pmtiles-sw.ts))** *(Recommended)*:
  Intercepts `/__pmtiles__/<alias>/...` and returns standard HTTP responses (`200` or `404` when missing). Bundled as a standalone **IIFE** (`dist/pmtiles-sw.js`) for full cross-browser compatibility (including Firefox).
- **Mode B — Direct Providers (`src/cesium/`)** *(When Service Workers are unavailable, e.g., non-HTTPS or Private Browsing)*:
  - [imagery-provider.ts](../src/cesium/imagery-provider.ts): `PMTilesImageryProvider` (`createImageBitmap`).
  - [terrain-provider.ts](../src/cesium/terrain-provider.ts) & [quantized-mesh.ts](../src/cesium/quantized-mesh.ts): `PMTilesTerrainProvider` with built-in `quantized-mesh-1.0` binary decoder (`decodeQuantizedMesh`).
  - [resource-hook.ts](../src/cesium/resource-hook.ts): `installPMTilesResourceHook` for `pmtiles://<alias>/...` URLs.
  - [building-style.ts](../src/cesium/building-style.ts): `createBuildingStyleShader(...)` — builds a `Cesium3DTileStyle` (height gradient, `COLOR_0` metadata) + a `CustomShader` that blends draped imagery over vertex colors. Exposes `setDrapeAlpha()` and `setDrapingEnabled()`.
  - [offline-viewer.ts](../src/cesium/offline-viewer.ts): `createOfflineViewer(...)` — builds a Cesium `Viewer` configured for fully local/air-gapped operation (no ion token, no default basemap, no external geocoder).
  - [cog-imagery-provider.ts](../src/cesium/cog-imagery-provider.ts): `CogImageryProvider` — streams 8-bit imagery directly from a COG (Range + overviews). See §6.
  - [cog-terrain-provider.ts](../src/cesium/cog-terrain-provider.ts): `CogTerrainProvider` — streams Float32 DEM heights from a COG into `HeightmapTerrainData`. See §6.4.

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
```

### Generated Files (`dist/`) & GitHub Actions CI
`npm run build` (via `tsup`) generates:
- `dist/index.js` + `dist/index.d.ts` (full API)
- `dist/core/index.js` + `dist/core/index.d.ts` (DOM-free core)
- `dist/cesium/index.js` + `dist/cesium/index.d.ts` (direct providers)
- `dist/pmtiles-sw.js` (standalone IIFE Service Worker)

The [ci.yml](../.github/workflows/ci.yml) workflow automatically runs these checks and uploads `dist/` as a downloadable GitHub Actions artifact (`cesium-pmtiles-dist`), while [release.yml](../.github/workflows/release.yml) creates a GitHub Release (and publishes to npm when `NPM_TOKEN` is configured) on `v*` tags.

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

- **`CogImageryProvider`** (`src/cesium/cog-imagery-provider.ts`) — 8-bit RGB/grayscale COGs → `ImageBitmap` tiles.
- **`CogTerrainProvider`** (`src/cesium/cog-terrain-provider.ts`) — single-band Float32 DEM COGs → `HeightmapTerrainData`.

Both work in Mode B (direct providers, no Service Worker) and in workers.

### 6.3 How the internal decoder works

The code is split by responsibility under `src/core/` (pure TypeScript, no DOM/CesiumJS):

| Module | Role |
| :--- | :--- |
| `cog-ifd.ts` | TIFF header + IFD parsing (little-endian readers, inline vs. offset tag values). |
| `cog-decompress.ts` | Tile block decompression: None (1), Deflate (8) via `DecompressionStream`, PackBits (32773). |
| `cog-predictor.ts` | Undo TIFF predictors (2 = integer differencing, 3 = floating-point). |
| `cog-geo.ts` | Georeferencing math (bounds, extent → pixels) + overview selection. |
| `cog-decoder.ts` | Orchestration: `readCogMetadata` (fetches IFDs/tag arrays beyond the initial 8 KiB window on demand, incl. GeoKeys -> `metadata.crs`), `decodeCogTile` (RGBA, incl. palette/16-bit), `decodeCogTileFloat32` (heights). |
| `cog-samples.ts` | Typed-sample tile fetching (`decodeCogTileSamples`, predictor undo at sample width) + samples->RGBA conversion. |
| `cog-projection.ts` | GeoKey parsing and lon/lat <-> native CRS math (UTM/transverse Mercator series, EPSG:3857). |
| `cog-resample.ts` | Bilinear sampling + 16-bit stretch helpers (pure, unit-tested). |
| `../cesium/cog-rasterizer.ts` | Per-pixel reprojection rendering: decoded-tile cache, bbox tile loading, RGBA composition for single/bands modes. |
| `cog-types.ts` | Shared interfaces (`TiffMetadata`, `CogOverview`, `DecodedTile`, `DecodedFloatTile`). |

**Step 1 — TIFF header (8 bytes).** Byte order (`II` = little-endian; big-endian `MM` is rejected), magic `42`, offset of the first IFD.

**Step 2 — IFDs.** Each IFD is a directory of 12-byte entries (tag, type, count, value-or-offset). Values totalling ≤ 4 bytes are stored *inline* in the entry; larger arrays (tile offsets…) live at the file offset given by the entry. GDAL COGs chain reduced-resolution IFDs through the *next-IFD pointer* (overview IFDs carry tag 254 = 1); `readCogMetadata` walks that chain into `metadata.overviews`.

**Step 3 — Locate internal tiles.** Tiled TIFF tags: **322** (TileWidth), **323** (TileLength), **324** (TileOffsets), **325** (TileByteCounts). (Not 330–333 — those are a common mix-up with another TIFF variant.)

**Step 4 — Fetch, decompress, un-predict, convert.** For each Cesium tile, the provider computes which internal tiles overlap, fetches only those byte ranges, decompresses, undoes the predictor, then converts to RGBA bytes (imagery) or Float32 heights (terrain).

**Predictors (tag 317)** — smooth data compresses better as *differences*:
- **1 = none**: samples stored directly.
- **2 = horizontal differencing** (integers): each sample stores `value − previous sample`; decoding is a per-row cumulative sum with stride = samples-per-pixel.
- **3 = floating-point predictor** (Float32 DEMs): each row's floats are split into 4 byte *planes* (all most-significant bytes first, then the next plane, …), the planes are concatenated and differenced as one byte stream. Decoding = cumulative-sum the row, then scatter planes back into little-endian floats. Verified byte-for-byte against GDAL files generated with `-co PREDICTOR=3` (see `tests/cog-decoder.test.ts`).

**Overview selection** (`selectOverview` in `cog-geo.ts`): given a desired pixel width across the whole image, pick the *coarsest* resolution (full or overview) that still meets it — never under-samples, never wastefully fetches full resolution when zoomed out. Example (full = 1024, overviews = [512, 256]): desired 800 → full; 300 → 512; 100 → 256.

### 6.4 The terrain path (Float32 DEM → Cesium heightmap)

`CogTerrainProvider` works in Cesium's `GeographicTilingScheme` (like `PMTilesTerrainProvider`):

1. `init()` validates single-band Float32 + EPSG:4326 georeferencing (tags 33550/33922), then registers `TileAvailability` for every tile intersecting the COG extent, up to a max level derived from the COG pixel size.
2. `requestTileGeometry(x, y, level)` maps the Cesium tile rectangle to COG pixels (`cogExtentToPixels`), picks the overview matching the zoom, stitches the covering internal Float32 tiles into a local grid, and bilinearly resamples onto a 65×65 (configurable) grid.
3. It returns `Cesium.HeightmapTerrainData`. Cesium's heightmap convention (verified in its `createVerticesFromHeightmap` worker: `latitude = north − granularityY * row`) is *row 0 = north edge, rows southward* — identical to COG pixel order, so no flip is needed.
4. No-data samples (GDAL_NODATA tag 42113, or NaN) are excluded from bilinear weights (renormalised); fully missing samples fall back to the tile minimum height, so partial DEM coverage degrades to a flat skirt instead of spikes.

### 6.5 Support matrix (current)

| Capability | Status |
| :--- | :--- |
| Compression: None (1), LZW (5), Deflate (8), PackBits (32773) | ✅ Supported (Deflate via `DecompressionStream`) |
| Compression: LZW (5, GDAL COG default) | ✅ Supported (TIFF variant, MSB-first) |
| Predictor 1 (none) / 2 (integers) / 3 (Float32) | ✅ Supported (3: single-band Float32) |
| Imagery: 8-bit RGB / grayscale | ✅ `CogImageryProvider` |
| Imagery: 8-bit paletted (ColorMap tag 320) | ✅ Palette lookup in `convertTileToRgba` (e.g. ESA WorldCover) |
| Terrain: Float32 single-band DEM | ✅ `CogTerrainProvider` |
| 16-bit samples | ❌ Not yet |
| Overviews (IFD chain) + per-zoom selection | ✅ Supported |
| Georeferencing | ✅ EPSG:4326 via tags 33550/33922 (exact); linear fallback for imagery |
| Byte order | Little-endian (`II`) only |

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

// Terrain DEM COG (single-band Float32)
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

### 6.8b Demo page organization: two phases, one viewer

The demo pages under `examples/cesium-demo/` follow the project's two phases strictly, so a reader never has to guess which technology a link exercises:

| Page | Phase | Content |
| :--- | :--- | :--- |
| `index.html` | — (entry point) | Presentation index: two phase cards in reading order + an "advanced" viewer card listing the query parameters. Also forwards legacy `/?cog=…` bookmarks to `viewer.html`. |
| `paris.html` | **Phase 1** | Paris PMTiles only: the bundled dataset in Service Worker mode (Mode A, default), direct-provider mode (Mode B, `?sw=off` — the viewer skips SW registration when forced), and buildings appearance presets (`?buildingsMode=drape\|solid\|off`). No COG links. |
| `cog.html` | **Phase 2** | COG streaming only, fetched directly by the browser (no proxy anywhere): Sentinel-2 satellite imagery (UTM, bands or TCI, from its CORS-enabled bucket) and synthetic fixtures (same-origin). The Paris-area Sentinel tile sits here — labelled a COG example — because phase follows the *format*, not the geography. No PMTiles links. Remote Copernicus/WorldCover pairs are deliberately absent: their buckets disable CORS and this demo ships no proxy, so they could not work on GitHub Pages (§6.10 keeps them as GDAL-verification records only). |
| `viewer.html` | shared | The single Cesium viewer. No parameters = Phase 1 (Paris PMTiles). Any `?cog*=` parameter = Phase 2 (ellipsoid terrain unless `?cogTerrain=` supplies a DEM; buildings controls hidden). The HUD badge ("PHASE 1 · PARIS PMTILES" blue / "PHASE 2 · COG STREAMING" green) reflects the parameters, and the HUD links follow the same order everywhere: Demo index → Phase 1 → Phase 2. |

The rule when adding examples: PMTiles datasets and modes go on `paris.html`, COG datasets go on `cog.html`, and `index.html` only gains a line if a *phase-level* concept is added. GitHub Pages (`.github/workflows/pages.yml`) publishes the same four pages side by side.

### 6.9 Testing with the included files

Six synthetic COGs (same San Francisco extent, so imagery drapes on terrain) live in `examples/COG/`:

| File | Content | Notes |
| :--- | :--- | :--- |
| `test_imagery.cog.tif` | RGB 8-bit imagery, 1024×1024 | DEFLATE, 256 px tiles, overviews 512/256 |
| `test_terrain.cog.tif` | Float32 DEM, 1024×1024 | DEFLATE, predictor 1 |
| `test_terrain_fp.cog.tif` | Float32 DEM, 1024×1024 | DEFLATE, predictor 3 (GDAL default for floats) |
| `test_imagery_lzw.cog.tif` | RGB 8-bit imagery, 1024×1024 | LZW (GDAL default), predictor 2 |
| `test_terrain_lzw.cog.tif` | Float32 DEM, 1024×1024 | LZW, predictor 3 |
| `test_palette.cog.tif` | Paletted 8-bit, 512×512 | ColorMap tag 320, DEFLATE |
| `test_imagery16.cog.tif` | RGB 16-bit imagery, small tile | DEFLATE, predictor 2 |
| `test_s2_{red,green,blue}.cog.tif` | uint16 single-band, 512×512 | Sentinel-2-shaped UTM EPSG:32631 fixtures for band composition |

```bash
PORT=18081 node examples/cesium-demo/serve-demo.mjs --cog-dir ./examples/COG
curl -s -o /dev/null -w "%{http_code}\n" -H "Range: bytes=0-1023" \
  http://127.0.0.1:18081/cog/test_terrain.cog.tif   # expect 206
```

Then open `http://127.0.0.1:18081/viewer.html?cog=cog/test_imagery.cog.tif&cogTerrain=cog/test_terrain.cog.tif` — terrain COG at the bottom, imagery draped on the same extent. Automated coverage: `tests/cog-decoder.test.ts` (metadata, Deflate, predictors 1 & 3, overview selection, error cases) runs against these very files over a real HTTP 206 server. For a quick no-browser comparison of the comparable Phase 2 modes, run `node examples/step2-cog-smoke.mjs` (after `npm run build`): it serves the same fixtures locally and prints Range-request counts/bytes for single-file imagery vs the three-band composite vs Float32 terrain.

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
2. **16-bit samples.** `decodeCogTile` now converts unsigned 16-bit chunky RGB/grayscale (predictor 2 already undid differences on `Uint16Array` views in `cog-predictor.ts`; the caller previously forced 8 bits). The new `decodeCogTileSamples` returns raw typed samples (`Uint8Array`/`Uint16Array`/`Float32Array`) with predictor undo and layout conversion in one place (`fetchTypedTileSamples`/`bytesToTypedSamples` in `cog-samples.ts`); `decodeCogTile` builds RGBA on top with an optional `uint16StretchMax` ceiling (default 65535 full range, see `sampleToByte` in `cog-resample.ts`). Separate-planar COGs are rejected with an explanation (GDAL COGs are chunky).
3. **Bands as separate COGs.** `CogImageryProvider` accepts `{redUrl, greenUrl, blueUrl, uint16StretchMax}` ("bands mode") for natural colour from Sentinel-2 B04/B03/B02. Init validates single-band COGs sharing dimensions, origin, pixel size and CRS. Rendering is unified in `cog-rasterizer.ts` for both modes: the provider projects every output pixel WebMercator -> lon/lat -> native metres, selects per-source overviews by native pixel size (`selectOverviewByNativePixelSize`; target resolution derives from the Cesium level: degrees via 156543.03392/2^level/111320, metres with a cos(latitude) factor), streams only overlapping internal tiles through a 96-entry decoded-tile cache (1-pixel margin for bilinear corners), then composeRasterTile resamples: bilinear with no-data corners replaced by the centre value, no-data/outside pixels transparent, palettes nearest-neighbour.

**Live verification (5 Aug 2024, tile 31UDP, 0% cloud, bucket `sentinel-cogs`, CORS `*`):** B04/B03/B02 are 10980x10980 uint16 DEFLATE predictor-2 COGs in EPSG:32631 (98.3/95.5/93.8 MB; TCI.tif 143.9 MB, 8-bit RGB). Our decoder matches GDAL exactly at lon/lat (2.35, 48.65): TCI RGB = 112/71/37 and B04 sample = 1098. (The 2024-08-30 acquisition is 100% cloud — its all-white TCI is the data, not a bug; the `sentinel-2-c1-l2a` collection's TCI conversions were likewise observed blank, hence the classic `sentinel-2-l2a` collection.)

**New fixtures & tests:** `test_imagery16.cog.tif` (16-bit RGB, predictor 2) and `test_s2_{red,green,blue}.cog.tif` (uint16 bands, EPSG:32631, DEFLATE+predictor 2, 10 m pixels, nodata-0 patch) in `examples/COG/`; `tests/cog-projection.test.ts` (TM vs PROJ references, GeoKey parsing incl. double-parameter and unsupported cases, bilinear/stretch helpers) and additions to `tests/cog-decoder.test.ts` (16-bit RGB exact pixels, UTM metadata + uint16 samples exact values, three-band composition incl. nodata transparency, provider bands-mode rectangle from UTM bounds).
