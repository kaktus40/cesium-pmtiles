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

### Layer 2: CesiumJS Integration (`src/sw/` & `src/cesium/`)

- **Mode A — Service Worker ([pmtiles-sw.ts](../src/sw/pmtiles-sw.ts))** *(Recommended)*:
  Intercepts `/__pmtiles__/<alias>/...` and returns standard HTTP responses (`200` or `404` when missing). Bundled as a standalone **IIFE** (`dist/pmtiles-sw.js`) for full cross-browser compatibility (including Firefox).
- **Mode B — Direct Providers (`src/cesium/`)** *(When Service Workers are unavailable, e.g., non-HTTPS or Private Browsing)*:
  - [imagery-provider.ts](../src/cesium/imagery-provider.ts): `PMTilesImageryProvider` (`createImageBitmap`).
  - [terrain-provider.ts](../src/cesium/terrain-provider.ts) & [quantized-mesh.ts](../src/cesium/quantized-mesh.ts): `PMTilesTerrainProvider` with built-in `quantized-mesh-1.0` binary decoder (`decodeQuantizedMesh`).
  - [resource-hook.ts](../src/cesium/resource-hook.ts): `installPMTilesResourceHook` for `pmtiles://<alias>/...` URLs.
  - [building-style.ts](../src/cesium/building-style.ts): `createBuildingStyleShader(...)` — builds a `Cesium3DTileStyle` (height gradient, `COLOR_0` metadata) + a `CustomShader` that blends draped imagery over vertex colors. Exposes `setDrapeAlpha()` and `setDrapingEnabled()`.
  - [offline-viewer.ts](../src/cesium/offline-viewer.ts): `createOfflineViewer(...)` — builds a Cesium `Viewer` configured for fully local/air-gapped operation (no ion token, no default basemap, no external geocoder).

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

### 6. New Helpers: Offline Viewer & Building Style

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
