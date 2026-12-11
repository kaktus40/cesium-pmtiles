# Paris COG example (real IGN data — GitHub repository and GitHub Pages)

Two real-world Paris rasters converted to Cloud Optimized GeoTIFFs that this
library streams directly in CesiumJS by HTTP `Range` — no server-side tiling,
no tileserver:

| File | Source | CRS | Content | Size |
| :--- | :--- | :--- | :--- | :--- |
| `paris-ortho-2021.cog.tif` | IGN BD ORTHO 2021 (328 JPEG 2000 tiles, 0.15 m, Lambert-93/EPSG:2154) | EPSG:4326 | 3-band Byte RGB, JPEG tiles (512×512), ~1.5 m, 14 044×8 125 px + 5 overview levels | ~48 MB |
| `paris-dem.cog.tif` | IGN RGE ALTI 1 m (138 Float32 tiles, Lambert-93/EPSG:2154) | EPSG:4326 | 1-band Float32, Deflate + predictor 3 (512×512), ~3 m, 6 353×3 723 px + 4 overview levels, nodata −99999 | ~48 MB |

Coverage (orthophoto): 2.198°E–2.486°E, 48.806°N–48.915°N (21×12 km, central
Paris and inner suburbs). The DEM covers 19×11 km of the same area.

## On GitHub Pages

This example **is** published on GitHub Pages, at `/paris-cog/` next to the
demo index. The budget works out: each COG is ~48 MB (comfortably under
GitHub's 100 MB per-file limit), and the whole site — Phase 1's 726 MB Paris
PMTiles dataset plus these ~91 MB of COGs plus the Cesium assets and
fixtures — is ~840 MB, still under the 1 GiB Pages limit. The workflow
(`.github/workflows/pages.yml`) copies `index.html` and the two COGs
explicitly. Because streaming only transfers the byte ranges Cesium asks
for, page load does not download the 48 MB files wholesale — DevTools →
Network shows 206 responses only. (This README itself is repo-only; the
workflow does not copy it.)

## Why EPSG:4326 and downsampled (~1.5 m / ~3 m)?

- Our reader supports EPSG:4326 terrain and EPSG:4326 / transverse-Mercator /
  EPSG:3857 imagery — **not Lambert-93 (EPSG:2154)** — so both products are
  reprojected to EPSG:4326 during conversion.
- At native resolution the mosaics would be 140 000×80 000 px imagery and
  19 000×11 000 px Float32 terrain — several hundred MB each, rejected by
  GitHub. The chosen resolutions keep each COG ≈48 MB with overviews, while
  remaining far sharper than anything Cesium shows at globe-viewing zoom.
  Cesium's own per-tile resampling (256 px imagery tiles, 65×65 heightmap
  grids) means little visible quality is lost.

## Run it

```bash
npm install
npm run build
node examples/cesium-demo/serve-demo.mjs   # Range (206) server, port 18081
# → http://127.0.0.1:18081/paris-cog/
```

The page (`index.html`, served by the demo server) drapes the orthophoto on
the DEM terrain. Options via query string or the on-page controls:

- `?worker=0` — decode on the main thread instead of in `dist/cog-worker.js`
  (worker is the default; metadata parsing included). Terrain is always
  served as a Cesium heightmap.

Notes: the imagery COG uses JPEG-compressed tiles, decoded by the browser's
`createImageBitmap` (main thread or worker) — so imagery works in browsers,
while Node.js decoding of that file fails with an explicit `createImageBitmap`
message by design. The DEM COG (Deflate/predictor 3) decodes everywhere.

## Regenerate from the source rasters

The original IGN rasters (≈1.4 GB of JP2/TIF tiles in Lambert-93) are **not**
in git — keep them in a local `à convertir/` folder at the repository root
(git-ignored). With GDAL ≥ 3.8 (COG + JP2OpenJPEG drivers):

```bash
python3 examples/convert-paris-cogs.py            # both products (~1.5 m / ~3 m)
python3 examples/convert-paris-cogs.py --only dem # terrain only
python3 examples/convert-paris-cogs.py --img-res 2 --dem-res 5  # smaller files
```

The script mosaics the tiles (`gdalbuildvrt`), reprojects to EPSG:4326
(`gdal.Warp`, average resampling for the 10× imagery downsample, bilinear for
the DEM), and writes COGs (JPEG Q90 imagery; Deflate + predictor 3 Float32
DEM), warning if a product would exceed GitHub's 100 MB per-file limit.

## Verified with this library

- `readCogMetadata` parses both files (tiled 512, correct compression /
  predictor / EPSG:4326 GeoKeys / overview chains).
- DEM centre tile decodes to Paris heights (27–46 m at the centre tile;
  26–110 m on the central provider tile including Montmartre).
- Imagery JPEG tiles decode in Chromium (headless) on the main thread and in
  the Web Worker; `CogImageryProvider.requestImage` and
  `CogTerrainProvider.requestTileGeometry` return real pixels/heights over
  HTTP 206.

Source data © IGN — BD ORTHO® and RGE ALTI®, distributed under the Licence
Ouverte (Open Licence). This folder contains derived EPSG:4326 COGs.
