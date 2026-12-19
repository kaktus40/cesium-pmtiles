/**
 * @module core/cog-decoder
 *
 * Purpose:
 *   Pure TypeScript decoder for TIFF / Cloud Optimized GeoTIFF (COG) files.
 *   Reads the TIFF header and IFD chain to locate internal blocks, fetches
 *   individual blocks via HTTP Range requests, and decompresses them into
 *   RGBA pixels (imagery), raw typed samples, or numeric heights (terrain).
 *
 * Data flow:
 *   1. `readCogMetadata(url, rangeFetcher)` — fetches the first 8 KiB, then
 *      parses the TIFF header (classic or BigTIFF, either byte order) and
 *      the IFD chain, fetching any IFD or tag array beyond that window on
 *      demand via Range, and returns `TiffMetadata`.
 *   2. `decodeCogTileSamples` / `decodeCogTile` / `decodeCogTileFloat32` —
 *      fetch only the needed block(s) via Range, decompress, undo the
 *      predictor (`cog-samples.ts` / `cog-predictor.ts`), and return typed
 *      samples, RGBA bytes, or Float32 heights.
 *
 * Key design decisions / invariants:
 *   - Zero DOM / CesiumJS dependency — pure core module, reusable in workers.
 *   - Both byte orders and both TIFF flavours (magic 42/43) are supported.
 *   - Layouts: tiled (322–325) and stripped (273/278/279); chunky and
 *     planar-separate. `tileWidth`/`tileLength` always describe one block
 *     (for stripped files: image width x rows-per-strip).
 *   - Compressions: None (1), LZW (5), Deflate (8/32946), PackBits (32773),
 *     ZSTD (50000, where natively available), JPEG (7) and WebP (50001) via
 *     the browser image decoder; CCITT fax is recognised but errors clearly.
 *   - Predictors: 1 (none), 2 (integer differencing), 3 (floating point,
 *     any sample count, either planar configuration).
 *   - Samples: sub-byte, 8/16/32/64-bit signed/unsigned integers, Float32,
 *     Float64 and half-floats (see `cog-samples.ts`).
 *   - Overviews come from the GDAL COG IFD chain (next-IFD pointers) and are
 *     exposed as `metadata.overviews` with their own block geometry;
 *     see `selectOverview` in `cog-geo.ts`.
 */

import {
  CogOverview,
  DecodedFloatTile,
  DecodedTile,
  IfdEntry,
  PhotometricInterpretation,
  PlanarConfiguration,
  SampleFormat,
  TiffCompression,
  TiffMetadata,
  TiffType,
} from './cog-types';
import { crsFromGeoKeys } from './cog-projection';
import {
  convertTileToRgba,
  fetchTypedTileSamples,
} from './cog-samples';
export { decodeCogTileSamples } from './cog-samples';
import { RangeFetcher } from './range-fetcher';
import {
  decodeIfdValues,
  findIfdEntry,
  parseTiffHeader,
  readUint16,
  readUint64,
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

/** Fields of one IFD level (main image or one overview), before assembly. */
interface LevelFields {
  width: number;
  height: number;
  bitsPerSample: number[];
  samplesPerPixel: number;
  compression: TiffCompression;
  photometric: PhotometricInterpretation;
  planarConfiguration: PlanarConfiguration;
  sampleFormat: SampleFormat[];
  predictor: number;
  extraSamples?: number[];
  fillOrder?: number;
  layout: 'tiled' | 'stripped';
  rowsPerStrip?: number;
  tileWidth: number;
  tileLength: number;
  tileOffsets: number[];
  tileByteCounts: number[];
  colorMap?: number[];
  jpegTables?: Uint8Array;
}

/**
 * Extract metadata (width, height, compression, block layout, predictor,
 * georeferencing, overviews, palette) from a COG fetched via HTTP Range.
 * Starts with the first 8 KiB, then fetches any IFD or externally-stored
 * tag array located beyond that window with dedicated Range requests.
 *
 * @param url — COG file URL.
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @returns parsed metadata; throws on invalid headers or unreadable bytes.
 */
export async function readCogMetadata(
  url: string,
  rangeFetcher: RangeFetcher,
): Promise<TiffMetadata> {
  const result = await rangeFetcher.fetchRange(url, 0n, BigInt(MAX_HEADER_FETCH_BYTES - 1));
  if (!result || !result.data) {
    throw new Error(`Failed to read COG header from ${url}`);
  }
  const headerBytes = new Uint8Array(result.data);
  const header = parseTiffHeader(headerBytes);
  const { littleEndian, isBigTiff } = header;
  const entrySize = header.entrySize;
  const inlineSize = header.inlineSize;

  // On-demand byte reader: the first 8 KiB window covers small COGs entirely,
  // but large real-world COGs (e.g. 36000x36000 ESA WorldCover) place IFDs
  // and tag values beyond it. Out-of-window reads issue one dedicated Range
  // fetch for exactly the needed bytes and cache the window.
  const windows: { start: number; data: Uint8Array }[] = [
    { start: 0, data: headerBytes },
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
    const countSize = isBigTiff ? 8 : 2;
    const countBytes = await readBytes(ifdOffset, countSize);
    const countView = new DataView(countBytes.buffer, countBytes.byteOffset, countBytes.byteLength);
    let numEntries: number;
    if (isBigTiff) {
      const { low, high } = readUint64(countView, 0, littleEndian);
      numEntries = high * 2 ** 32 + low;
    } else {
      numEntries = readUint16(countView, 0, littleEndian);
    }
    const bytes = await readBytes(ifdOffset, countSize + numEntries * entrySize);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const parsedEntries: IfdEntry[] = [];
    let offset = countSize;
    for (let i = 0; i < numEntries; i++) {
      const tag = view.getUint16(offset, littleEndian);
      const type = view.getUint16(offset + 2, littleEndian) as TiffType;
      let count: number;
      let valueOffset: number;
      let valueBytes: Uint8Array;
      if (isBigTiff) {
        const c = readUint64(view, offset + 4, littleEndian);
        count = c.high * 2 ** 32 + c.low;
        const v = readUint64(view, offset + 12, littleEndian);
        valueOffset = v.high * 2 ** 32 + v.low;
        valueBytes = bytes.slice(offset + 12, offset + 20);
      } else {
        count = view.getUint32(offset + 4, littleEndian);
        valueOffset = view.getUint32(offset + 8, littleEndian);
        valueBytes = bytes.slice(offset + 8, offset + 12);
      }
      parsedEntries.push({ tag, type, count, valueOffset, valueBytes });
      offset += entrySize;
    }
    return parsedEntries;
  };

  /**
   * Resolve an IFD entry's values, fetching them via Range when stored at a
   * file offset outside the cached windows. Inline values need no fetch.
   */
  const resolveValues = async (entry: IfdEntry | undefined): Promise<number[]> => {
    if (!entry) return [];
    const totalBytes = entry.count * tiffTypeSize(entry.type);
    if (totalBytes <= inlineSize) {
      return resolveIfdValue(new ArrayBuffer(0), entry, littleEndian, inlineSize).values;
    }
    const bytes = await readBytes(entry.valueOffset, totalBytes);
    return decodeIfdValues(bytes, entry.type, entry.count, littleEndian);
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

  /** Read raw bytes of an entry (for JPEG tables tag 347, type Undefined). */
  const rawBytesOf = async (entry: IfdEntry | undefined): Promise<Uint8Array | undefined> => {
    if (!entry) return undefined;
    if (entry.count <= inlineSize) {
      return (entry.valueBytes ?? new Uint8Array(inlineSize)).slice(0, entry.count);
    }
    return readBytes(entry.valueOffset, entry.count);
  };

  /** Read geometry + codec fields of one IFD (main or overview). */
  const readLevel = async (entries: IfdEntry[]): Promise<LevelFields> => {
    const width = await valueOf(entries, 256, 0); // ImageWidth
    const height = await valueOf(entries, 257, 0); // ImageLength
    const bitsPerSample = await valuesOf(entries, 258); // BitsPerSample
    const samplesPerPixel = await valueOf(entries, 277, 1); // SamplesPerPixel
    const compression = (await valueOf(entries, 259, 1)) as TiffCompression; // Compression
    const photometric = (await valueOf(entries, 262, 1)) as PhotometricInterpretation;
    const planarConfiguration = (await valueOf(entries, 284, 1)) as PlanarConfiguration;
    const sampleFormat = (await valuesOf(entries, 339)) as SampleFormat[];
    const predictor = await valueOf(entries, 317, 1); // Predictor
    const extraSamples = await valuesOf(entries, 338); // ExtraSamples
    const fillOrder = await valueOf(entries, 266, 1); // FillOrder

    // Tiled (322-325) takes precedence; stripped (273/278/279) otherwise.
    const tileWidthTag = await valueOf(entries, 322, 0);
    const tileOffsetsTiled = await valuesOf(entries, 324);
    let layout: 'tiled' | 'stripped';
    let tileWidth: number;
    let tileLength: number;
    let rowsPerStrip: number | undefined;
    let tileOffsets: number[];
    let tileByteCounts: number[];
    if (tileWidthTag > 0 && tileOffsetsTiled.length > 0) {
      layout = 'tiled';
      tileWidth = tileWidthTag;
      tileLength = await valueOf(entries, 323, height); // TileLength
      tileOffsets = tileOffsetsTiled;
      tileByteCounts = await valuesOf(entries, 325);
    } else {
      layout = 'stripped';
      rowsPerStrip = await valueOf(entries, 278, height); // RowsPerStrip
      tileWidth = width;
      tileLength = rowsPerStrip;
      tileOffsets = await valuesOf(entries, 273); // StripOffsets
      tileByteCounts = await valuesOf(entries, 279); // StripByteCounts
    }

    const colorMap = await valuesOf(entries, 320); // ColorMap (palette)
    const jpegTables = await rawBytesOf(findIfdEntry(entries, 347)); // JPEGTables
    return {
      width,
      height,
      bitsPerSample: bitsPerSample.length ? bitsPerSample : [8],
      samplesPerPixel,
      compression,
      photometric,
      planarConfiguration,
      sampleFormat: sampleFormat.length ? sampleFormat : [SampleFormat.Unsigned],
      predictor,
      ...(extraSamples.length ? { extraSamples } : {}),
      ...(fillOrder !== 1 ? { fillOrder } : {}),
      layout,
      ...(layout === 'stripped' ? { rowsPerStrip } : {}),
      tileWidth,
      tileLength,
      tileOffsets,
      tileByteCounts,
      ...(colorMap.length ? { colorMap } : {}),
      ...(jpegTables && jpegTables.length ? { jpegTables } : {}),
    };
  };

  const entries = await parseIfdAt(header.firstIfdOffset);
  const main = await readLevel(entries);

  // GDAL_NODATA (42113, ASCII): e.g. "-9999" or "nan".
  let noDataValue: number | undefined;
  const noDataEntry = findIfdEntry(entries, 42113);
  if (noDataEntry) {
    const noDataBytes =
      noDataEntry.count <= inlineSize
        ? (noDataEntry.valueBytes ?? new Uint8Array(inlineSize)).subarray(0, noDataEntry.count)
        : await readBytes(noDataEntry.valueOffset, noDataEntry.count);
    const text = new TextDecoder().decode(noDataBytes);
    const parsed = Number.parseFloat(text.replace(/\0.*$/s, '').trim());
    if (Number.isFinite(parsed)) noDataValue = parsed;
  }

  // GDAL_METADATA (42112, ASCII XML): optional STATISTICS_MINIMUM / STATISTICS_MAXIMUM.
  let statisticsMin: number | undefined;
  let statisticsMax: number | undefined;
  const gdalMetaEntry = findIfdEntry(entries, 42112);
  if (gdalMetaEntry && gdalMetaEntry.count > 0 && gdalMetaEntry.count <= 262144) {
    const gdalMetaBytes =
      gdalMetaEntry.count <= inlineSize
        ? (gdalMetaEntry.valueBytes ?? new Uint8Array(inlineSize)).subarray(0, gdalMetaEntry.count)
        : await readBytes(gdalMetaEntry.valueOffset, gdalMetaEntry.count);
    const xml = new TextDecoder().decode(gdalMetaBytes);
    const minMatch = /<MDI\s+key=["']STATISTICS_MINIMUM["'][^>]*>([^<]+)<\/MDI>/i.exec(xml);
    const maxMatch = /<MDI\s+key=["']STATISTICS_MAXIMUM["'][^>]*>([^<]+)<\/MDI>/i.exec(xml);
    const minParsed = minMatch ? Number.parseFloat(minMatch[1]!.trim()) : Number.NaN;
    const maxParsed = maxMatch ? Number.parseFloat(maxMatch[1]!.trim()) : Number.NaN;
    if (Number.isFinite(minParsed)) statisticsMin = minParsed;
    if (Number.isFinite(maxParsed)) statisticsMax = maxParsed;
  }

  // Georeferencing from the main IFD: pixel scale (33550) + tiepoint (33922).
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

  // CRS from GeoKey directory (34735) + double params (34736).
  const geoKeyDirectory = await valuesOf(entries, 34735);
  const geoKeyDoubles = await valuesOf(entries, 34736);
  const crs =
    geoKeyDirectory.length > 0 ? crsFromGeoKeys(geoKeyDirectory, geoKeyDoubles) : undefined;

  const metadata: TiffMetadata = {
    width: main.width,
    height: main.height,
    bitsPerSample: main.bitsPerSample,
    samplesPerPixel: main.samplesPerPixel,
    compression: main.compression,
    photometric: main.photometric,
    planarConfiguration: main.planarConfiguration,
    sampleFormat: main.sampleFormat,
    predictor: main.predictor,
    ...(noDataValue !== undefined ? { noDataValue } : {}),
    ...(statisticsMin !== undefined ? { statisticsMin } : {}),
    ...(statisticsMax !== undefined ? { statisticsMax } : {}),
    tileWidth: main.tileWidth,
    tileLength: main.tileLength,
    tileOffsets: main.tileOffsets,
    tileByteCounts: main.tileByteCounts,
    layout: main.layout,
    ...(main.rowsPerStrip !== undefined ? { rowsPerStrip: main.rowsPerStrip } : {}),
    littleEndian,
    isBigTiff,
    ...(main.extraSamples ? { extraSamples: main.extraSamples } : {}),
    ...(main.fillOrder !== undefined ? { fillOrder: main.fillOrder } : {}),
    ...(main.jpegTables ? { jpegTables: main.jpegTables } : {}),
    ...(main.colorMap ? { colorMap: main.colorMap } : {}),
    ...(pixelScale ? { pixelScale } : {}),
    ...(origin ? { origin } : {}),
    ...(crs ? { crs } : {}),
    // Remember the file version this metadata was parsed from, so the
    // persistent cache can invalidate tiles decoded from an older file.
    ...(result.etag ? { etag: result.etag } : {}),
  };

  // Overview chain via next-IFD pointers (classic: uint32, BigTIFF: uint64).
  const readNextIfdOffset = async (
    ifdOffset: number,
    ifdEntries: IfdEntry[],
  ): Promise<number> => {
    const ptrOffset = ifdOffset + (isBigTiff ? 8 : 2) + ifdEntries.length * entrySize;
    const ptrBytes = await readBytes(ptrOffset, isBigTiff ? 8 : 4);
    const view = new DataView(ptrBytes.buffer, ptrBytes.byteOffset, ptrBytes.byteLength);
    if (isBigTiff) {
      const { low, high } = readUint64(view, 0, littleEndian);
      return high * 2 ** 32 + low;
    }
    return view.getUint32(0, littleEndian);
  };
  const overviews: CogOverview[] = [];
  let nextIfdOffset = await readNextIfdOffset(header.firstIfdOffset, entries);
  let overviewLevel = 1;
  while (nextIfdOffset > 0 && overviewLevel <= 10) {
    const overviewEntries = await parseIfdAt(nextIfdOffset);
    const level = await readLevel(overviewEntries);
    overviews.push({
      level: overviewLevel,
      ifdOffset: nextIfdOffset,
      width: level.width,
      height: level.height,
      tileWidth: level.tileWidth,
      tileLength: level.tileLength,
      tileOffsets: level.tileOffsets,
      tileByteCounts: level.tileByteCounts,
      layout: level.layout,
      ...(level.rowsPerStrip !== undefined ? { rowsPerStrip: level.rowsPerStrip } : {}),
      littleEndian,
      isBigTiff,
      compression: level.compression,
      photometric: level.photometric,
      planarConfiguration: level.planarConfiguration,
      bitsPerSample: level.bitsPerSample,
      samplesPerPixel: level.samplesPerPixel,
      predictor: level.predictor,
      sampleFormat: level.sampleFormat,
      ...(level.extraSamples ? { extraSamples: level.extraSamples } : {}),
      ...(level.fillOrder !== undefined ? { fillOrder: level.fillOrder } : {}),
      ...(level.jpegTables ? { jpegTables: level.jpegTables } : {}),
      ...(level.colorMap ? { colorMap: level.colorMap } : {}),
    });
    nextIfdOffset = await readNextIfdOffset(nextIfdOffset, overviewEntries);
    overviewLevel++;
  }
  if (overviews.length > 0) {
    metadata.overviews = overviews;
  }

  return metadata;
}

/**
 * Decode a single internal block into Float32 elevation samples.
 * Intended for single-band DEM COGs used as terrain, but any numeric
 * single-band layout works: signed/unsigned integers (8–64 bit), Float32,
 * Float64 and half-floats are converted to Float32 heights, in tiled or
 * stripped, chunky or planar-separate files, either byte order.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata; must be single-band numeric.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @throws if the COG is multi-band or has a non-numeric sample format.
 */
export async function decodeCogTileFloat32(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  cogTileX: number,
  cogTileY: number,
  overview?: CogOverview,
): Promise<DecodedFloatTile> {
  if (metadata.samplesPerPixel !== 1) {
    throw new Error(
      `decodeCogTileFloat32 requires a single-band COG. Got ${metadata.samplesPerPixel} samples per pixel.`,
    );
  }
  const samples = await fetchTypedTileSamples(
    url,
    rangeFetcher,
    metadata,
    cogTileX,
    cogTileY,
    overview,
  );
  const heights = new Float32Array(samples.data.length);
  for (let i = 0; i < samples.data.length; i++) {
    heights[i] = samples.data[i] ?? Number.NaN;
  }
  return {
    width: samples.width,
    height: samples.height,
    heights,
    sourceWidth: samples.width,
    sourceHeight: samples.height,
  };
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
 *        >8-bit COGs (default 65535 = full range). 8-bit COGs ignore it.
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
  // JPEG/WebP tiles are already decoded to RGB(A)/gray bytes by the
  // browser image decoder: the file's photometric (e.g. YCbCr) must NOT
  // be applied a second time.
  const isImageCodec =
    metadata.compression === TiffCompression.Jpeg ||
    metadata.compression === TiffCompression.OJopeg ||
    metadata.compression === TiffCompression.Webp;
  const effectivePhotometric = isImageCodec
    ? samples.samplesPerPixel === 1
      ? PhotometricInterpretation.BlackIsZero
      : PhotometricInterpretation.Rgb
    : metadata.photometric;
  const rgba = convertTileToRgba(
    samples,
    effectivePhotometric,
    overview?.colorMap ?? metadata.colorMap,
    options?.uint16StretchMax ?? 65535,
    metadata.extraSamples,
  );
  return {
    width: samples.width,
    height: samples.height,
    rgba,
    sourceWidth: samples.width,
    sourceHeight: samples.height,
  };
}

