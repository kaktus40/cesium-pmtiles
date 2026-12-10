/**
 * @module core/cog-types
 *
 * Purpose:
 *   TypeScript interfaces and constants describing the TIFF / Cloud Optimized
 *   GeoTIFF (COG) file structure. COG is a regular GeoTIFF reorganized so that
 *   internal tiles and overviews can be fetched independently via HTTP Range
 *   requests — perfect for zero-backend CesiumJS streaming.
 *
 * Data flow:
 *   1. Browser fetches the first 8 KiB of the COG (header + first IFD), then
 *      any tag arrays located beyond that window on demand via Range.
 *   2. The decoder parses IFD entries to locate tile offsets/byte counts.
 *   3. For each Cesium tile request, the decoder fetches only the matching
 *      internal COG tile via Range, decompresses it, and returns RGBA pixels.
 *
 * Key design decisions / invariants:
 *   - Only little-endian TIFF ("II") is supported for now (most COGs).
 *   - Compression: 1 (None), 5 (LZW, TIFF variant), 8 (Deflate, via
 *     DecompressionStream) and 32773 (PackBits) are implemented.
 *   - Predictors (TIFF tag 317): 1 (none), 2 (horizontal differencing for
 *     integers) and 3 (floating-point predictor for Float32) are undone in
 *     `cog-predictor.ts`.
 *   - Tiled TIFF layout is assumed (COGs are normally tiled, not stripped).
 *   - All multi-byte integers are read as DataView for safe big-endian /
 *     little-endian handling.
 */

import type { CogCrs } from './cog-projection';

/** TIFF byte-order markers: `0x4949` ("II") and `0x4d4d` ("MM"). */
export const enum TiffByteOrder {
  LittleEndian = 0x4949, // "II"
  BigEndian = 0x4d4d,    // "MM"
}

/** TIFF field type codes (tag value types such as BYTE, SHORT, LONG, FLOAT). */
export const enum TiffType {
  Byte = 1,      // 8-bit unsigned
  Ascii = 2,
  Short = 3,     // 16-bit unsigned
  Long = 4,      // 32-bit unsigned
  Rational = 5,
  SByte = 6,
  SShort = 8,
  SLong = 9,
  Float = 11,    // 32-bit float
  Double = 12,
}

/** TIFF compression codes implemented here: None (1), LZW (5), Deflate (8), PackBits (32773). */
export const enum TiffCompression {
  None = 1,
  Lzw = 5,
  PackBits = 32773,
  Deflate = 8,
}

/** How TIFF samples map to colour: white/black-is-zero, RGB, palette, or mask. */
export const enum PhotometricInterpretation {
  WhiteIsZero = 0,
  BlackIsZero = 1,
  Rgb = 2,
  Palette = 3,
  Mask = 4,
}

/** Sample layout: chunky interleaved (1) or planar-separate planes (2). */
export const enum PlanarConfiguration {
  Chunky = 1,   // R G B R G B ... (most common)
  Separate = 2, // R R R ... G G G ... B B B ...
}

/** Numeric interpretation of samples: unsigned int (1), signed int (2), or float (3). */
export const enum SampleFormat {
  Unsigned = 1,
  Signed = 2,
  Float = 3,
}

/**
 * Information about a COG overview (reduced-resolution level).
 * COGs embed overviews (pyramid levels) in separate IFDs, referenced by the
 * SubIFDs tag (33065) from the main IFD.
 */
export interface CogOverview {
  /** Overview level (1 = first reduced level, 2 = second, etc.). */
  level: number;
  /** Offset of the overview's IFD in the file. */
  ifdOffset: number;
  /** Width of the overview image. */
  width: number;
  /** Height of the overview image. */
  height: number;
  /** Tile width of the overview. */
  tileWidth: number;
  /** Tile height of the overview. */
  tileLength: number;
  /** Tile offsets for this overview level. */
  tileOffsets: number[];
  /** Tile byte counts for this overview level. */
  tileByteCounts: number[];
  /**
   * Optional TIFF ColorMap (tag 320) specific to this overview IFD, when the
   * image is paletted (photometric = 3): `3 * 2^bitsPerSample` uint16 values
   * (0–65535), in R plane, G plane, B plane order.
   */
  colorMap?: number[];
}

/**
 * Parsed IFD (Image File Directory) entry. One entry per TIFF tag.
 */
export interface IfdEntry {
  tag: number;
  type: TiffType;
  count: number;
  /** Raw 4-byte value/offset from the IFD entry. */
  valueOffset: number;
}

/**
 * Minimal set of TIFF tags needed to locate and decode COG tiles.
 */
export interface TiffMetadata {
  width: number;
  height: number;
  bitsPerSample: number[];
  samplesPerPixel: number;
  compression: TiffCompression;
  photometric: PhotometricInterpretation;
  planarConfiguration: PlanarConfiguration;
  sampleFormat: SampleFormat[];
  /**
   * TIFF Predictor tag (317): 1 = none, 2 = horizontal differencing
   * (integers), 3 = floating-point predictor (Float32). Defaults to 1.
   */
  predictor: number;
  /**
   * GDAL_NODATA value (tag 42113, ASCII) parsed as a number, if present.
   * DEM COGs typically use -9999 or NaN-like sentinels here.
   */
  noDataValue?: number;
  tileWidth: number;
  tileLength: number;
  tileOffsets: number[];
  tileByteCounts: number[];
  /**
   * Optional TIFF ColorMap (tag 320), present for paletted images
   * (photometric = 3, e.g. ESA WorldCover land-cover COGs): `3 * 2^bits`
   * uint16 values (0–65535) in R, G, B plane order mapping sample index →
   * colour. An overview-level ColorMap takes precedence when decoding that
   * overview.
   */
  colorMap?: number[];
  /** Optional geospatial pixel scale (ModelPixelScaleTag, tag 33550). */
  pixelScale?: { x: number; y: number; z: number };
  /**
   * Coordinate reference system from the GeoKey directory (tags 34735/34736):
   * EPSG:4326 for geographic COGs, a transverse Mercator CRS (e.g. UTM
   * EPSG:32631 for Sentinel-2 tiles) for projected ones. `undefined` means
   * "not recorded in the file" and callers assume EPSG:4326.
   */
  crs?: CogCrs;
  /**
   * Native-coordinate origin (top-left corner) from ModelTiepointTag (33922),
   * combined with pixelScale. Field names stay `lon`/`lat` for historical
   * reasons, but the units follow `crs`: degrees for EPSG:4326, metres for
   * projected CRS such as UTM. `lon`/`lat` is the native coordinate of the
   * top-left pixel corner.
   */
  origin?: { lon: number; lat: number };
  /** Embedded overviews (reduced-resolution levels), if present. */
  overviews?: CogOverview[];
}

/**
 * Decoded Float32 tile (single-band elevation grid) from a DEM COG.
 * Row-major order matching the COG tile layout: row 0 is the northern edge.
 */
export interface DecodedFloatTile {
  /** Tile width in pixels (== internal tile width, except at image edges). */
  width: number;
  /** Tile height in pixels (== internal tile height, except at image edges). */
  height: number;
  /** Elevation samples in metres, row-major (north row first). */
  heights: Float32Array;
  /** Original COG tile pixel width. */
  sourceWidth: number;
  /** Original COG tile pixel height. */
  sourceHeight: number;
}

/**
 * Decoded internal COG tile as raw typed samples (no colour conversion).
 * Used to compose imagery from separate single-band COGs (e.g. Sentinel-2
 * B02/B03/B04 uint16 reflectance bands) and for 16-bit RGB COGs, where the
 * caller decides how sample values map to 8-bit colour channels.
 */
export interface DecodedSamplesTile {
  /** Tile width in pixels (== internal tile width, except at image edges). */
  width: number;
  /** Tile height in pixels (== internal tile height, except at image edges). */
  height: number;
  /** Samples per pixel (1 for single-band COGs, 3 for chunky RGB). */
  samplesPerPixel: number;
  /** Bits per sample of the stored samples (8, 16 or 32). */
  bitsPerSample: number;
  /**
   * Sample values in chunky (interleaved) row-major order: `Uint8Array` for
   * 8-bit, `Uint16Array` for unsigned 16-bit, `Float32Array` for float data.
   */
  data: Uint8Array | Uint16Array | Float32Array;
}

/**
 * Decoded tile pixels ready to be turned into an ImageBitmap.
 */
export interface DecodedTile {
  width: number;
  height: number;
  /** RGBA uint8 array (premultiplied or straight alpha, 4 bytes per pixel). */
  rgba: Uint8ClampedArray;
  /** Original COG tile pixel width (may be smaller than Cesium tile size). */
  sourceWidth: number;
  /** Original COG tile pixel height. */
  sourceHeight: number;
}
