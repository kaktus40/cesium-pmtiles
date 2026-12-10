#!/usr/bin/env python3
"""Convert the local Paris source rasters into COG examples (examples/paris-cog/).

Source data (NOT tracked in git — keep the ``à convertir/`` folder local):
  * IGN orthophotos 2021 (BD ORTHO), 0.15 m JPEG 2000 tiles in Lambert-93
    (EPSG:2154), copied into ``à convertir/jp2/``.
  * IGN RGE ALTI 1 m DEM, Float32 GeoTIFF tiles in Lambert-93 (EPSG:2154),
    copied into ``à convertir/RGEALTI_2-0_1M_TIF_LAMB93-IGN69_D075_2020-07-30/``.

Outputs (tracked in git, but deliberately excluded from the GitHub Pages site —
see .github/workflows/pages.yml — because of their size):
  * examples/paris-cog/paris-ortho-2021.cog.tif — EPSG:4326, JPEG COG
  * examples/paris-cog/paris-dem.cog.tif        — EPSG:4326, Float32 Deflate COG

Why EPSG:4326 and downsampled? Our COG reader supports EPSG:4326 terrain and
EPSG:4326 / transverse-Mercator / EPSG:3857 imagery — NOT Lambert-93 — so both
products are reprojected. The full-resolution mosaics (0.15 m orthophoto over
21x12 km, 1 m DEM over 19x11 km) would each be several hundred MB, above
GitHub's 100 MB per-file limit, so the defaults resample to ~1.5 m imagery
and ~3 m terrain while staying far below that limit.

Requires GDAL (>= 3.8) with the COG and JP2OpenJPEG drivers:

    python3 examples/convert-paris-cogs.py            # both products
    python3 examples/convert-paris-cogs.py --only dem # terrain only
    python3 examples/convert-paris-cogs.py --img-res 2 --dem-res 5
"""

import argparse
import glob
import math
import os
import sys
import tempfile

from osgeo import gdal

gdal.UseExceptions()

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JP2_DIR = os.path.join(REPO_ROOT, "à convertir", "jp2")
DEM_DIR = os.path.join(
    REPO_ROOT,
    "à convertir",
    "RGEALTI_2-0_1M_TIF_LAMB93-IGN69_D075_2020-07-30",
)
OUT_DIR = os.path.join(REPO_ROOT, "examples", "paris-cog")
CENTER_LAT_DEG = 48.85  # Paris — converts a metric resolution to degrees below.
GITHUB_FILE_LIMIT_MB = 100


def degrees_for_meters(res_m):
    """(xRes, yRes) in degrees for an approx. metric resolution at Paris latitude."""
    lat_res = res_m / 111320.0
    lon_res = lat_res / math.cos(math.radians(CENTER_LAT_DEG))
    return lon_res, lat_res


def build_vrt(name, files):
    """Build a throwaway mosaic VRT over `files` in a temp directory."""
    path = os.path.join(tempfile.mkdtemp(prefix="paris-cog-"), name)
    print(f"Building mosaic VRT from {len(files)} tiles -> {path}")
    gdal.BuildVRT(path, files)
    return path


def report(path):
    size_mb = os.path.getsize(path) / 1e6
    ds = gdal.Open(path)
    gt = ds.GetGeoTransform()
    print(
        f"Wrote {path}\n"
        f"  {size_mb:.1f} MB, {ds.RasterXSize}x{ds.RasterYSize} px, "
        f"{ds.RasterCount} band(s), "
        f"approx pixel size {abs(gt[1]) * 111320 * math.cos(math.radians(CENTER_LAT_DEG)):.2f} m (E-W) "
        f"x {abs(gt[5]) * 111320:.2f} m (N-S)"
    )
    if size_mb > GITHUB_FILE_LIMIT_MB:
        print(
            f"  WARNING: above GitHub's {GITHUB_FILE_LIMIT_MB} MB per-file limit — "
            "increase the resolution target (e.g. --img-res 2 / --dem-res 5) and re-run."
        )
    ds = None


def convert_dem(res_m):
    files = sorted(glob.glob(os.path.join(DEM_DIR, "*.tif")))
    if not files:
        raise SystemExit(f"No DEM tiles found in {DEM_DIR}")
    vrt = build_vrt("paris-dem.vrt", files)
    x_res, y_res = degrees_for_meters(res_m)
    out = os.path.join(OUT_DIR, "paris-dem.cog.tif")
    print(f"Warping DEM to EPSG:4326 at ~{res_m} m -> {out}")
    gdal.Warp(
        out,
        vrt,
        dstSRS="EPSG:4326",
        xRes=x_res,
        yRes=y_res,
        resampleAlg=gdal.GRA_Bilinear,
        srcNodata=-99999,
        dstNodata=-99999,
        format="COG",
        creationOptions=[
            "COMPRESS=DEFLATE",
            "PREDICTOR=3",
            "BLOCKSIZE=512",
            "OVERVIEWS=AUTO",
            "NUM_THREADS=ALL_CPUS",
        ],
    )
    report(out)


def convert_imagery(res_m, quality):
    files = sorted(glob.glob(os.path.join(JP2_DIR, "*.jp2")))
    if not files:
        raise SystemExit(f"No JP2 tiles found in {JP2_DIR}")
    vrt = build_vrt("paris-ortho.vrt", files)
    x_res, y_res = degrees_for_meters(res_m)
    out = os.path.join(OUT_DIR, "paris-ortho-2021.cog.tif")
    print(f"Warping orthophoto to EPSG:4326 at ~{res_m} m (JPEG Q{quality}) -> {out}")
    # GRA_Average: proper area averaging for the ~10x downsample from 0.15 m.
    gdal.Warp(
        out,
        vrt,
        dstSRS="EPSG:4326",
        xRes=x_res,
        yRes=y_res,
        resampleAlg=gdal.GRA_Average,
        format="COG",
        creationOptions=[
            "COMPRESS=JPEG",
            f"QUALITY={quality}",
            "BLOCKSIZE=512",
            "OVERVIEWS=AUTO",
            "NUM_THREADS=ALL_CPUS",
        ],
    )
    report(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--only", choices=["dem", "imagery"], help="Convert only one product.")
    parser.add_argument("--dem-res", type=float, default=3.0, help="DEM target resolution in metres (default 3).")
    parser.add_argument("--img-res", type=float, default=1.5, help="Imagery target resolution in metres (default 1.5).")
    parser.add_argument("--quality", type=int, default=90, help="JPEG quality for imagery (default 90).")
    args = parser.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    if args.only in (None, "dem"):
        convert_dem(args.dem_res)
    if args.only in (None, "imagery"):
        convert_imagery(args.img_res, args.quality)
    return 0


if __name__ == "__main__":
    sys.exit(main())
