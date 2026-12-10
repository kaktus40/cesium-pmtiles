/**
 * @module core/cog-decoder
 *
 * Purpose:
 *   Pure TypeScript decoder for TIFF / Cloud Optimized GeoTIFF (COG) files.
 *   Reads the TIFF header and IFD (Image File Directory) to locate internal
 *   tiles, fetches individual tiles via HTTP Range requests, and decompresses
 *   them into RGBA pixel arrays ready for CesiumJS ImageBitmap creation.
 *
 * Data flow:
 *   1. `readCogMetadata(url, rangeFetcher)` — fetches the first 8 KiB, then
 *      parses the TIFF header and IFD chain, fetching any IFD or tag array
 *      located beyond that window with dedicated Range requests (large
 *      public COGs such as ESA WorldCover need this), and returns
 *      `TiffMetadata` (tile layout, compression, predictor, georeferencing,
 *      overviews, optional palette ColorMap).
 *   2. `decodeCogTile(...)` / `decodeCogTileFloat32(...)` — computes the COG
 *      internal tile offset from (tileX, tileY), fetches only that tile's
 *      bytes via HTTP Range, decompresses (`cog-decompress.ts`), undoes the
 *      TIFF predictor (`cog-predictor.ts`), and returns RGBA pixels
 *      (imagery) or Float32 heights (terrain).
 *
 * Key design decisions / invariants:
 *   - Zero DOM / CesiumJS dependency — pure core module, reusable in workers.
 *   - Only little-endian TIFF ("II") is supported (the vast majority of COGs).
 *   - Compression supported: None (1), LZW (5), Deflate (8, via
 *     DecompressionStream), and PackBits (32773).
 *   - Predictors supported: 1 (none), 2 (integer differencing), 3 (floating
 *     point, single-band Float32).
 *   - Tiled TIFF only, using standard tags 322 (TileWidth), 323 (TileLength),
 *     324 (TileOffsets) and 325 (TileByteCounts).
 *   - Overviews are read from the GDAL COG IFD chain (next-IFD pointers,
 *     tag 254 = 1 on reduced-resolution IFDs) and exposed as
 *     `metadata.overviews`; see `selectOverview`.
 *   - All byte offsets are read with DataView for correct endianness.
 *   - Photometric RGB (2), Palette (3, via the ColorMap tag 320 — e.g. ESA
 *     WorldCover land-cover COGs) and BlackIsZero (1) / Grayscale are handled.
 *   - Sample depths: 8-bit and unsigned 16-bit (e.g. Sentinel-2 reflectance
 *     bands, composed via `decodeCogTileSamples` + `cog-resample.ts`), plus
 *     single-band Float32 for terrain (`decodeCogTileFloat32`).
 *   - The GeoKey directory (tags 34735/34736) is parsed into `metadata.crs`
 *     (EPSG:4326 geographic, UTM/transverse Mercator, EPSG:3857) — see
 *     `cog-projection.ts`.
 *   - PlanarConfiguration Chunky (1) is assumed.
 */

import {
  CogOverview,
  DecodedFloatTile,
  IfdEntry,
  PhotometricInterpretation,
  PlanarConfiguration,
  SampleFormat,
  TiffByteOrder,
  TiffCompression,
  TiffMetadata,
  TiffType,
  DecodedTile,
} from './cog-types';
import { crsFromGeoKeys } from './cog-projection';
import {
  cogTileIndex,
  convertTileToRgba,
  fetchDecompressedCogTile,
  fetchTypedTileSamples,
} from './cog-samples';
export { decodeCogTileSamples } from './cog-samples';
import { decompressTile } from './cog-decompress';
import { undoPredictor3 } from './cog-predictor';
import { RangeFetcher } from './range-fetcher';
import {
  IFD_ENTRY_SIZE,
  decodeIfdValues,
  findIfdEntry,
  readUint16,
  readUint32,
  resolveIfdValue,
  tiffTypeSize,
} from './cog-ifd';
export {
  cogExtentToPixels,
  getCogBounds,
  getCogCrs,
  getCogLonLatBounds,
  nativePixelSizeAtLevel,
  selectOverview,
  selectOverviewByNativePixelSize,
} from './cog-geo';

const MAX_HEADER_FETCH_BYTES = 8 * 1024; // initial window; the rest is fetched on demand

/**
 * Extract metadata (width, height, compression, tile layout, georeferencing,
 * overviews, palette) from a COG fetched via HTTP Range. Starts with the
 * first 8 KiB, then fetches any IFD or externally-stored tag array located
 * beyond that window with dedicated Range requests.
 */
export async function readCogMetadata(
  url: string,
  rangeFetcher: RangeFetcher,
): Promise<TiffMetadata> {
  const result = await rangeFetcher.fetchRange(url, 0n, BigInt(MAX_HEADER_FETCH_BYTES - 1));
  if (!result || !result.data) {
    throw new Error(`Failed to read COG header from ${url}`);
  }
  const buffer = result.data;
  const view = new DataView(buffer);

  // TIFF header: 2 bytes byte order, 2 bytes magic (42), 4 bytes IFD offset.
  const byteOrder = readUint16(view, 0);
  if (byteOrder !== TiffByteOrder.LittleEndian) {
    throw new Error(
      `Only little-endian TIFF ("II") is supported. Got byte order 0x${byteOrder.toString(16)}.`,
    );
  }
  const magic = readUint16(view, 2);
  if (magic !== 42) {
    throw new Error(`Invalid TIFF magic number: ${magic}. Expected 42.`);
  }
  const firstIfdOffset = readUint32(view, 4);

  // On-demand byte reader: the first 8 KiB window covers small COGs entirely,
  // but large real-world COGs (e.g. 36000x36000 ESA WorldCover, with 1296-entry
  // TileOffsets arrays and per-IFD ColorMaps) place IFDs and tag values well
  // beyond it. Any read outside already-fetched windows issues a dedicated
  // HTTP Range fetch for exactly the needed bytes and caches the window.
  const windows: { start: number; data: Uint8Array }[] = [
    { start: 0, data: new Uint8Array(result.data) },
  ];
  const readBytes = async (offset: number, length: number): Promise<Uint8Array> => {
    for (const w of windows) {
      if (offset >= w.start && offset + length <= w.start + w.data.length) {
        return w.data.subarray(offset - w.start, offset - w.start + length);
      }
    }
    const fetched = await rangeFetcher.fetchRange(
      url,
      BigInt(offset),
      BigInt(offset + length - 1),
    );
    if (!fetched || !fetched.data) {
      throw new Error(
        `Failed to fetch COG metadata bytes ${offset}-${offset + length - 1} from ${url}`,
      );
    }
    const data = new Uint8Array(fetched.data);
    windows.push({ start: offset, data });
    return data;
  };

  /** Parse the IFD at `ifdOffset`, fetching its bytes if outside the cache. */
  const parseIfdAt = async (ifdOffset: number): Promise<IfdEntry[]> => {
    const countBytes = await readBytes(ifdOffset, 2);
    const numEntries = readUint16(
      new DataView(countBytes.buffer, countBytes.byteOffset, countBytes.byteLength),
      0,
    );
    const bytes = await readBytes(ifdOffset, 2 + numEntries * IFD_ENTRY_SIZE);
    const ifdView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const parsedEntries: IfdEntry[] = [];
    let offset = 2;
    for (let i = 0; i < numEntries; i++) {
      parsedEntries.push({
        tag: readUint16(ifdView, offset),
        type: readUint16(ifdView, offset + 2) as TiffType,
        count: readUint32(ifdView, offset + 4),
        valueOffset: readUint32(ifdView, offset + 8),
      });
      offset += IFD_ENTRY_SIZE;
    }
    return parsedEntries;
  };

  /**
   * Resolve an IFD entry's values, fetching them via Range when stored at a
   * file offset outside the cached windows. Inline values (<= 4 bytes) need
   * no fetch.
   */
  const resolveValues = async (entry: IfdEntry | undefined): Promise<number[]> => {
    if (!entry) return [];
    const totalBytes = entry.count * tiffTypeSize(entry.type);
    if (totalBytes <= 4) {
      // Inline in the 4-byte value/offset field: `resolveIfdValue` ignores
      // the buffer argument in this branch.
      return resolveIfdValue(new ArrayBuffer(0), entry).values;
    }
    const bytes = await readBytes(entry.valueOffset, totalBytes);
    return decodeIfdValues(bytes, entry.type, entry.count);
  };

  const valueOf = async (
    ifdEntries: IfdEntry[],
    tag: number,
    defaultValue: number,
  ): Promise<number> => {
    const values = await resolveValues(findIfdEntry(ifdEntries, tag));
    return values[0] ?? defaultValue;
  };

  const valuesOf = async (ifdEntries: IfdEntry[], tag: number): Promise<number[]> =>
    resolveValues(findIfdEntry(ifdEntries, tag));

  const entries = await parseIfdAt(firstIfdOffset);

  const width = await valueOf(entries, 256, 0); // ImageWidth
  const height = await valueOf(entries, 257, 0); // ImageLength
  const bitsPerSample = await valuesOf(entries, 258); // BitsPerSample
  const samplesPerPixel = await valueOf(entries, 277, 1); // SamplesPerPixel
  const compression = await valueOf(entries, 259, 1); // Compression
  const photometric = await valueOf(entries, 262, 1); // PhotometricInterpretation
  const planarConfiguration = await valueOf(entries, 284, 1); // PlanarConfiguration

  // Tile dimensions (Tiled TIFF tags 322/323)
  const tileWidth = await valueOf(entries, 322, width); // TileWidth
  const tileLength = await valueOf(entries, 323, height); // TileLength

  // Tile offsets and byte counts (Tiled TIFF tags 324/325). For large images
  // these arrays are thousands of entries and live beyond the first window.
  const tileOffsets = await valuesOf(entries, 324);
  const tileByteCounts = await valuesOf(entries, 325);

  // ColorMap (tag 320), present for paletted images (photometric = 3).
  const colorMap = await valuesOf(entries, 320);

  // Sample format (1=unsigned, 2=signed, 3=float)
  const sampleFormat = await valuesOf(entries, 339);

  // Predictor (317): 1=none, 2=horizontal differencing, 3=floating point.
  const predictor = await valueOf(entries, 317, 1);

  // GDAL_NODATA (42113, ASCII): e.g. "-9999" or "nan". Parsed leniently:
  // an unparseable sentinel yields `undefined` rather than failing.
  let noDataValue: number | undefined;
  const noDataEntry = findIfdEntry(entries, 42113);
  if (noDataEntry) {
    let noDataBytes: Uint8Array;
    if (noDataEntry.count <= 4) {
      const inlineBytes = new Uint8Array(4);
      new DataView(inlineBytes.buffer).setUint32(0, noDataEntry.valueOffset, true);
      noDataBytes = inlineBytes.subarray(0, noDataEntry.count);
    } else {
      noDataBytes = await readBytes(noDataEntry.valueOffset, noDataEntry.count);
    }
    const text = new TextDecoder().decode(noDataBytes);
    const parsed = Number.parseFloat(text.replace(/\0.*$/s, '').trim());
    if (Number.isFinite(parsed)) noDataValue = parsed;
  }

  // Georeferencing: ModelPixelScaleTag (33550, doubles) + ModelTiepointTag
  // (33922, doubles: rasterX, rasterY, rasterZ, worldX, worldY, worldZ).
  const scaleValues = await valuesOf(entries, 33550);
  const pixelScale =
    scaleValues.length >= 2
      ? { x: scaleValues[0] ?? 0, y: scaleValues[1] ?? 0, z: scaleValues[2] ?? 0 }
      : undefined;
  const tieValues = await valuesOf(entries, 33922);
  const origin =
    tieValues.length >= 5 && pixelScale
      ? {
          lon: (tieValues[3] ?? 0) - (tieValues[0] ?? 0) * pixelScale.x,
          lat: (tieValues[4] ?? 0) + (tieValues[1] ?? 0) * pixelScale.y,
        }
      : undefined;

  // Coordinate reference system: GeoKey directory (34735, SHORT) + double
  // parameters (34736, DOUBLE). This is how projected COGs (e.g. Sentinel-2
  // tiles in UTM EPSG:32631) declare that `origin`/`pixelScale` are in
  // metres rather than degrees. Absent GeoKeys -> callers assume EPSG:4326.
  const geoKeyDirectory = await valuesOf(entries, 34735);
  const geoKeyDoubles = await valuesOf(entries, 34736);
  const crs =
    geoKeyDirectory.length > 0 ? crsFromGeoKeys(geoKeyDirectory, geoKeyDoubles) : undefined;

  const metadata: TiffMetadata = {
    width,
    height,
    bitsPerSample,
    samplesPerPixel,
    compression: compression as TiffCompression,
    photometric: photometric as PhotometricInterpretation,
    planarConfiguration: planarConfiguration as PlanarConfiguration,
    sampleFormat,
    predictor,
    ...(noDataValue !== undefined ? { noDataValue } : {}),
    tileWidth,
    tileLength,
    tileOffsets,
    tileByteCounts,
    ...(colorMap.length > 0 ? { colorMap } : {}),
    ...(pixelScale ? { pixelScale } : {}),
    ...(origin ? { origin } : {}),
    ...(crs ? { crs } : {}),
  };

  // Overview chain: GDAL COGs link reduced-resolution IFDs through the
  // next-IFD pointer (tag 254 NewSubfileType = 1 on overview IFDs). Each IFD
  // and its tag arrays are fetched on demand, so the chain may freely leave
  // the initial 8 KiB window (as in large public COGs).
  const readNextIfdOffset = async (
    ifdOffset: number,
    ifdEntries: IfdEntry[],
  ): Promise<number> => {
    const ptrBytes = await readBytes(ifdOffset + 2 + ifdEntries.length * IFD_ENTRY_SIZE, 4);
    return readUint32(
      new DataView(ptrBytes.buffer, ptrBytes.byteOffset, ptrBytes.byteLength),
      0,
    );
  };
  const overviews: CogOverview[] = [];
  let nextIfdOffset = await readNextIfdOffset(firstIfdOffset, entries);
  let overviewLevel = 1;
  while (nextIfdOffset > 0 && overviewLevel <= 10) {
    const overviewEntries = await parseIfdAt(nextIfdOffset);
    const overviewColorMap = await valuesOf(overviewEntries, 320);
    overviews.push({
      level: overviewLevel,
      ifdOffset: nextIfdOffset,
      width: await valueOf(overviewEntries, 256, 0),
      height: await valueOf(overviewEntries, 257, 0),
      tileWidth: await valueOf(overviewEntries, 322, 0),
      tileLength: await valueOf(overviewEntries, 323, 0),
      tileOffsets: await valuesOf(overviewEntries, 324),
      tileByteCounts: await valuesOf(overviewEntries, 325),
      ...(overviewColorMap.length > 0 ? { colorMap: overviewColorMap } : {}),
    });
    nextIfdOffset = await readNextIfdOffset(nextIfdOffset, overviewEntries);
    overviewLevel++;
  }
  if (overviews.length > 0) {
    metadata.overviews = overviews;
  }

  return metadata;
}

// (Internal-tile sample fetching lives in cog-samples.ts.)

/**
 * Decode a single COG internal tile into Float32 elevation samples.
 * Intended for single-band DEM (digital elevation model) COGs used as terrain.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata; must be 32-bit float, 1 sample/pixel.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @throws if the COG is not single-band Float32, or predictor 2 is set
 *         (invalid for floating-point data).
 */
export async function decodeCogTileFloat32(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  cogTileX: number,
  cogTileY: number,
  overview?: CogOverview,
): Promise<DecodedFloatTile> {
  const bits = metadata.bitsPerSample[0] ?? 0;
  if (bits !== 32) {
    throw new Error(
      `decodeCogTileFloat32 requires 32 bits per sample. Got ${bits} bits. ` +
        'Use decodeCogTile for 8-bit imagery COGs.',
    );
  }
  if ((metadata.sampleFormat[0] ?? SampleFormat.Unsigned) !== SampleFormat.Float) {
    throw new Error(
      `decodeCogTileFloat32 requires float samples (SampleFormat 3). Got ${metadata.sampleFormat[0]}.`,
    );
  }
  if (metadata.samplesPerPixel !== 1) {
    throw new Error(
      `decodeCogTileFloat32 requires a single-band COG. Got ${metadata.samplesPerPixel} samples per pixel.`,
    );
  }

  const imgWidth = overview?.width ?? metadata.width;
  const tileW = overview?.tileWidth ?? metadata.tileWidth;
  const tileL = overview?.tileLength ?? metadata.tileLength;
  const offsets = overview?.tileOffsets ?? metadata.tileOffsets;
  const byteCounts = overview?.tileByteCounts ?? metadata.tileByteCounts;
  const tileIndex = cogTileIndex(imgWidth, tileW, tileL, cogTileX, cogTileY);
  if (tileIndex >= offsets.length) {
    throw new Error(
      `Tile index ${tileIndex} out of range (${offsets.length} tiles).`,
    );
  }

  const decompressed = await fetchDecompressedCogTile(
    url,
    rangeFetcher,
    metadata,
    offsets,
    byteCounts,
    tileIndex,
  );

  let heights: Float32Array;
  if (metadata.predictor === 3) {
    heights = undoPredictor3(decompressed, tileW, tileL, metadata.samplesPerPixel);
  } else if (metadata.predictor === 2) {
    throw new Error(
      'TIFF predictor 2 (horizontal differencing) is invalid for Float32 data. ' +
        'Regenerate the COG with PREDICTOR=3 (GDAL default for floats) or PREDICTOR=1.',
    );
  } else {
    // Predictor 1: samples are stored directly as little-endian floats.
    // Copy into a standalone buffer so the Float32Array view is aligned.
    const expected = tileW * tileL * 4;
    if (decompressed.length < expected) {
      throw new Error(
        `Float32 tile data too short (${decompressed.length} bytes, expected >= ${expected}).`,
      );
    }
    const copy = new Uint8Array(expected);
    copy.set(decompressed.subarray(0, expected));
    heights = new Float32Array(copy.buffer);
  }

  return { width: tileW, height: tileL, heights, sourceWidth: tileW, sourceHeight: tileL };
}

/**
 * Decode a single COG internal tile into RGBA pixels.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @param options — `uint16StretchMax`: sample value mapped to 255 for
 *        16-bit COGs (default 65535 = full range). 8-bit COGs ignore it.
 */
export async function decodeCogTile(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  cogTileX: number,
  cogTileY: number,
  overview?: CogOverview,
  options?: { uint16StretchMax?: number },
): Promise<DecodedTile> {
  const samples = await fetchTypedTileSamples(
    url,
    rangeFetcher,
    metadata,
    cogTileX,
    cogTileY,
    overview,
  );
  if (metadata.predictor === 3) {
    throw new Error(
      'TIFF predictor 3 (floating point) produces Float32 samples, which cannot be ' +
        'converted to RGBA bytes here; use decodeCogTileSamples or decodeCogTileFloat32.',
    );
  }

  const rgba = convertTileToRgba(
    samples,
    metadata.photometric,
    overview?.colorMap ?? metadata.colorMap,
    options?.uint16StretchMax ?? 65535,
  );

  return {
    width: samples.width,
    height: samples.height,
    rgba,
    sourceWidth: samples.width,
    sourceHeight: samples.height,
  };
}
