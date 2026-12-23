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
 *   - Both byte orders are supported: classic TIFF ("II"/"MM", magic 42)
 *     and BigTIFF (magic 43, 64-bit offsets/counts), little- or big-endian.
 *   - Compression: None (1), LZW (5), Deflate (8/32946, via
 *     DecompressionStream), PackBits (32773), JPEG (7) and WebP (50001, via
 *     the browser's native image decoder, `cog-image-codecs.ts`), and ZSTD
 *     (50000) when the runtime exposes a `zstd` DecompressionStream. CCITT
 *     fax codes are recognised but currently fail with an explicit
 *     not-implemented error in `cog-samples.ts`.
 *   - Predictors (TIFF tag 317): 1 (none), 2 (horizontal differencing for
 *     integers) and 3 (floating-point predictor, any sample count) are
 *     undone in `cog-predictor.ts`.
 *   - Both layouts are supported — tiled (tags 322–325) and stripped
 *     (tags 273/278/279) — in chunky and planar-separate configurations.
 *     `tileOffsets`/`tileByteCounts` always hold the per-block offsets in
 *     file order (tiles, or strips, plane-major when separate).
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
  Undefined = 7,
  SShort = 8,
  SLong = 9,
  SRational = 10,
  Float = 11,    // 32-bit float
  Double = 12,
  IFD = 13,      // 32-bit file offset (classic TIFF)
  LONG8 = 16,    // 64-bit unsigned (BigTIFF)
  SLONG8 = 17,   // 64-bit signed (BigTIFF)
  IFD8 = 18,     // 64-bit file offset (BigTIFF)
}

/**
 * TIFF compression codes (tag 259). Implemented decoders: None, LZW,
 * JPEG (7; 6 is the pre-standard variant, treated the same), Deflate
 * (8 and legacy 32946), PackBits, ZSTD (50000, where the runtime offers a
 * native stream) and WebP (50001, browser/worker image decoder). CCITT
 * fax (2/3/4 and 32771) and the other codes are recognised here so error
 * messages can name them precisely; they currently fail explicitly.
 */
export const enum TiffCompression {
  None = 1,
  CcittRle = 2,
  CcittFax3 = 3,
  CcittFax4 = 4,
  Lzw = 5,
  OJopeg = 6,
  Jpeg = 7,
  Deflate = 8,
  Next = 32766,
  CcittRleWordAligned = 32771,
  PackBits = 32773,
  ThunderScan = 32809,
  DeflateLegacy = 32946,
  Lerc = 34887,
  Lzma = 34925,
  Zstd = 50000,
  Webp = 50001,
  JpegXl = 50002,
}

/** How TIFF samples map to colour: white/black-is-zero, RGB, palette, or mask. */
export const enum PhotometricInterpretation {
  WhiteIsZero = 0,
  BlackIsZero = 1,
  Rgb = 2,
  Palette = 3,
  Mask = 4,
  Separated = 5, // CMYK
  YCbCr = 6,
  Cielab = 8,
  Icclab = 9,
  Itulab = 10,
  CFA = 32803,   // colour filter array (raw mosaic; read as grayscale)
  LinearRgb = 34892,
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
  /** Layout of this level: tiled (default) or stripped. */
  layout?: 'tiled' | 'stripped';
  /** Rows per strip (stripped layout only; equals `tileLength`). */
  rowsPerStrip?: number;
  /** Byte order of this level's samples (true = little-endian). */
  littleEndian?: boolean;
  /** True when the file is BigTIFF (magic 43). */
  isBigTiff?: boolean;
  /** Compression code for this level (usually mirrors the main IFD). */
  compression?: TiffCompression;
  /** Photometric interpretation for this level. */
  photometric?: PhotometricInterpretation;
  /** Planar configuration for this level. */
  planarConfiguration?: PlanarConfiguration;
  /** Bits per sample for this level. */
  bitsPerSample?: number[];
  /** Samples per pixel for this level. */
  samplesPerPixel?: number;
  /** Predictor (tag 317) for this level. */
  predictor?: number;
  /** Sample formats for this level. */
  sampleFormat?: SampleFormat[];
  /** ExtraSamples (tag 338) for this level. */
  extraSamples?: number[];
  /** FillOrder (tag 266, CCITT fax bit order) for this level. */
  fillOrder?: number;
  /** JPEG tables (tag 347, raw bytes) for this level, when present. */
  jpegTables?: Uint8Array;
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
  /**
   * Value-or-offset field as a number (uint32 classic TIFF, uint64 BigTIFF;
   * values above 2^53 lose precision — file offsets in practice stay far
   * below that). For inline values prefer `valueBytes` when present.
   */
  valueOffset: number;
  /** Raw value-or-offset field bytes (4 classic / 8 BigTIFF), when parsed. */
  valueBytes?: Uint8Array;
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
  /** Optional `STATISTICS_MINIMUM` parsed from `GDAL_METADATA` (tag 42112). */
  statisticsMin?: number;
  /** Optional `STATISTICS_MAXIMUM` parsed from `GDAL_METADATA` (tag 42112). */
  statisticsMax?: number;
  tileWidth: number;
  tileLength: number;
  tileOffsets: number[];
  tileByteCounts: number[];
  /**
   * Block layout: tiled (tags 322–325) or stripped (tags 273/278/279).
   * `tileOffsets`/`tileByteCounts` hold blocks in file order either way
   * (tiles row-major, or strips top-to-bottom; planar-separate files are
   * plane-major: all blocks of plane 0, then plane 1, ...).
   */
  layout: 'tiled' | 'stripped';
  /** Rows per strip for stripped files (= `tileLength`); undefined for tiled. */
  rowsPerStrip?: number;
  /** Byte order of the file samples (true = little-endian "II"). */
  littleEndian: boolean;
  /** True for BigTIFF files (magic 43, 64-bit offsets/counts). */
  isBigTiff: boolean;
  /** ExtraSamples tag (338): 1 = associated alpha, 2 = unassociated alpha. */
  extraSamples?: number[];
  /** FillOrder tag (266): bit order within bytes for CCITT fax data (default 1). */
  fillOrder?: number;
  /** JPEG tables (tag 347) raw bytes, when tiles use abbreviated JPEG streams. */
  jpegTables?: Uint8Array;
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
  /**
   * `ETag` response header of the header Range fetch that produced this
   * metadata, when the server sent one (quotes inclusive). Used by the
   * persistent IndexedDB cache (`core/cog-idb-cache.ts`) to invalidate
   * decoded tiles when the underlying file is replaced; `undefined`
   * when the server sent no ETag.
   */
  etag?: string;
}

/** Options for on-the-fly single-band DEM visualization in `CogImageryProvider`. */
export interface DemRenderOptions {
  /**
   * Visualization mode:
   * - `'colormap'`: maps elevation to a colour ramp.
   * - `'hillshade'`: Lambertian relief shading.
   * - `'slope'`: terrain steepness in degrees (`0..maxSlopeDeg`).
   * - `'aspect'`: terrain compass orientation (`0..360°` clockwise from North).
   * - `'contour'`: transparent overlay with iso-elevation contour lines.
   */
  mode: 'colormap' | 'hillshade' | 'slope' | 'aspect' | 'contour';
  /** Minimum elevation in metres (defaults to `GDAL_METADATA` `STATISTICS_MINIMUM`, else `0`). */
  minElevation?: number;
  /** Maximum elevation in metres (defaults to `GDAL_METADATA` `STATISTICS_MAXIMUM`, else `3000`). */
  maxElevation?: number;
  /** Colour palette for `'colormap'` / `'slope'` mode (default: `'terrain'` / slope ramp). */
  palette?: 'terrain' | 'viridis' | 'grayscale';
  /** Sun azimuth in degrees clockwise from north for `'hillshade'` mode (default: `315`). */
  azimuthDeg?: number;
  /** Sun altitude in degrees above horizon for `'hillshade'` mode (default: `45`). */
  altitudeDeg?: number;
  /** Vertical exaggeration factor for `'hillshade'` / `'slope'` / `'aspect'` (default: `1`). */
  zFactor?: number;
  /** Minimum slope in degrees for `'slope'` mode (default: `0`). */
  minSlopeDeg?: number;
  /** Maximum slope in degrees for `'slope'` mode (default: `60`). */
  maxSlopeDeg?: number;
  /** Elevation interval in metres for `'contour'` mode (default: `50`). */
  intervalMeters?: number;
  /** Highlight every N-th contour as a major index contour (default: `5`). */
  majorEvery?: number;
  /** RGBA colour `[r, g, b, a]` for minor contour lines (default: `[40, 35, 30, 180]`). */
  lineColor?: [number, number, number, number];
}

/** Options for two-band normalized spectral index rendering (`(A - B) / (A + B)`). */
export interface BandMathOptions {
  /** Spectral index preset (`'ndvi'` | `'ndwi'` | `'ndbi'`), or custom normalized ratio. */
  preset?: 'ndvi' | 'ndwi' | 'ndbi';
  /** Output colour ramp (`'ndvi'` default, `'viridis'`, or `'grayscale'`). */
  palette?: 'ndvi' | 'viridis' | 'grayscale';
  /** Minimum index value mapped to palette start (default: `-1`). */
  minValue?: number;
  /** Maximum index value mapped to palette end (default: `1`). */
  maxValue?: number;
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
   * Sample values in chunky (interleaved) row-major order. The concrete
   * array type follows bits/sample format: Uint8/Int8 (8-bit and unpacked
   * sub-byte), Uint16/Int16, Uint32/Int32, Float32 (incl. converted
   * half-floats) or Float64.
   */
  data:
    | Uint8Array
    | Int8Array
    | Uint16Array
    | Int16Array
    | Uint32Array
    | Int32Array
    | Float32Array
    | Float64Array;
  /**
   * Effective sample format of `data` (half-floats report Float with
   * `bitsPerSample` 32; sub-byte samples report Unsigned with 8).
   */
  sampleFormat?: SampleFormat;
  /** ExtraSamples of the source (alpha channels beyond the colour samples). */
  extraSamples?: number[];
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
