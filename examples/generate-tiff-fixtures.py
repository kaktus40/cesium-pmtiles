#!/usr/bin/env python3
"""Generate the small GDAL TIFF fixtures used by tests/cog-all-tiffs.test.ts.

Run (dev only, needs GDAL + numpy):
    python3 examples/generate-tiff-fixtures.py

Check-only mode (no GDAL/numpy needed; used by CI, IMPROVEMENTS 4.3):
    python3 examples/generate-tiff-fixtures.py --check
exits non-zero listing any JOB_SPECS fixture missing from examples/COG/.

Every fixture is 64x64, georeferenced EPSG:4326 with a 1-degree pixel and
origin (0, 64), so pixel (x, y) maps to native (-0.5+x+0.5 ...) trivially.
Pixel values follow the closed formulas in `sources()` below; tests assert
those exact values (lossy JPEG excepted), so changing a formula requires
updating the tests.
"""
import os
import sys

# numpy / GDAL are imported lazily inside main() so that `--check` works on
# machines without them (e.g. the CI fixture-presence step).
np = None
gdal = None
osr = None
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "COG")
W = H = 64

# (fixture filename, key into the source paths built by main(), GDAL
# creation options). JOB_SPECS is module-level so `--check` can enumerate
# the expected fixtures without running GDAL.
_TILED16 = ["TILED=YES", "BLOCKXSIZE=16", "BLOCKYSIZE=16"]
JOB_SPECS = [
    # Planar-separate (INTERLEAVE=BAND), tiled and stripped.
    ("test_tiled_planar.tif", "rgb",
     _TILED16 + ["INTERLEAVE=BAND", "COMPRESS=DEFLATE", "PREDICTOR=2"]),
    ("test_stripped_planar.tif", "rgb",
     ["INTERLEAVE=BAND", "BLOCKYSIZE=8", "COMPRESS=DEFLATE", "PREDICTOR=2"]),
    # Chunky stripped.
    ("test_stripped_chunky.tif", "rgb",
     ["BLOCKYSIZE=8", "COMPRESS=DEFLATE", "PREDICTOR=2"]),
    # Non-square internal tiles (IMPROVEMENTS 2.4): tall 16x48 blocks
    # (partial 16-high bottom row) and wide 48x16 blocks (partial
    # 16-wide right column) over the same 64x64 RGB source, plus a
    # tall-block Int16 DEM for the terrain path.
    ("test_tiled_nonsquare_tall.tif", "rgb",
     ["TILED=YES", "BLOCKXSIZE=16", "BLOCKYSIZE=48",
      "COMPRESS=DEFLATE", "PREDICTOR=2"]),
    ("test_tiled_nonsquare_wide.tif", "rgb",
     ["TILED=YES", "BLOCKXSIZE=48", "BLOCKYSIZE=16",
      "COMPRESS=DEFLATE", "PREDICTOR=2"]),
    ("test_terrain_nonsquare.tif", "i16",
     ["TILED=YES", "BLOCKXSIZE=16", "BLOCKYSIZE=48",
      "COMPRESS=LZW", "PREDICTOR=2"]),
    ("test_stripped_gray.tif", "gray",
     ["BLOCKYSIZE=16", "COMPRESS=LZW", "PREDICTOR=2"]),
    # Big-endian classic TIFF and BigTIFF (LE + BE).
    ("test_bigendian.tif", "rgb",
     _TILED16 + ["ENDIANNESS=BIG", "COMPRESS=DEFLATE", "PREDICTOR=2"]),
    ("test_bigtiff.tif", "rgb",
     _TILED16 + ["BIGTIFF=YES", "COMPRESS=LZW", "PREDICTOR=2"]),
    ("test_bigtiff_be.tif", "fgray",
     _TILED16 + ["BIGTIFF=YES", "ENDIANNESS=BIG", "COMPRESS=DEFLATE", "PREDICTOR=3"]),
    # Predictor 3: multi-sample chunky and planar-separate.
    ("test_predictor3_rgb.tif", "frgb",
     _TILED16 + ["COMPRESS=DEFLATE", "PREDICTOR=3"]),
    ("test_predictor3_planar.tif", "frgb",
     _TILED16 + ["INTERLEAVE=BAND", "COMPRESS=DEFLATE", "PREDICTOR=3"]),
    # Numeric sample types for terrain-style decoding.
    ("test_terrain_float64.tif", "fgray64",
     _TILED16 + ["COMPRESS=DEFLATE", "PREDICTOR=3"]),
    ("test_terrain_int16.tif", "i16",
     _TILED16 + ["COMPRESS=LZW", "PREDICTOR=2"]),
    ("test_tiff_uint32.tif", "u32",
     _TILED16 + ["COMPRESS=DEFLATE", "PREDICTOR=2"]),
    ("test_half_float.tif", "fgray",
     _TILED16 + ["NBITS=16", "COMPRESS=DEFLATE", "PREDICTOR=3"]),
    # Image codecs (browser-native decoding: JPEG / WebP).
    ("test_jpeg.tif", "rgb",
     ["TILED=YES", "BLOCKXSIZE=32", "BLOCKYSIZE=32", "COMPRESS=JPEG",
      "JPEG_QUALITY=95", "PHOTOMETRIC=YCbCr"]),
    ("test_webp.tif", "rgb",
     _TILED16 + ["COMPRESS=WEBP", "WEBP_LOSSLESS=YES"]),
    # Stream codecs without a browser-native decoder everywhere.
    ("test_zstd.tif", "rgb", _TILED16 + ["COMPRESS=ZSTD"]),
    ("test_lzma.tif", "rgb", _TILED16 + ["COMPRESS=LZMA"]),
    # Photometric / extra-sample layouts.
    ("test_cmyk.tif", "cmyk",
     _TILED16 + ["COMPRESS=DEFLATE", "PHOTOMETRIC=CMYK"]),
    ("test_rgba.tif", "rgba",
     _TILED16 + ["COMPRESS=DEFLATE", "PREDICTOR=2", "ALPHA=NON-PREMULTIPLIED"]),
    ("test_gray_alpha.tif", "gray_alpha",
     _TILED16 + ["COMPRESS=DEFLATE", "PREDICTOR=2", "ALPHA=NON-PREMULTIPLIED"]),
    # Sub-byte samples and signed 8-bit.
    ("test_1bit.tif", "bits", ["NBITS=1", "COMPRESS=PACKBITS", "BLOCKYSIZE=64"]),
    ("test_int8.tif", "i8", _TILED16 + ["COMPRESS=DEFLATE", "PREDICTOR=2"]),
    # CCITT Group 4 fax (1-bit); decoded by the fax codec when present.
    ("test_ccitt4.tif", "bits", ["COMPRESS=CCITTFax4", "NBITS=1", "BLOCKYSIZE=64"]),
]


def sources():
    x, y = np.meshgrid(np.arange(W), np.arange(H))
    rgb = np.stack([(3 * x + 5 * y + 7) % 256,
                    (x + 200 - 2 * y) % 256,
                    (250 - x - y) % 256]).astype(np.uint8)
    rgba = np.concatenate([rgb, ((255 - x) % 256)[None].astype(np.uint8)])
    gray = ((x * 2 + y * 3) % 256)[None].astype(np.uint8)
    gray_alpha = np.concatenate([gray, ((x + 100) % 256)[None].astype(np.uint8)])
    cmyk = np.stack([(4 * x) % 256, (4 * y) % 256, (x + y) % 256,
                     (200 - x) % 256]).astype(np.uint8)
    frgb = np.stack([x * 0.5 + y * 1.25 + 10,
                     100 + x * 1.5 - y * 0.25,
                     -50 + x * 0.1 + y * 2.0]).astype(np.float32)
    fgray = (x * 0.5 + y * 1.25 - 20).astype(np.float32)[None]
    return {
        "rgb": rgb, "rgba": rgba, "gray": gray, "gray_alpha": gray_alpha,
        "cmyk": cmyk, "frgb": frgb, "fgray": fgray,
        "fgray64": fgray.astype(np.float64),
        "igray16": (x * 3 + y * 7 - 1000).astype(np.int16),
        "ugray32": (x * 1000 + y * 37).astype(np.uint32),
        "igray8": ((x - 32) % 256 - 128).astype(np.int8)[None],
        "bits1": (((x // 8) + (y // 8)) % 2 * 255).astype(np.uint8)[None],
    }


def write_source(path, arr, dtype, interpretations=None):
    bands = arr.shape[0]
    ds = gdal.GetDriverByName("GTiff").Create(path, W, H, bands, dtype)
    ds.SetGeoTransform([0, 1, 0, H, 0, -1])
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(4326)
    ds.SetSpatialRef(srs)
    for i in range(bands):
        ds.GetRasterBand(i + 1).WriteArray(arr[i])
        if interpretations:
            ds.GetRasterBand(i + 1).SetColorInterpretation(interpretations[i])
    ds = None


def translate(src, name, options):
    gdal.Translate(os.path.join(OUT, name), src, format="GTiff",
                   creationOptions=options)


def main():
    # Lazy imports: `--check` must work without numpy/GDAL (CI presence step).
    global np, gdal, osr
    import numpy as np
    from osgeo import gdal, osr

    gdal.UseExceptions()
    os.makedirs(OUT, exist_ok=True)
    s = sources()
    tmp = "/tmp/opencode/fixture-src"
    os.makedirs(tmp, exist_ok=True)
    src_rgb = f"{tmp}/rgb.tif"
    write_source(src_rgb, s["rgb"], gdal.GDT_Byte,
                 [gdal.GCI_RedBand, gdal.GCI_GreenBand, gdal.GCI_BlueBand])
    src_rgba = f"{tmp}/rgba.tif"
    write_source(src_rgba, s["rgba"], gdal.GDT_Byte,
                 [gdal.GCI_RedBand, gdal.GCI_GreenBand, gdal.GCI_BlueBand, gdal.GCI_AlphaBand])
    src_gray = f"{tmp}/gray.tif"
    write_source(src_gray, s["gray"], gdal.GDT_Byte, [gdal.GCI_GrayIndex])
    src_ga = f"{tmp}/gray_alpha.tif"
    write_source(src_ga, s["gray_alpha"], gdal.GDT_Byte,
                 [gdal.GCI_GrayIndex, gdal.GCI_AlphaBand])
    src_cmyk = f"{tmp}/cmyk.tif"
    write_source(src_cmyk, s["cmyk"], gdal.GDT_Byte,
                 [gdal.GCI_CyanBand, gdal.GCI_MagentaBand, gdal.GCI_YellowBand, gdal.GCI_BlackBand])
    src_frgb = f"{tmp}/frgb.tif"
    write_source(src_frgb, s["frgb"], gdal.GDT_Float32)
    src_fgray = f"{tmp}/fgray.tif"
    write_source(src_fgray, s["fgray"], gdal.GDT_Float32, [gdal.GCI_GrayIndex])
    src_f64 = f"{tmp}/fgray64.tif"
    write_source(src_f64, s["fgray64"], gdal.GDT_Float64, [gdal.GCI_GrayIndex])
    src_i16 = f"{tmp}/igray16.tif"
    write_source(src_i16, s["igray16"][None], gdal.GDT_Int16, [gdal.GCI_GrayIndex])
    src_u32 = f"{tmp}/ugray32.tif"
    write_source(src_u32, s["ugray32"][None], gdal.GDT_UInt32, [gdal.GCI_GrayIndex])
    src_i8 = f"{tmp}/igray8.tif"
    write_source(src_i8, s["igray8"], gdal.GDT_Int8, [gdal.GCI_GrayIndex])
    src_bits = f"{tmp}/bits1.tif"
    write_source(src_bits, s["bits1"], gdal.GDT_Byte, [gdal.GCI_GrayIndex])

    source_paths = {
        "rgb": src_rgb, "rgba": src_rgba, "gray": src_gray,
        "gray_alpha": src_ga, "cmyk": src_cmyk, "frgb": src_frgb,
        "fgray": src_fgray, "fgray64": src_f64, "i16": src_i16,
        "u32": src_u32, "i8": src_i8, "bits": src_bits,
    }
    for name, source_key, options in JOB_SPECS:
        translate(source_paths[source_key], name, options)
        print("wrote", name)
    print("done:", len(JOB_SPECS), "fixtures in", OUT)


if __name__ == "__main__":
    if "--check" in sys.argv[1:]:
        missing = [
            name for name, _source_key, _options in JOB_SPECS
            if not os.path.exists(os.path.join(OUT, name))
        ]
        if missing:
            print("Missing generated TIFF fixtures:", file=sys.stderr)
            for name in missing:
                print(f"  {name}", file=sys.stderr)
            sys.exit(1)
        print(f"All {len(JOB_SPECS)} generated TIFF fixtures present in {OUT}")
    else:
        main()
