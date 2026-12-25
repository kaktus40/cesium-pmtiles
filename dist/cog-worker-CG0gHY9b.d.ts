import { n as RangeFetcher } from './range-fetcher-DmUYYOkR.js';

/**
 * @module core/cog-projection
 *
 * Purpose:
 *   Coordinate reference system (CRS) support for COG streaming: parsing the
 *   GeoTIFF GeoKey directory (tag 34735) written by GDAL, and the math to
 *   convert between longitude/latitude (degrees, WGS84) and the COG's native
 *   projected coordinates (usually metres).
 *
 * Data flow:
 *   `readCogMetadata` (cog-decoder.ts) reads tags 34735/34736
 *     -> `crsFromGeoKeys` builds a `CogCrs`
 *     -> `projectLonLat` / `unprojectToLonLat` let Cesium providers map
 *        WebMercator tile pixels onto COG pixels for projected COGs such as
 *        Sentinel-2 L2A tiles (EPSG:32631 = UTM zone 31N).
 *
 * Key design decisions / invariants:
 *   - Supported projected CRS: UTM (EPSG:32601-32660 north, 32701-32760
 *     south), WebMercator (EPSG:3857) and transverse Mercator described by
 *     explicit GeoKeys (projection code 1). Anything else yields
 *     kind 'unsupported' so providers fail with a clear error instead of
 *     silently misplacing imagery.
 *   - Transverse Mercator uses the EPSG Guidance Note 7-2 series expansions
 *     (Snyder formulations), accurate to millimetres within a UTM zone
 *     (within ~3 degrees of the central meridian).
 *   - The ellipsoid defaults to WGS84; GeoKeys 2056 (semi-major axis) and
 *     2058 (inverse flattening) override it when present.
 *   - Pure TypeScript math — no DOM, no CesiumJS, no network.
 */
/** How a COG's native coordinates relate to longitude/latitude. */
type CogCrsKind = 'geographic' | 'transverse-mercator' | 'web-mercator' | 'unsupported';
/**
 * Coordinate reference system of a COG, resolved from its GeoKey directory.
 * For transverse Mercator the natural-origin parameters follow EPSG method
 * 9807: `x = falseEasting + k0 * ...`, `y = falseNorthing + k0 * ...`.
 */
interface CogCrs {
    /** Conversion family used by `projectLonLat` / `unprojectToLonLat`. */
    kind: CogCrsKind;
    /** EPSG code when the GeoKeys name a registered CRS (e.g. 32631). */
    epsg?: number;
    /** Ellipsoid semi-major axis in metres (WGS84 by default). */
    semiMajorAxis: number;
    /** Ellipsoid inverse flattening (WGS84 by default). */
    inverseFlattening: number;
    /** Central meridian in degrees (transverse Mercator), 0 otherwise. */
    centralMeridianDeg: number;
    /** Latitude of natural origin in degrees (transverse Mercator). */
    latitudeOfOriginDeg: number;
    /** Scale factor at the natural origin, k0 (transverse Mercator). */
    scaleFactor: number;
    /** False easting in metres (transverse Mercator / WebMercator cone). */
    falseEasting: number;
    /** False northing in metres (transverse Mercator). */
    falseNorthing: number;
}
/** Plain WGS84 geographic CRS — the default when a COG has no GeoKeys. */
declare const GEOGRAPHIC_WGS84: CogCrs;
/**
 * Build the transverse Mercator CRS for a UTM zone.
 *
 * @param epsg — 32601..32660 (north) or 32701..32760 (south).
 * @returns the UTM CRS, or `undefined` when `epsg` is not a UTM code.
 */
declare function utmCrsFromEpsg(epsg: number): CogCrs | undefined;
/**
 * Parse a GeoTIFF GeoKey directory into a `CogCrs`.
 *
 * The directory (tag 34735, SHORT values) starts with a 4-value header
 * `[keyDirectoryVersion, revision, minor, numberOfKeys]`, followed by one
 * 4-value quadruple per key: `[keyId, location, count, valueOffset]`.
 * Location 0 means the value is the offset field itself; location 34736
 * means values (doubles) live in `doubles` at index `valueOffset`;
 * location 34737 references ASCII parameters (ignored here).
 *
 * @param directory — tag 34735 SHORT values.
 * @param doubles — tag 34736 DOUBLE values (may be empty when absent).
 * @returns the CRS, or `undefined` when the directory is empty/truncated.
 */
declare function crsFromGeoKeys(directory: number[], doubles: number[]): CogCrs | undefined;
/**
 * Convert longitude/latitude (degrees) to the COG's native coordinates:
 * degrees for a geographic CRS, metres for a projected one.
 *
 * @throws when the CRS kind is 'unsupported'.
 */
declare function projectLonLat(crs: CogCrs, lonDeg: number, latDeg: number): {
    x: number;
    y: number;
};
/**
 * Convert the COG's native coordinates back to longitude/latitude (degrees).
 *
 * @throws when the CRS kind is 'unsupported'.
 */
declare function unprojectToLonLat(crs: CogCrs, x: number, y: number): {
    lon: number;
    lat: number;
};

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

/** TIFF byte-order markers: `0x4949` ("II") and `0x4d4d` ("MM"). */
declare const enum TiffByteOrder {
    LittleEndian = 18761,// "II"
    BigEndian = 19789
}
/** TIFF field type codes (tag value types such as BYTE, SHORT, LONG, FLOAT). */
declare const enum TiffType {
    Byte = 1,// 8-bit unsigned
    Ascii = 2,
    Short = 3,// 16-bit unsigned
    Long = 4,// 32-bit unsigned
    Rational = 5,
    SByte = 6,
    Undefined = 7,
    SShort = 8,
    SLong = 9,
    SRational = 10,
    Float = 11,// 32-bit float
    Double = 12,
    IFD = 13,// 32-bit file offset (classic TIFF)
    LONG8 = 16,// 64-bit unsigned (BigTIFF)
    SLONG8 = 17,// 64-bit signed (BigTIFF)
    IFD8 = 18
}
/**
 * TIFF compression codes (tag 259). Implemented decoders: None, LZW,
 * JPEG (7; 6 is the pre-standard variant, treated the same), Deflate
 * (8 and legacy 32946), PackBits, ZSTD (50000, where the runtime offers a
 * native stream) and WebP (50001, browser/worker image decoder). CCITT
 * fax (2/3/4 and 32771) and the other codes are recognised here so error
 * messages can name them precisely; they currently fail explicitly.
 */
declare const enum TiffCompression {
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
    JpegXl = 50002
}
/** How TIFF samples map to colour: white/black-is-zero, RGB, palette, or mask. */
declare const enum PhotometricInterpretation {
    WhiteIsZero = 0,
    BlackIsZero = 1,
    Rgb = 2,
    Palette = 3,
    Mask = 4,
    Separated = 5,// CMYK
    YCbCr = 6,
    Cielab = 8,
    Icclab = 9,
    Itulab = 10,
    CFA = 32803,// colour filter array (raw mosaic; read as grayscale)
    LinearRgb = 34892
}
/** Sample layout: chunky interleaved (1) or planar-separate planes (2). */
declare const enum PlanarConfiguration {
    Chunky = 1,// R G B R G B ... (most common)
    Separate = 2
}
/** Numeric interpretation of samples: unsigned int (1), signed int (2), or float (3). */
declare const enum SampleFormat {
    Unsigned = 1,
    Signed = 2,
    Float = 3
}
/**
 * Information about a COG overview (reduced-resolution level).
 * COGs embed overviews (pyramid levels) in separate IFDs, referenced by the
 * SubIFDs tag (33065) from the main IFD.
 */
interface CogOverview {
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
interface IfdEntry {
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
interface TiffMetadata {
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
    pixelScale?: {
        x: number;
        y: number;
        z: number;
    };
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
    origin?: {
        lon: number;
        lat: number;
    };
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
interface DemRenderOptions {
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
interface BandMathOptions {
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
interface DecodedFloatTile {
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
interface DecodedSamplesTile {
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
    data: Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array | Int32Array | Float32Array | Float64Array;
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
interface DecodedTile {
    width: number;
    height: number;
    /** RGBA uint8 array (premultiplied or straight alpha, 4 bytes per pixel). */
    rgba: Uint8ClampedArray;
    /** Original COG tile pixel width (may be smaller than Cesium tile size). */
    sourceWidth: number;
    /** Original COG tile pixel height. */
    sourceHeight: number;
}

/**
 * @module core/cog-idb-cache
 *
 * Purpose:
 *   Persistent (cross-reload) cache for COG metadata and decoded internal
 *   tiles, backed by IndexedDB (IMPROVEMENTS 2.2). In-memory caches
 *   (`CogMetadataCache`, `CogTileSampleCache`, the terrain height cache)
 *   die with the page; this module is the second level underneath them so
 *   a reload — or a second provider over the same COG in a later session —
 *   reuses the parsed header and already-decoded samples instead of
 *   re-issuing Range requests and re-decompressing every internal tile.
 *
 * Data flow:
 *   provider -> `CogIdbCache.getMetadata/getSamples/getHeights` -> hit?
 *     -> provider returns the stored value, zero network
 *     -> miss -> normal Range decode -> `putMetadata/putSamples/putHeights`
 *   `CogTileSampleCache` and `CogTerrainProvider.decodeHeightTile` do the
 *   get/put dance inside their producers; providers do it around metadata
 *   reads. Every storage failure degrades to a miss/no-store: the cache
 *   must never break the request path (private browsing, quota, …).
 *
 * Key design decisions / invariants:
 *   - Storage sits behind the {@link CogIdbStore} interface. The default
 *     store is IndexedDB (`createIndexedDbCogIdbStore`); when IndexedDB
 *     is unavailable (Node, SSR, very old browsers) the cache falls back
 *     to a process-local memory store and {@link CogIdbCache.persistent}
 *     reports `false` — behaviour stays correct, only cross-reload
 *     reuse is lost. Tests inject the memory store (or `fake-indexeddb`)
 *     through {@link CogIdbCacheOptions.store}.
 *   - TTL: every entry carries `expiresAt = savedAt + ttlMs` (default
 *     7 days; `ttlMs <= 0` means "never expires"). Expired entries are
 *     deleted on read and pruned on write.
 *   - ETag invalidation: entries remember the ETag of the COG version
 *     they were decoded from (metadata entries take it from
 *     `TiffMetadata.etag`, captured from the header response by
 *     `readCogMetadata`; tile entries take the metadata's ETag). A read
 *     that knows the current ETag deletes mismatched entries, and
 *     putting metadata whose ETag changed purges that URL's tiles — so
 *     a replaced file is never served stale beyond the moment its new
 *     metadata is seen. Within the TTL and without a revalidation
 *     request, staleness is bounded by the TTL alone (no extra HTTP
 *     traffic is spent revalidating; see the User Guide trade-offs).
 *   - Bounds: at most `maxEntries` entries are kept (default 512);
 *     writes prune expired entries first, then least-recently-used
 *     (by `lastUsedAt`, refreshed on hits). `maxEntries: 0` disables
 *     storage entirely (gets miss, puts no-op).
 *   - Values are structured-cloned (IndexedDB does this natively; the
 *     memory store clones too), so callers can never mutate a cached
 *     entry through a returned reference, and typed arrays
 *     (`Uint16Array`, `Float32Array`, …) round-trip with their type.
 */

/** Default IndexedDB database name for the persistent COG cache. */
declare const COG_IDB_DB_NAME = "cesium-pmtiles-cog-cache";
/** Default object-store name inside {@link COG_IDB_DB_NAME}. */
declare const COG_IDB_STORE_NAME = "entries";
/** Default time-to-live for stored entries: 7 days, in milliseconds. */
declare const COG_IDB_DEFAULT_TTL_MS: number;
/** Default maximum number of stored entries before LRU pruning. */
declare const COG_IDB_DEFAULT_MAX_ENTRIES = 512;
/** Which payload an entry holds. Keys are namespaced by kind + URL. */
type CogIdbEntryKind = 'metadata' | 'samples' | 'heights';
/**
 * One stored cache entry. `value` is the payload: a `TiffMetadata`, a
 * `DecodedSamplesTile`, or a `{ width, height, heights }` grid, by `kind`.
 *
 * @typeParam V — payload type (metadata/sample-tile/height-grid).
 */
interface CogIdbEntry<V = unknown> {
    /** Full cache key (`<kind>:<url>[#<level>#<tx>,<ty>]`). */
    key: string;
    /** Payload kind (see {@link CogIdbEntryKind}). */
    kind: CogIdbEntryKind;
    /** COG URL the payload was decoded from. */
    url: string;
    /** ETag of the COG version the payload belongs to, when known (quotes inclusive, as sent by the server). */
    etag?: string;
    /** Epoch milliseconds (cache clock) when the entry was stored. */
    savedAt: number;
    /** Epoch milliseconds at/after which the entry is stale (`Infinity` = never). */
    expiresAt: number;
    /** Epoch milliseconds of the last store or hit (LRU recency). */
    lastUsedAt: number;
    /** Approximate stored size in bytes (typed-array payloads count exactly). */
    byteSize: number;
    /** The cached payload (structured-cloneable). */
    value: V;
}
/** Decoded Float32 height grid stored for the terrain path. */
interface CogIdbHeightTile {
    /** Tile width in pixels. */
    width: number;
    /** Tile height in pixels. */
    height: number;
    /** Elevation samples in metres, row-major (north row first). */
    heights: Float32Array;
}
/**
 * Minimal async key/value store behind {@link CogIdbCache}. The IndexedDB
 * adapter and the in-memory fallback both implement it; tests may inject
 * a failing store to verify the cache degrades to misses.
 */
interface CogIdbStore {
    /** Fetch one entry by key (`undefined` = absent). */
    get(key: string): Promise<CogIdbEntry | undefined>;
    /** Store (or replace) one entry. */
    put(entry: CogIdbEntry): Promise<void>;
    /** Remove one entry if present. */
    delete(key: string): Promise<void>;
    /** Remove every entry. */
    clear(): Promise<void>;
    /** List every stored entry (used for pruning and per-URL purges). */
    entries(): Promise<CogIdbEntry[]>;
}
/** Options for {@link CogIdbCache}. See the module header for semantics. */
interface CogIdbCacheOptions {
    /**
     * IndexedDB database name (default {@link COG_IDB_DB_NAME}). Ignored
     * when `store` is supplied.
     */
    dbName?: string;
    /**
     * Custom backing store (tests, alternate persistence). When omitted,
     * an IndexedDB store is created, falling back to memory when
     * `indexedDB` is unavailable.
     */
    store?: CogIdbStore;
    /**
     * Entry lifetime in milliseconds (default 7 days). `<= 0` disables
     * expiry (entries then rely on ETag invalidation only).
     */
    ttlMs?: number;
    /**
     * Maximum entries kept; writes prune expired entries first, then the
     * least-recently-used (default 512). `0` disables storage.
     */
    maxEntries?: number;
    /** Clock returning epoch milliseconds (default `Date.now`; tests inject a fake). */
    now?: () => number;
    /** Called when the backing store fails (quota, private mode, …); errors are otherwise swallowed. */
    onError?: (error: unknown) => void;
}
/** Cache key for one metadata entry. */
declare function cogIdbMetadataKey(url: string): string;
/** Cache key for one decoded internal tile at one overview level. */
declare function cogIdbTileKey(kind: 'samples' | 'heights', url: string, level: number, tx: number, ty: number): string;
/**
 * Create the process-local memory store. Used as the fallback when
 * IndexedDB is unavailable, and by tests. Values are cloned on the way
 * in and out so it faithfully mimics IndexedDB's serialization boundary.
 *
 * @returns a fresh, empty in-memory {@link CogIdbStore}.
 */
declare function createMemoryCogIdbStore(): CogIdbStore;
/**
 * Create an IndexedDB-backed store, or `null` when `indexedDB` is not
 * available in this runtime (Node without a polyfill, SSR, …). The
 * database/store are created lazily on first use (including the
 * `onupgradeneeded` schema step), so construction is cheap and safe
 * during provider construction.
 *
 * @param dbName — database name (default {@link COG_IDB_DB_NAME}).
 * @returns the store, or `null` when IndexedDB is unavailable.
 */
declare function createIndexedDbCogIdbStore(dbName?: string): CogIdbStore | null;
/**
 * Persistent COG cache: metadata + decoded tiles with TTL and ETag
 * invalidation over a {@link CogIdbStore}. See the module header for the
 * invariants. All methods degrade gracefully on storage failure —
 * reads become misses, writes become no-ops (reported via `onError`).
 */
declare class CogIdbCache {
    private readonly store;
    private readonly ttlMs;
    private readonly maxEntries;
    private readonly now;
    private readonly onError?;
    private readonly persistentFlag;
    /**
     * @param options — see {@link CogIdbCacheOptions}. Without `store`, an
     *        IndexedDB store is used when available, else a memory store.
     */
    constructor(options?: CogIdbCacheOptions);
    /**
     * Whether entries actually survive a page reload. `false` when the
     * memory fallback is in use (no IndexedDB in this runtime); custom
     * stores count as persistent unless they tag themselves as memory.
     */
    get persistent(): boolean;
    /** Report a storage failure without letting it escape (see the header). */
    private report;
    /** Expiry instant for an entry saved at `savedAt` under the configured TTL. */
    private expiryFor;
    /**
     * Read the entry for `key`, applying TTL expiry and (when
     * `currentEtag` is known) ETag invalidation. Hits refresh
     * `lastUsedAt`. Storage failures and invalid entries read as misses.
     *
     * @returns the payload, or `undefined` on any miss.
     */
    private getEntry;
    /** Store `entry`, then prune expired entries and enforce `maxEntries` (LRU). */
    private putEntry;
    /** Remove every entry belonging to `url` (metadata + tiles). Returns the count. */
    deleteByUrl(url: string): Promise<number>;
    /** Remove every entry in the cache (all COGs). */
    clear(): Promise<void>;
    /** Number of entries currently stored (for tests/diagnostics). */
    entryCount(): Promise<number>;
    /**
     * Cached metadata for `url`, if present and fresh. When
     * `currentEtag` is supplied (e.g. from a just-fetched header), an
     * entry recorded under a different ETag is invalidated instead.
     */
    getMetadata(url: string, currentEtag?: string): Promise<TiffMetadata | undefined>;
    /**
     * Store `metadata` for `url`. The entry's ETag is `etag` when given,
     * else `metadata.etag` (captured by `readCogMetadata`). When the new
     * ETag differs from a previously stored metadata ETag, all of the
     * URL's decoded tiles are purged first — they were decoded from the
     * old file version.
     */
    putMetadata(url: string, metadata: TiffMetadata, etag?: string): Promise<void>;
    /**
     * Cached decoded sample tile (`tx`, `ty` tile indices at overview
     * `level`), if present and fresh. `currentEtag` is normally the
     * source metadata's ETag: a mismatch invalidates the tile (and the
     * read returns `undefined` so the caller re-decodes).
     */
    getSamples(url: string, level: number, tx: number, ty: number, currentEtag?: string): Promise<DecodedSamplesTile | undefined>;
    /** Store a decoded sample tile under its source ETag (when known). */
    putSamples(url: string, level: number, tx: number, ty: number, tile: DecodedSamplesTile, etag?: string): Promise<void>;
    /**
     * Cached decoded Float32 height tile (`tx`, `ty` tile indices at
     * overview `level`), if present and fresh; same ETag rule as
     * {@link CogIdbCache.getSamples}.
     */
    getHeights(url: string, level: number, tx: number, ty: number, currentEtag?: string): Promise<CogIdbHeightTile | undefined>;
    /** Store a decoded height tile under its source ETag (when known). */
    putHeights(url: string, level: number, tx: number, ty: number, tile: CogIdbHeightTile, etag?: string): Promise<void>;
}
/**
 * Normalise a provider-style `idbCache` option into a cache instance:
 * `undefined`/`false` → `undefined` (disabled), `true` → a default
 * IndexedDB-backed cache, a {@link CogIdbCache} is used as-is, and an
 * options object constructs one.
 *
 * @param option — the user-supplied option value.
 * @returns the cache to use, or `undefined` when disabled.
 */
declare function resolveCogIdbCache(option: boolean | CogIdbCache | CogIdbCacheOptions | undefined): CogIdbCache | undefined;

/**
 * @module core/cog-rasterize
 *
 * Purpose:
 *   Renders one Cesium imagery tile (256x256 RGBA) from decoded COG sample
 *   tiles by per-pixel resampling: geographic or projected (UTM) COGs,
 *   single multi-band COGs, and natural-colour composites built from three
 *   separate single-band COGs (e.g. Sentinel-2 B04/B03/B02 reflectance
 *   bands). This is the piece that makes projected COGs work in Cesium's
 *   WebMercator tile grid: every output pixel is converted lon/lat ->
 *   native CRS metres -> COG pixel coordinates and bilinearly sampled.
 *   The module is Cesium-free on purpose (it only needs decoded samples
 *   and native coordinates), so the Phase 3 COG Web Worker can run the
 *   whole decode+compose pipeline off the main thread (`rgba` jobs in
 *   `cog-worker.ts`); `src/cesium/cog-rasterizer.ts` re-exports it for
 *   backward compatibility with the Phase 2 layout.
 *
 * Data flow:
 *   provider computes native (x, y) per output pixel
 *     -> `loadSourceTiles` fetches+decodes the overlapping COG tiles (cached)
 *     -> `composeRasterTile` bilinearly samples them into RGBA bytes
 *     -> provider wraps the bytes in an ImageBitmap for Cesium.
 *
 * Key design decisions / invariants:
 *   - Only the COG internal tiles overlapping the requested tile (plus a
 *     1-pixel margin) are fetched, via HTTP Range — see CogTileSampleCache.
 *   - Bilinear corners that fall on the no-data value are replaced by the
 *     centre value, so no-data borders do not darken edges; a pixel whose
 *     nearest sample is no-data (or outside the image) is transparent.
 *   - Paletted images are sampled nearest-neighbour (palette indices are
 *     categorical, interpolation would invent colours).
 *   - Float32 imagery samples are assumed normalised to [0, 1].
 *   - The sample cache is a true promise LRU (hits refresh recency,
 *     failures self-evict), shared by the main thread and each worker,
 *     so overlapping output tiles decode each internal COG tile once.
 */

/** One COG participating in a render: a single image, or one colour band. */
interface RasterSourceSpec {
    /** COG URL (Range fetches go here). */
    url: string;
    /** Parsed metadata of that COG. */
    metadata: TiffMetadata;
    /** Resolution level to sample (undefined = full resolution). */
    overview?: CogOverview;
    /**
     * Lon/lat bounds used to synthesise a geotransform when the COG carries
     * none (its `origin`/`pixelScale` are missing). Required then.
     */
    fallbackBounds?: {
        west: number;
        south: number;
        east: number;
        north: number;
    };
}
/** A RasterSourceSpec resolved to concrete pixel geometry at one level. */
interface PreparedRasterSource extends RasterSourceSpec {
    /** Image width in pixels at the chosen level. */
    effWidth: number;
    /** Image height in pixels at the chosen level. */
    effHeight: number;
    /** Internal tile width in pixels at the chosen level. */
    effTileW: number;
    /** Internal tile length in pixels at the chosen level. */
    effTileL: number;
    /** Native units per pixel (metres for UTM, degrees for EPSG:4326). */
    pixelSizeX: number;
    pixelSizeY: number;
    /** Native coordinate of the top-left pixel corner. */
    originX: number;
    originY: number;
    /** Decoded internal tiles covering the current request, keyed by tx/ty. */
    tiles: Map<number, DecodedSamplesTile>;
}
/**
 * Resolve a source spec into pixel geometry at its chosen level. Falls back
 * to `fallbackBounds` when the COG has no georeferencing tags.
 *
 * @throws when neither georeferencing nor fallback bounds are available.
 */
declare function prepareRasterSource(spec: RasterSourceSpec): PreparedRasterSource;
/**
 * Per-pixel native-CRS coordinates for one Cesium WebMercator tile: the
 * `(x, y)` every output pixel must sample, plus their bounding box (used
 * to select the overlapping internal COG tiles).
 *
 * Longitude is linear across a WebMercator tile; latitude is linear in
 * Mercator Y per row, and each lon/lat is projected into the COG's native
 * CRS (degrees for EPSG:4326, metres for UTM/EPSG:3857). Pixel centres
 * are sampled (`(col + 0.5) / width`).
 *
 * @param crs — COG coordinate reference system (from `getCogCrs`).
 * @param extent — tile lon/lat extent in degrees.
 * @param outputWidth — output tile width in pixels.
 * @param outputHeight — output tile height in pixels.
 * @returns interleaved Float32 `(x, y)` pairs (row-major, length
 *          `outputWidth * outputHeight * 2`) and their min/max bounds in
 *          native units.
 */
declare function computeTileNativeCoords(options: {
    crs: CogCrs;
    extent: {
        west: number;
        south: number;
        east: number;
        north: number;
    };
    outputWidth: number;
    outputHeight: number;
}): {
    nativeCoords: Float32Array;
    bbox: {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
    };
};
/**
 * Loads one internal tile of a prepared source. The default implementation
 * decodes on the main thread (`decodeCogTileSamples`); Phase 3 providers
 * may inject a Web-Worker-backed loader (`CogWorkerDecoder.decodeSamples`)
 * so decompression happens off the UI thread.
 */
type CogTileLoader = (source: PreparedRasterSource, tx: number, ty: number) => Promise<DecodedSamplesTile>;
/**
 * Promise LRU of decoded COG sample tiles, shared across imagery tile
 * requests (on the main thread and inside each COG worker) so neighbouring
 * output tiles hitting the same internal COG tile cost one Range fetch,
 * not many. Hits refresh recency; a rejected decode evicts itself so a
 * transient failure is retried instead of replayed forever.
 */
declare class CogTileSampleCache {
    private readonly rangeFetcher;
    private readonly tileLoader?;
    private readonly persistentCache?;
    private readonly cache;
    /**
     * @param rangeFetcher — fetcher shared with the COG decoder.
     * @param maxEntries — maximum cached tiles before LRU eviction (`0`
     *        disables caching: every `get` decodes).
     * @param tileLoader — optional custom tile loader (e.g. a Web Worker
     *        decoder); defaults to main-thread `decodeCogTileSamples`.
     * @param persistentCache — optional cross-reload cache
     *        (`core/cog-idb-cache.ts`, IMPROVEMENTS 2.2): on an in-memory
     *        miss the persistent cache is consulted before decoding, and
     *        freshly decoded tiles are stored in it under the source
     *        metadata's ETag. Storage failures degrade to plain decoding.
     */
    constructor(rangeFetcher: RangeFetcher, maxEntries?: number, tileLoader?: CogTileLoader | undefined, persistentCache?: CogIdbCache | undefined);
    /** Number of entries currently held (for tests/diagnostics). */
    get size(): number;
    /** Drop every cached tile. In-flight promises are unaffected. */
    clear(): void;
    /**
     * Get (decoding on first use) the internal tile `(tx, ty)` of a source.
     * Coordinates are tile indices at the source's chosen resolution level.
     * Concurrent requests for the same tile coalesce onto one decode.
     */
    /** Cache key of one internal tile of `source` (url + overview level + indices). */
    private keyOf;
    get(source: PreparedRasterSource, tx: number, ty: number): Promise<DecodedSamplesTile>;
    /**
     * Look up one internal tile WITHOUT decoding: in-memory hit first,
     * then the persistent cache (a hit also warms the in-memory cache).
     * Returns `undefined` on any miss/failure — the caller decides how
     * to load it (e.g. a worker `rgba` job). Used by the imagery
     * provider's worker fast-path to serve tiles entirely from cache.
     */
    peek(source: PreparedRasterSource, tx: number, ty: number): Promise<DecodedSamplesTile | undefined>;
    /**
     * Store an externally decoded tile (e.g. one returned by a worker
     * `rgba` job) in the in-memory cache and, when configured, the
     * persistent cache under the source metadata's ETag. Persistent
     * failures are swallowed (best-effort, like every cache write here).
     */
    put(source: PreparedRasterSource, tx: number, ty: number, tile: DecodedSamplesTile): Promise<void>;
    /**
     * Populate `source.tiles` from the caches alone (no decoding) for
     * every internal tile overlapping `bbox`.
     *
     * @returns `true` when every needed tile was found (the source is
     *          then ready for `composeRasterTile`); `false` on the
     *          first miss — any tiles already placed stay harmless
     *          because the prepared source is per-request.
     */
    tryLoadSourceTiles(source: PreparedRasterSource, bbox: {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
    }): Promise<boolean>;
}
/**
 * Internal tile indices of `source` overlapping the native-coordinate
 * bounding box `bbox`, plus the 1-pixel margin bilinear sampling
 * needs (the same selection {@link loadSourceTiles} fetches).
 *
 * @param bbox — native CRS bounds [minX, minY, maxX, maxY] to cover.
 * @returns tile indices in row-major order (empty when disjoint).
 */
declare function overlappingTileCoords(source: PreparedRasterSource, bbox: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}): Array<{
    tx: number;
    ty: number;
}>;
/**
 * Fetch (through the cache) every internal tile of `source` overlapping the
 * given native-coordinate bounding box, plus a 1-pixel margin for bilinear
 * sampling, and store them on the prepared source.
 *
 * @param bbox — native CRS bounds [minX, minY, maxX, maxY] to cover.
 */
declare function loadSourceTiles(cache: CogTileSampleCache, source: PreparedRasterSource, bbox: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}): Promise<void>;
/**
 * Compose one output tile's RGBA bytes from prepared, tile-loaded sources.
 *
 * @param sources — 1 source (`mode: 'single'`) or 3 sources in R,G,B order
 *        (`mode: 'bands'`), each single-band.
 * @param mode — 'single' for one multi-band/grayscale/palette COG, 'bands'
 *        for a three-band composite from separate COGs.
 * @param nativeCoords — interleaved native (x, y) per output pixel,
 *        length `outputWidth * outputHeight * 2`, row-major.
 * @param uint16StretchMax — stretch ceiling for 16-bit samples (see
 *        `sampleToByte`); ignored for 8-bit sources.
 * @returns RGBA bytes, length `outputWidth * outputHeight * 4`.
 */
declare function composeRasterTile(options: {
    sources: PreparedRasterSource[];
    mode: 'single' | 'bands';
    nativeCoords: Float32Array;
    outputWidth: number;
    outputHeight: number;
    uint16StretchMax: number;
    demRender?: DemRenderOptions;
    bandMath?: BandMathOptions;
}): Uint8ClampedArray<ArrayBuffer>;
/**
 * Bilinearly sample a row-major height grid at fractional pixel-centre
 * coordinates `(gx, gy)` — the DEM resampling kernel used by
 * `CogTerrainProvider`. Neighbours that are missing (NaN) are excluded
 * and the weights renormalised; returns NaN when no valid neighbour exists.
 *
 * @param grid — row-major samples (NaN = missing).
 * @param gridWidth — grid width in pixels.
 * @param gridHeight — grid height in pixels.
 * @param gx — X in pixel-centre coordinates (0 = centre of leftmost pixel).
 * @param gy — Y in pixel-centre coordinates (0 = centre of topmost pixel).
 */
declare function sampleBilinearHeightGrid(grid: Float32Array, gridWidth: number, gridHeight: number, gx: number, gy: number): number;

/**
 * @module core/cog-worker
 *
 * Purpose:
 *   Phase 3 off-main-thread COG work: metadata parsing and tile decoding.
 *   The COG core decoder is pure TypeScript over `fetch` +
 *   `DecompressionStream`, so it already runs unchanged inside a Web
 *   Worker; this module adds the small message protocol that moves the
 *   expensive part (Range fetch + IFD parse + decompression + predictor
 *   undo + native JPEG/WebP decode) off the UI thread:
 *
 *   Data flow:
 *     main thread (`CogWorkerDecoder`) --request--> worker entry
 *       (`src/worker/cog-worker.ts`) --`runCogWorkerJob` (this module)-->
 *       `readCogMetadata` (metadata jobs) or `decodeCogTileSamples` /
 *       `decodeCogTileFloat32` (tile jobs) with the worker's own
 *       `RangeFetcher` --transferable ArrayBuffer--> main thread, where the
 *       typed array is rebuilt over the transferred buffer (zero copy).
 *
 * Key design decisions / invariants:
 *   - `TiffMetadata` and `CogOverview` are plain JSON-shaped data (numbers,
 *     arrays, small objects), so they cross the structured-clone boundary
 *     as-is; no custom serialisation is needed. The trade-off is one clone
 *     of the metadata per job (tile offset arrays can be a few thousand
 *     numbers — negligible next to a tile decode).
 *   - Results are transferred, not copied: decoded tiles already live in
 *     a fresh standalone `ArrayBuffer` in the common case, so that buffer
 *     is listed in the `postMessage` transfer list directly (zero copy);
 *     the copy fallback only runs when the typed array is a view into a
 *     larger buffer. The worker retains no reference after transfer.
 *   - Metadata is sent once per URL: the client omits `metadata` from tile
 *     jobs after the worker has it (tracked by object identity, and primed
 *     by `readMetadata`), and the worker caches it per `RangeFetcher`
 *     (a `WeakMap`, so worker entries and test doubles sharing one fetcher
 *     share the cache). Tile jobs whose metadata object changed are
 *     re-sent and refresh the cached copy.
 *   - Jobs are correlated by a monotonically increasing numeric `id`;
 *     concurrent decodes are supported and may complete out of order.
 *   - `runCogWorkerJob` never throws: decoder errors are returned as
 *     `{ ok: false, error }` responses and re-thrown as `Error` on the main
 *     thread, so a failing tile rejects exactly its own promise.
 *   - The worker owns its `RangeFetcher` (bounded concurrency + retries);
 *     the main-thread fetcher is not shared. Metadata jobs let providers
 *     parse headers in the worker too; tile jobs then omit the metadata
 *     (sent once per URL, cached worker-side — see above).
 *   - `rgba` jobs go one step further: the worker decodes the overlapping
 *     internal tiles (through its own long-lived `CogTileSampleCache`,
 *     keyed by its `RangeFetcher`) *and* runs the per-pixel resampling
 *     (`composeRasterTile` in `cog-rasterize.ts`), returning final RGBA
 *     bytes. The main thread then only wraps them in an `ImageBitmap`.
 *     The interleaved native coordinates cross as a transferred copy
 *     (the caller's array stays intact for reuse/fallback).
 *   - Bitmap replies (`preferBitmap`, IMPROVEMENTS 2.1): an `rgba` request
 *     may ask for the composed tile to also come back as a transferred
 *     `ImageBitmap`, so the main thread can hand it straight to Cesium
 *     without the `ImageData` wrap and byte copy. The worker draws into
 *     an `OffscreenCanvas` and calls `transferToImageBitmap()` — a canvas
 *     that has a rendering context cannot itself be transferred (HTML
 *     spec), which is why the reply carries an `ImageBitmap`. The reply
 *     carries the RGBA `data` bytes alongside the bitmap (two
 *     zero-copy transfers, one compose): the bytes let the imagery
 *     provider keep populating its final-tile byte cache, so revisits
 *     still skip the worker entirely. Negotiation is per job: workers
 *     without that support (older engines, Node test doubles) simply
 *     reply with bytes as before, and the client's `composeBitmap`
 *     wraps those locally — so old worker scripts and new clients
 *     (and vice versa) still interoperate.
 *   - `returnSamples` replies (item 3): an `rgba` request may also ask
 *     for *copies* of the decoded internal sample tiles used by the
 *     compose to ride back alongside the result, so the main thread
 *     can store them in its sample cache / persistent IndexedDB cache
 *     (closing the 2.2 gap where worker-composed tiles bypassed
 *     persistence). The worker copies each tile's buffer before
 *     transfer — its own cache keeps the originals — and the entry
 *     transfers every copy. Opt-in per job (`CogWorkerComposeParams.
 *     returnSamples`); older workers ignore the flag and simply reply
 *     without samples.
 *   - Concurrency across workers is the pool's job (`cog-worker-pool.ts`):
 *     a single worker still serialises CPU-bound decode+compose, so
 *     providers can be given a {@link CogWorkerPool} that spreads jobs
 *     over several workers (least-busy first). Each pool child is a full
 *     `CogWorkerDecoder` with its own send-once metadata tracking, so
 *     the protocol above holds per worker.
 */

/** Which COG task a worker job runs (metadata parse, tile decode, or full RGBA compose). */
type CogWorkerJobKind = 'samples' | 'float32' | 'metadata' | 'rgba';
/**
 * One source COG of an `rgba` job, as sent over the wire. `metadata` may
 * be omitted after the first job for a URL (send-once, cached worker-side
 * per `RangeFetcher` — same rule as tile jobs).
 */
interface CogWorkerRgbaSource {
    /** COG URL (the worker fetches it with its own RangeFetcher). */
    url: string;
    /** Parsed metadata; omitted once this worker has seen this exact object. */
    metadata?: TiffMetadata;
    /** Reduced-resolution level to sample (undefined = full resolution). */
    overview?: CogOverview;
    /** Lon/lat fallback bounds when the COG carries no georeferencing. */
    fallbackBounds?: {
        west: number;
        south: number;
        east: number;
        north: number;
    };
}
/**
 * Parameters of a full RGBA compose (`CogWorkerDecoder.composeRgba`):
 * decode every overlapping internal tile of each source and resample
 * them into one output tile, entirely in the worker.
 */
interface CogWorkerComposeParams {
    /** 1 source (`mode: 'single'`) or 3 single-band sources R,G,B (`mode: 'bands'`). */
    sources: RasterSourceSpec[];
    /** Composition mode (see `sources`). */
    mode: 'single' | 'bands';
    /**
     * Interleaved native-CRS (x, y) per output pixel, row-major, length
     * `outputWidth * outputHeight * 2`. A copy is transferred to the
     * worker; the caller's array is never detached.
     */
    nativeCoords: Float32Array;
    /** Output tile width in pixels (e.g. 256). */
    outputWidth: number;
    /** Output tile height in pixels (e.g. 256). */
    outputHeight: number;
    /** Stretch ceiling for >8-bit samples (see `sampleToByte`). */
    uint16StretchMax: number;
    /** Optional single-band DEM visualization (`colormap` / `hillshade`). */
    demRender?: DemRenderOptions;
    /** Optional two-band normalized spectral index (`NDVI`, `NDWI`, etc.). */
    bandMath?: BandMathOptions;
    /**
     * Also return copies of the decoded internal sample tiles used by
     * the compose (item 3), so the caller can persist them via its
     * sample/IndexedDB cache. Costs one copy+transfer per tile; only
     * set when persistence is enabled. Older workers ignore it.
     */
    returnSamples?: boolean;
}
/**
 * One decoded internal sample tile on the wire (`rgba` replies with
 * `returnSamples`, item 3). `data` is a standalone copy transferred
 * zero-copy by the worker entry — the worker-side cache keeps its
 * original, so a copy is made before transfer. `sourceIndex` indexes
 * `CogWorkerComposeParams.sources`; `(tileX, tileY)` are tile indices
 * at overview `level` (same keying as `CogTileSampleCache`).
 */
interface CogWorkerRgbaSampleWire {
    /** Index into the job's `sources` array. */
    sourceIndex: number;
    /** Internal tile column index at `level`. */
    tileX: number;
    /** Internal tile row index at `level`. */
    tileY: number;
    /** Overview level of the source resolution sampled (0 = full). */
    level: number;
    /** Tile width in pixels. */
    width: number;
    /** Tile height in pixels. */
    height: number;
    /** Samples per pixel. */
    samplesPerPixel: number;
    /** Effective bits per sample: 1/2/4, 8, 16, 32 or 64. */
    bitsPerSample: number;
    /** Effective sample format: 1 unsigned, 2 signed, 3 float. */
    sampleFormat: SampleFormat;
    /** Copied sample bytes, transferred zero-copy. */
    data: ArrayBuffer;
}
/**
 * One returned sample tile, decoded back to a
 * {@link DecodedSamplesTile} by the client (item 3), with the routing
 * information needed to store it in a sample cache by source index.
 */
interface CogWorkerReturnedSample {
    /** Index into the compose params' `sources` array. */
    sourceIndex: number;
    /** Internal tile column index at `level`. */
    tileX: number;
    /** Internal tile row index at `level`. */
    tileY: number;
    /** Overview level of the source resolution sampled (0 = full). */
    level: number;
    /** Decoded tile, same shape as `decodeCogTileSamples` results. */
    tile: DecodedSamplesTile;
}
/**
 * Result of a bitmap compose ({@link CogWorkerDecoderLike.composeBitmap}):
 * the ready-to-display bitmap plus, when available, the composed RGBA
 * bytes it was drawn from. Providers keep the bytes in their final-tile
 * cache so a revisit can re-wrap a fresh bitmap without a new worker job;
 * the bitmap itself is single-use (Cesium may close it).
 */
interface CogComposedTileBitmap {
    /** Composed tile as an `ImageBitmap` (`outputWidth` × `outputHeight` pixels). */
    bitmap: ImageBitmap;
    /**
     * Composed RGBA bytes (`outputWidth * outputHeight * 4` long) when the
     * worker sent them alongside the bitmap (the built-in worker does) or
     * wrapped a bytes-only reply locally; absent only when a custom
     * worker/decoder replied with a bitmap and no bytes.
     */
    rgba?: Uint8ClampedArray<ArrayBuffer>;
    /**
     * Decoded internal sample tiles used by the compose, when the job
     * set `returnSamples` (item 3) — for the caller's sample/persistent
     * cache. Absent for older workers and when not requested.
     */
    samples?: CogWorkerReturnedSample[];
}
/**
 * Result of {@link CogWorkerDecoderLike.composeRgbaWithSamples}:
 * composed RGBA bytes plus, when requested and supported, the decoded
 * internal sample tiles used by the compose (item 3).
 */
interface CogComposedTileRgba {
    /** Composed RGBA bytes (`outputWidth * outputHeight * 4`). */
    rgba: Uint8ClampedArray<ArrayBuffer>;
    /** Decoded internal tiles used by the compose, when available. */
    samples?: CogWorkerReturnedSample[];
}
/**
 * One decode job sent to the worker: decode the internal COG tile whose
 * top-left pixel sits at (`tileX`, `tileY`) pixels, at `overview` resolution
 * (full resolution when `overview` is undefined).
 */
interface CogWorkerDecodeRequest {
    /** Correlation id, unique per in-flight job (assigned by the client). */
    id: number;
    /** Decode path: raw typed samples (`samples`) or Float32 heights (`float32`). */
    kind: CogWorkerJobKind;
    /** COG URL (the worker fetches it with its own RangeFetcher). */
    url: string;
    /**
     * Parsed TIFF metadata of the COG (structured-cloneable plain data).
     * Required on the first `samples`/`float32` job per URL (or primed by a
     * `metadata` job); later jobs for the same fetcher may omit it and the
     * worker reuses its cached copy. Ignored for `metadata` jobs (the
     * worker parses the header itself).
     */
    metadata?: TiffMetadata;
    /** Reduced-resolution level to decode, or undefined for full resolution. */
    overview?: CogOverview;
    /** X position in pixels of the internal tile within the chosen level. */
    tileX: number;
    /** Y position in pixels of the internal tile within the chosen level. */
    tileY: number;
    /** Source COGs (`rgba` jobs only): 1 in single mode, 3 (R,G,B) in bands mode. */
    sources?: CogWorkerRgbaSource[];
    /** Composition mode (`rgba` jobs only). */
    mode?: 'single' | 'bands';
    /**
     * Native coordinates as a standalone `ArrayBuffer` of Float32 pairs
     * (`rgba` jobs only). Sent as a transferred copy — see
     * {@link CogWorkerComposeParams.nativeCoords}.
     */
    nativeCoords?: ArrayBuffer;
    /** Output tile width in pixels (`rgba` jobs only). */
    outputWidth?: number;
    /** Output tile height in pixels (`rgba` jobs only). */
    outputHeight?: number;
    /** Stretch ceiling for >8-bit samples (`rgba` jobs only). */
    uint16StretchMax?: number;
    demRender?: DemRenderOptions;
    bandMath?: BandMathOptions;
    /**
     * Request an `ImageBitmap` reply (`rgba` jobs only, IMPROVEMENTS 2.1).
     * Workers without `OffscreenCanvas.transferToImageBitmap` ignore it
     * and reply with `data` bytes. Set by `composeBitmap`; `composeRgba`
     * always requests bytes.
     */
    preferBitmap?: boolean;
    /**
     * Return copies of the decoded internal sample tiles used by the
     * compose (`rgba` jobs only, item 3). Set via
     * `CogWorkerComposeParams.returnSamples`; ignored by older workers.
     */
    returnSamples?: boolean;
}
/**
 * Worker reply for one job. On success `data` holds the decoded samples as a
 * standalone `ArrayBuffer` (transferred, zero copy) whose element type is
 * implied by `kind` + `bitsPerSample`; on failure `error` carries the
 * decoder's message.
 */
interface CogWorkerDecodeResponse {
    /** Correlation id echoed from the request. */
    id: number;
    /** True when the tile decoded successfully. */
    ok: boolean;
    /** Decode path that produced this response. */
    kind: CogWorkerJobKind;
    /** Tile width in pixels (success only). */
    width?: number;
    /** Tile height in pixels (success only). */
    height?: number;
    /** Samples per pixel (`samples` jobs only). */
    samplesPerPixel?: number;
    /** Effective bits per sample (`samples` jobs only): 1/2/4, 8, 16, 32 or 64. */
    bitsPerSample?: number;
    /** Effective sample format (`samples` jobs only): 1 unsigned, 2 signed, 3 float. */
    sampleFormat?: SampleFormat;
    /** Parsed metadata (`metadata` jobs only), plain structured-cloneable data. */
    metadata?: TiffMetadata;
    /** Decoded tile bytes, transferable (success only). */
    data?: ArrayBuffer;
    /**
     * Composed tile as a transferred `ImageBitmap` (`rgba` jobs with
     * `preferBitmap` only, success only; produced worker-side via
     * `OffscreenCanvas.transferToImageBitmap()` — a canvas with a 2d
     * context cannot be transferred itself). The built-in worker sends
     * `data` bytes alongside it (one compose, two zero-copy transfers)
     * so the client can both display the bitmap and cache the bytes;
     * `data` is absent only for custom workers replying bitmap-only.
     */
    bitmap?: ImageBitmap;
    /**
     * Copied decoded internal sample tiles (`rgba` jobs with
     * `returnSamples` only, success only, item 3). Each `data` buffer
     * is transferred by the worker entry alongside `data`/`bitmap`.
     */
    samples?: CogWorkerRgbaSampleWire[];
    /** Decoder error message (failure only). */
    error?: string;
}
/**
 * Minimal structural subset of the browser `Worker` interface used by
 * {@link CogWorkerDecoder}. Declared structurally (instead of naming the DOM
 * `Worker` type) so the client also accepts test doubles and Node-style
 * worker shims.
 */
interface CogWorkerLike {
    /** Send a message to the worker, optionally transferring listed buffers. */
    postMessage(message: unknown, transfer?: Transferable[]): void;
    /** Register a `message` listener. */
    addEventListener(type: 'message', listener: (event: {
        data: unknown;
    }) => void): void;
    /** Remove a previously registered `message` listener. */
    removeEventListener(type: 'message', listener: (event: {
        data: unknown;
    }) => void): void;
    /** Terminate the worker (optional in test doubles). */
    terminate?: () => void;
}

/**
 * Common surface of a COG decode client usable by the Cesium providers:
 * a single-worker {@link CogWorkerDecoder} or a multi-worker
 * {@link CogWorkerPool} (`cog-worker-pool.ts`). Providers accept this
 * interface so callers can parallelise decode+compose across workers
 * without changing provider code.
 */
interface CogWorkerDecoderLike {
    /** Decode one internal tile into raw typed samples (see `decodeCogTileSamples`). */
    decodeSamples(url: string, metadata: TiffMetadata, tileX: number, tileY: number, overview?: CogOverview): Promise<DecodedSamplesTile>;
    /** Decode one Float32 elevation tile (see `decodeCogTileFloat32`). */
    decodeFloat32(url: string, metadata: TiffMetadata, tileX: number, tileY: number, overview?: CogOverview): Promise<DecodedFloatTile>;
    /** Parse one COG's header/metadata in the worker (see `readCogMetadata`). */
    readMetadata(url: string): Promise<TiffMetadata>;
    /**
     * Full RGBA compose in the worker: decode the overlapping internal
     * tiles of every source and resample them into RGBA bytes, returning
     * transferable-ready `Uint8ClampedArray` bytes (4 per output pixel).
     */
    composeRgba(params: CogWorkerComposeParams): Promise<Uint8ClampedArray<ArrayBuffer>>;
    /**
     * Full RGBA compose like {@link composeRgba}, but the result also
     * comes back as an `ImageBitmap` the worker produced via
     * `OffscreenCanvas.transferToImageBitmap()` (IMPROVEMENTS 2.1),
     * avoiding a main-thread `ImageData` wrap and byte copy for display.
     * Optional on this interface so custom `CogWorkerDecoderLike` doubles
     * keep compiling; built-in clients (`CogWorkerDecoder`,
     * `CogWorkerPool`) implement it. Rejects when neither the worker nor
     * the local wrap-around can produce a bitmap — callers fall back to
     * {@link composeRgba}.
     */
    composeBitmap?(params: CogWorkerComposeParams): Promise<CogComposedTileBitmap>;
    /**
     * Full RGBA compose like {@link composeRgba}, additionally returning
     * the decoded internal sample tiles used by the compose when
     * `params.returnSamples` is set (item 3), so the caller can persist
     * them in its sample/IndexedDB cache. Optional on this interface
     * (custom doubles may lack it); built-in clients implement it.
     */
    composeRgbaWithSamples?(params: CogWorkerComposeParams): Promise<CogComposedTileRgba>;
    /** Release the underlying worker(s); the client must not be used afterwards. */
    dispose(): void;
}
/**
 * Main-thread client for the COG decode worker. Sends decode jobs to a
 * worker and resolves each with the decoded tile rebuilt over the
 * transferred buffer — same result shapes as the direct core decoders
 * (`decodeCogTileSamples` / `decodeCogTileFloat32`), so providers can swap
 * the main-thread path for this client without other changes.
 */
declare class CogWorkerDecoder implements CogWorkerDecoderLike {
    private readonly worker;
    private readonly pending;
    private nextId;
    private disposed;
    /**
     * Metadata objects already sent to the worker, by URL. Providers reuse
     * one parsed metadata object per COG, so after the first tile job (or a
     * `readMetadata` call, which primes this map) later jobs omit the
     * metadata payload instead of structured-cloning its tile-offset arrays
     * on every post. A different metadata object for the same URL is sent
     * again and refreshes the worker-side cache.
     */
    private readonly sentMetadata;
    private readonly onMessage;
    /** @param worker — a browser `Worker` running `dist/cog-worker.js` (or a test double). */
    constructor(worker: CogWorkerLike);
    /**
     * Return the metadata to embed in a tile job for `url`: the object
     * itself the first time this decoder sends it, `undefined` afterwards
     * (the worker already cached that exact object).
     */
    private metadataToSend;
    /** Send one job and await its response payload, optionally transferring buffers. */
    private send;
    /**
     * Decode one internal tile into raw typed samples, in the worker.
     * Mirrors `decodeCogTileSamples` (same parameters after the fetcher).
     */
    decodeSamples(url: string, metadata: TiffMetadata, tileX: number, tileY: number, overview?: CogOverview): Promise<DecodedSamplesTile>;
    /**
     * Decode one Float32 elevation tile, in the worker.
     * Mirrors `decodeCogTileFloat32` (same parameters after the fetcher).
     */
    decodeFloat32(url: string, metadata: TiffMetadata, tileX: number, tileY: number, overview?: CogOverview): Promise<DecodedFloatTile>;
    /**
     * Compose one output tile's RGBA bytes entirely in the worker: the
     * worker decodes the overlapping internal tiles of each source (its
     * own sample cache) and runs the per-pixel resampling, so neither the
     * Range fetches nor the bilinear loop touch the main thread. Result
     * bytes are byte-identical to running `loadSourceTiles` +
     * `composeRasterTile` locally with the same parameters.
     *
     * The native coordinates are copied once and the copy's buffer is
     * transferred (zero-copy handover worker-side); `params.nativeCoords`
     * itself is never detached and stays usable by the caller.
     *
     * @param params — sources, mode, native coordinates and output size.
     * @returns RGBA bytes, `outputWidth * outputHeight * 4` long.
     */
    composeRgba(params: CogWorkerComposeParams): Promise<Uint8ClampedArray<ArrayBuffer>>;
    /**
     * Full RGBA compose like {@link composeRgba}, additionally returning
     * the decoded internal sample tiles when `params.returnSamples` is
     * set (item 3): each returned tile is rebuilt over its transferred
     * buffer (with the source metadata's `extraSamples` attached, like
     * {@link decodeSamples}) and routed by `sourceIndex`/`tileX`/`tileY`.
     * Older workers that ignore the flag yield `samples: undefined`.
     *
     * @param params — compose inputs (see {@link CogWorkerComposeParams}).
     * @returns the composed bytes and any returned sample tiles.
     */
    composeRgbaWithSamples(params: CogWorkerComposeParams): Promise<CogComposedTileRgba>;
    /**
     * Rebuild returned sample tiles (`rgba` replies, item 3) into
     * {@link DecodedSamplesTile}s routed by source index.
     *
     * @returns the tiles, or `undefined` when the reply carried none.
     */
    private decodeReturnedSamples;
    /**
     * Full RGBA compose like {@link composeRgba}, additionally returning
     * an `ImageBitmap` (IMPROVEMENTS 2.1): the worker draws the composed
     * pixels into an `OffscreenCanvas`, converts it with
     * `transferToImageBitmap()`, and transfers the bitmap — so the main
     * thread skips the `ImageData` wrap and byte copy for display. The
     * composed bytes ride along (`rgba`) for callers that cache tiles.
     *
     * Negotiation is per job: if the worker cannot produce a bitmap (or
     * is an older build) it replies with bytes only, which are wrapped
     * into a local `ImageBitmap` here via `createImageBitmap(ImageData)`
     * (over a copy, keeping the returned `rgba` pristine for caching).
     * Rejects when neither path is possible (no `createImageBitmap`) —
     * callers fall back to {@link composeRgba}.
     *
     * @param params — sources, mode, native coordinates and output size.
     * @returns the bitmap (`outputWidth` × `outputHeight` pixels) and, when
     *          available, the RGBA bytes it was drawn from.
     */
    composeBitmap(params: CogWorkerComposeParams): Promise<CogComposedTileBitmap>;
    /**
     * Shared `rgba` job sender behind {@link composeRgba} /
     * {@link composeBitmap}. Copies + transfers the native coordinates
     * (caller's array stays intact) and applies send-once metadata.
     *
     * @param params — compose inputs (see {@link CogWorkerComposeParams}).
     * @param preferBitmap — ask the worker for a bitmap reply (2.1).
     * @returns the raw worker response (`data` bytes and/or `bitmap`).
     */
    private sendCompose;
    /**
     * Parse one COG's header/metadata in the worker (Range reads + IFD parse
     * off the main thread). Mirrors `readCogMetadata` (same result shape).
     *
     * @param url — COG URL to parse.
     */
    readMetadata(url: string): Promise<TiffMetadata>;
    /**
     * Reject every pending job, detach the message listener and terminate the
     * underlying worker. The decoder must not be used afterwards.
     */
    dispose(): void;
}
/**
 * Create a {@link CogWorkerDecoder} backed by a real Web Worker loaded from
 * `workerUrl` (typically `dist/cog-worker.js` from this package's build).
 *
 * @param workerUrl — URL of the built worker script.
 * @throws when the runtime has no `Worker` global (e.g. Node.js tests —
 *         use a {@link CogWorkerLike} test double there instead).
 */
declare function createCogWorkerDecoder(workerUrl: string | URL): CogWorkerDecoder;

export { prepareRasterSource as $, COG_IDB_DB_NAME as C, GEOGRAPHIC_WGS84 as G, PlanarConfiguration as H, TiffCompression as K, TiffType as M, cogIdbMetadataKey as N, cogIdbTileKey as O, PhotometricInterpretation as P, composeRasterTile as Q, SampleFormat as S, TiffByteOrder as T, computeTileNativeCoords as U, createCogWorkerDecoder as V, createIndexedDbCogIdbStore as W, createMemoryCogIdbStore as X, crsFromGeoKeys as Y, loadSourceTiles as Z, overlappingTileCoords as _, COG_IDB_DEFAULT_MAX_ENTRIES as a, projectLonLat as a0, resolveCogIdbCache as a1, sampleBilinearHeightGrid as a2, unprojectToLonLat as a3, utmCrsFromEpsg as a4, COG_IDB_DEFAULT_TTL_MS as b, COG_IDB_STORE_NAME as c, CogIdbCache as h, CogTileSampleCache as p, CogWorkerDecoder as t };
export type { DecodedSamplesTile as A, BandMathOptions as B, DecodedFloatTile as D, DecodedTile as E, DemRenderOptions as F, IfdEntry as I, PreparedRasterSource as J, TiffMetadata as L, RasterSourceSpec as R, CogComposedTileBitmap as d, CogComposedTileRgba as e, CogCrs as f, CogCrsKind as g, CogIdbCacheOptions as i, CogIdbEntry as j, CogIdbEntryKind as k, CogIdbHeightTile as l, CogIdbStore as m, CogOverview as n, CogTileLoader as o, CogWorkerComposeParams as q, CogWorkerDecodeRequest as r, CogWorkerDecodeResponse as s, CogWorkerDecoderLike as u, CogWorkerJobKind as v, CogWorkerLike as w, CogWorkerReturnedSample as x, CogWorkerRgbaSampleWire as y, CogWorkerRgbaSource as z };
