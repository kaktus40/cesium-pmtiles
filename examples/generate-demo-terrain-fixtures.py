#!/usr/bin/env python3
"""Generate the Int16/Float64 DEM conversions used by the Phase 2 demo tabs.

Run (dev only, needs GDAL + numpy):
    python3 examples/generate-demo-terrain-fixtures.py

Why these files exist (and why the 64x64 unit-test fixtures are NOT used for
display): `test_terrain_int16.tif` / `test_terrain_float64.tif` (see
`generate-tiff-fixtures.py`) are 64x64 closed-form *ramps* stretched over
lon/lat 0..64 degrees. They are perfect for asserting exact decoded values
in `tests/cog-all-tiffs.test.ts`, but as a *visual* Cesium terrain demo a
linear ramp over ~7 000 km is a featureless tilted plane: from a
hemisphere-wide camera the relief (hundreds of metres, even x8 exaggerated)
is several orders of magnitude below visibility, so the viewer shows only
the empty blue globe.

These demo conversions instead re-encode `test_terrain.cog.tif` — the
1024x1024 Float32 sine-wave DEM over the San Francisco fixture extent
(lon -122.60..-120.55, lat 35.85..37.90, heights -300..+500 m) — as Int16
and Float64 COGs with the identical geotransform. Draped with
`test_imagery.cog.tif` they render pixel-for-pixel like the "Synthetic
fixtures" tab, which proves the point of the tabs: only the *sample
encoding* differs, the heights (and therefore the picture) are the same.
Int16 heights are rounded to the nearest metre (max error 0.5 m); Float64
is exact.
"""
import os

from osgeo import gdal

gdal.UseExceptions()
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "COG")
SRC = os.path.join(OUT, "test_terrain.cog.tif")


def convert(out_name, output_type, predictor):
    out_path = os.path.join(OUT, out_name)
    gdal.Translate(
        out_path,
        SRC,
        format="COG",
        outputType=output_type,
        creationOptions=[
            "BLOCKSIZE=256",
            "COMPRESS=DEFLATE",
            f"PREDICTOR={predictor}",
            "OVERVIEW_RESAMPLING=AVERAGE",
        ],
    )
    print("wrote", out_path)


def main():
    if not os.path.exists(SRC):
        raise SystemExit(f"source fixture missing: {SRC} (see docs/DEVELOPER_GUIDE.md fixture table)")
    convert("test_terrain_int16_demo.cog.tif", gdal.GDT_Int16, 2)
    convert("test_terrain_float64_demo.cog.tif", gdal.GDT_Float64, 3)
    # GDAL may drop a PAM .aux.xml sidecar next to the new files; the demo
    # ships bare COGs, so remove any sidecars this script created.
    for name in os.listdir(OUT):
        if name.endswith(".cog.tif.aux.xml"):
            os.remove(os.path.join(OUT, name))
            print("removed sidecar", name)
    print("done: demo DEM fixtures in", OUT)


if __name__ == "__main__":
    main()
