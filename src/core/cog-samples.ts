/**
 * @module core/cog-samples
 *
 * Purpose:
 *   Typed-sample tile fetching for COG decoding: Range-fetch the internal
 *   block(s) of one tile, decompress, undo the TIFF predictor, de-interleave
 *   planar-separate planes, and reinterpret the bytes as typed samples.
 *   (RGBA conversion lives in `cog-rgba.ts` and is re-exported here.)
 *
 * Data flow:
 *   `decodeCogTileSamples` / `decodeCogTile` / `decodeCogTileFloat32`
 *   (cog-decoder.ts) -> `fetchTypedTileSamples` (this module)
 *     -> typed samples for band composition (`cog-rasterizer.ts`), RGBA
 *        conversion (`cog-rgba.ts`), or heights (terrain).
 *
 * Key design decisions / invariants:
 *   - Layouts: tiled and stripped; chunky and planar-separate (blocks are
 *     plane-major in the file: all blocks of plane 0, then plane 1, ...).
 *   - Byte orders: samples are read in the file's byte order; predictor 3
 *     output is always little-endian (see `cog-predictor.ts`).
 *   - Sample formats: sub-byte unsigned (1/2/4 bits, unpacked per row with
 *     FillOrder-aware bit order), 8/16/32/64-bit unsigned/signed integers,
 *     Float32/Float64 and half-float (converted to Float32). Mixed
 *     bits-per-sample across channels is rejected with a clear error.
 *   - JPEG (7) / WebP (50001) tiles are decoded to pixels by
 *     `cog-image-codecs.ts` and never predictor-undone; CCITT fax tiles
 *     currently fail with an explicit not-implemented message.
 *   - Pure TypeScript — no CesiumJS dependency (worker-safe).
 */

import {
  CogOverview,
  DecodedSamplesTile,
  PhotometricInterpretation,
  PlanarConfiguration,
  SampleFormat,
  TiffCompression,
  TiffMetadata,
} from './cog-types';
import { decompressTile } from './cog-decompress';
import { undoPredictor2, undoPredictor3Bytes } from './cog-predictor';
import { decodeImageTileBytes } from './cog-image-codecs';
import { RangeFetcher } from './range-fetcher';

/** Any typed sample array this module can produce. */
export type TileSampleData =
  | Uint8Array | Int8Array | Uint16Array | Int16Array
  | Uint32Array | Int32Array | Float32Array | Float64Array;

/** Level shape resolved from main metadata + optional overview overrides. */
interface LevelShape {
  width: number; height: number; tileW: number; tileL: number;
  offsets: number[]; byteCounts: number[];
  layout: 'tiled' | 'stripped'; rowsPerStrip?: number;
  littleEndian: boolean; compression: TiffCompression;
  photometric: PhotometricInterpretation; planar: PlanarConfiguration;
  bits: number; spp: number; predictor: number;
  sampleFormat: SampleFormat; extraSamples?: number[];
  jpegTables?: Uint8Array; fillOrder: number;
}

/**
 * Resolve the effective shape (geometry + codec parameters) of one level.
 * Overview fields override main-IFD fields when present.
 */
function levelShape(metadata: TiffMetadata, overview?: CogOverview): LevelShape {
  const bitsList = overview?.bitsPerSample ?? metadata.bitsPerSample;
  const bits = bitsList[0] ?? 8;
  if (bitsList.some((b) => b !== bits)) {
    throw new Error(
      `Mixed bits-per-sample across channels (${bitsList.join(',')}) is not supported; ` +
        'all samples must share one depth (regenerate with uniform NBITS).',
    );
  }
  const layout = overview?.layout ?? metadata.layout ?? (metadata.tileOffsets.length ? 'tiled' : 'stripped');
  return {
    width: overview?.width ?? metadata.width,
    height: overview?.height ?? metadata.height,
    tileW: overview?.tileWidth ?? metadata.tileWidth,
    tileL: overview?.tileLength ?? metadata.tileLength,
    offsets: overview?.tileOffsets ?? metadata.tileOffsets,
    byteCounts: overview?.tileByteCounts ?? metadata.tileByteCounts,
    layout,
    rowsPerStrip: overview?.rowsPerStrip ?? metadata.rowsPerStrip,
    littleEndian: overview?.littleEndian ?? metadata.littleEndian ?? true,
    compression: overview?.compression ?? metadata.compression,
    photometric: overview?.photometric ?? metadata.photometric,
    planar: overview?.planarConfiguration ?? metadata.planarConfiguration,
    bits,
    spp: overview?.samplesPerPixel ?? metadata.samplesPerPixel,
    predictor: overview?.predictor ?? metadata.predictor,
    sampleFormat:
      (overview?.sampleFormat ?? metadata.sampleFormat)[0] ?? SampleFormat.Unsigned,
    extraSamples: overview?.extraSamples ?? metadata.extraSamples,
    jpegTables: overview?.jpegTables ?? metadata.jpegTables,
    fillOrder: overview?.fillOrder ?? metadata.fillOrder ?? 1,
  };
}

/**
 * Compute the index of a COG internal tile for a given (tileX, tileY) in the
 * COG's own tile grid. Tiles are stored row-major.
 */
export function cogTileIndex(
  width: number,
  tileWidth: number,
  tileLength: number,
  tileX: number,
  tileY: number,
): number {
  const tilesPerRow = Math.ceil(width / tileWidth);
  const row = Math.floor(tileY / tileLength);
  const col = Math.floor(tileX / tileWidth);
  return row * tilesPerRow + col;
}

/**
 * Range-fetch the raw (still compressed) bytes of one internal block.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param offsets — block offsets for the chosen level (bytes).
 * @param byteCounts — compressed byte counts per block.
 * @param blockIndex — index into `offsets`/`byteCounts` (file order).
 */
export async function fetchRawCogTile(
  url: string,
  rangeFetcher: RangeFetcher,
  offsets: number[],
  byteCounts: number[],
  blockIndex: number,
): Promise<Uint8Array> {
  const offset = offsets[blockIndex] ?? 0;
  const byteCount = byteCounts[blockIndex] ?? 0;
  if (byteCount <= 0) {
    throw new Error(`COG block ${blockIndex} in ${url} has no data (byte count ${byteCount}).`);
  }
  const result = await rangeFetcher.fetchRange(
    url,
    BigInt(offset),
    BigInt(offset + byteCount - 1),
  );
  if (!result || !result.data) {
    throw new Error(`Failed to read COG block ${blockIndex} from ${url}`);
  }
  return new Uint8Array(result.data);
}

/**
 * Fetch one internal block via HTTP Range and decompress it with the
 * stream codecs (None/LZW/Deflate/PackBits/ZSTD). The returned bytes are
 * still predictor-encoded if a predictor is set. JPEG/WebP/CCITT blocks
 * are routed by `fetchTypedTileSamples` instead and throw here.
 */
export async function fetchDecompressedCogTile(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  offsets: number[],
  byteCounts: number[],
  tileIndex: number,
): Promise<Uint8Array> {
  const raw = await fetchRawCogTile(url, rangeFetcher, offsets, byteCounts, tileIndex);
  return decompressTile(raw, metadata.compression);
}

/** Convert an IEEE 754 half-float bit pattern to a Float32 number. */
function halfToFloat32(bits: number): number {
  const sign = (bits >> 15) & 1 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14; // subnormal / zero
  if (exp === 0x1f) return frac === 0 ? sign * Infinity : Number.NaN;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

/** Byte-swap each `bps`-byte group (big-endian bytes -> little-endian). */
function swapToLittleEndian(bytes: Uint8Array, bps: number, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  for (let i = 0; i < expected; i += bps) {
    for (let b = 0; b < bps; b++) {
      out[i + b] = bytes[i + (bps - 1 - b)] ?? 0;
    }
  }
  return out;
}

/** Result of `bytesToTypedSamples`: the array plus its effective typing. */
interface TypedSamples {
  data: TileSampleData;
  bitsPerSample: number; // effective (32 for converted half-floats)
  sampleFormat: SampleFormat;
}

/**
 * Reinterpret predictor-undone block bytes as typed samples.
 * Sub-byte samples are unpacked row-by-row honouring FillOrder (1 packs
 * from the most-significant bit of each byte; 2 from the least-significant)
 * and keep their original depth in `bitsPerSample`.
 * Half-floats are converted to Float32Array (effective depth 32).
 * 64-bit integers are returned as Float64Array numbers (exact to 2^53).
 *
 * @param bytes — predictor-undone bytes in `littleEndian` order.
 * @param bitsPerSample — stored depth (1,2,4,8,16,32,64).
 * @param sampleFormat — TIFF SampleFormat of the samples.
 * @param expectedSamples — `blockW * blockH * samplesInBlock`.
 * @param littleEndian — byte order of `bytes`.
 * @param rowSamples — samples per row of the block (sub-byte unpacking).
 * @param fillOrder — TIFF FillOrder (tag 266): 1 = MSB-first, 2 = LSB-first.
 */
function bytesToTypedSamples(
  bytes: Uint8Array,
  bitsPerSample: number,
  sampleFormat: SampleFormat,
  expectedSamples: number,
  littleEndian: boolean,
  rowSamples: number,
  fillOrder = 1,
): TypedSamples {
  if (bitsPerSample < 8) {
    // Sub-byte unsigned: rows are byte-aligned; FillOrder selects whether
    // samples are packed from the high bits (1) or low bits (2) of a byte.
    const rowBytes = Math.ceil((rowSamples * bitsPerSample) / 8);
    const rows = rowSamples > 0 ? expectedSamples / rowSamples : 0;
    if (bytes.length < rowBytes * rows) {
      throw new Error(
        `COG block data too short (${bytes.length} bytes, expected >= ${rowBytes * rows} ` +
          `for packed ${bitsPerSample}-bit samples).`,
      );
    }
    const data = new Uint8Array(expectedSamples);
    const mask = (1 << bitsPerSample) - 1;
    let out = 0;
    for (let r = 0; r < rows; r++) {
      let bitPos = r * rowBytes * 8;
      for (let s = 0; s < rowSamples; s++) {
        const byteIdx = Math.floor(bitPos / 8);
        const withinByte = bitPos % 8;
        const shift = fillOrder === 2 ? withinByte : 8 - bitsPerSample - withinByte;
        data[out++] = ((bytes[byteIdx] ?? 0) >> shift) & mask;
        bitPos += bitsPerSample;
      }
    }
    return { data, bitsPerSample, sampleFormat: SampleFormat.Unsigned };
  }

  if (bitsPerSample % 8 !== 0) {
    throw new Error(`Unsupported bits per sample: ${bitsPerSample} (expected 1,2,4 or a multiple of 8).`);
  }
  const bps = bitsPerSample / 8;
  const expectedBytes = expectedSamples * bps;
  if (bytes.length < expectedBytes) {
    throw new Error(
      `COG block data too short (${bytes.length} bytes, expected >= ${expectedBytes} ` +
        `for ${bitsPerSample}-bit samples).`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (i: number): number => i * bps;

  if (bitsPerSample === 8) {
    if (sampleFormat === SampleFormat.Signed) {
      const data = new Int8Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data[i] = view.getInt8(at(i));
      return { data, bitsPerSample, sampleFormat };
    }
    const data = new Uint8Array(expectedSamples);
    data.set(bytes.subarray(0, expectedBytes));
    return { data, bitsPerSample, sampleFormat: SampleFormat.Unsigned };
  }
  if (bitsPerSample === 16) {
    if (sampleFormat === SampleFormat.Float) {
      const data = new Float32Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) {
        data[i] = halfToFloat32(view.getUint16(at(i), littleEndian));
      }
      return { data, bitsPerSample: 32, sampleFormat: SampleFormat.Float };
    }
    if (sampleFormat === SampleFormat.Signed) {
      const data = new Int16Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data[i] = view.getInt16(at(i), littleEndian);
      return { data, bitsPerSample, sampleFormat };
    }
    const data = new Uint16Array(expectedSamples);
    for (let i = 0; i < expectedSamples; i++) data[i] = view.getUint16(at(i), littleEndian);
    return { data, bitsPerSample, sampleFormat: SampleFormat.Unsigned };
  }
  if (bitsPerSample === 32) {
    if (sampleFormat === SampleFormat.Float) {
      const data = new Float32Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data[i] = view.getFloat32(at(i), littleEndian);
      return { data, bitsPerSample, sampleFormat };
    }
    if (sampleFormat === SampleFormat.Signed) {
      const data = new Int32Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data[i] = view.getInt32(at(i), littleEndian);
      return { data, bitsPerSample, sampleFormat };
    }
    const data = new Uint32Array(expectedSamples);
    for (let i = 0; i < expectedSamples; i++) data[i] = view.getUint32(at(i), littleEndian);
    return { data, bitsPerSample, sampleFormat: SampleFormat.Unsigned };
  }
  // 64-bit: floats via getFloat64; integers approximated as Float64 numbers.
  const data = new Float64Array(expectedSamples);
  for (let i = 0; i < expectedSamples; i++) {
    if (sampleFormat === SampleFormat.Float) {
      data[i] = view.getFloat64(at(i), littleEndian);
    } else if (sampleFormat === SampleFormat.Signed) {
      data[i] = Number(view.getBigInt64(at(i), littleEndian));
    } else {
      data[i] = Number(view.getBigUint64(at(i), littleEndian));
    }
  }
  return { data, bitsPerSample: 64, sampleFormat };
}

/** Extract `spp` channels (1/2/3/4) from decoded RGBA pixels into packed bytes. */
function extractChannels(rgba: Uint8ClampedArray, spp: number): Uint8Array {
  const pixels = rgba.length / 4;
  const out = new Uint8Array(pixels * spp);
  for (let i = 0; i < pixels; i++) {
    if (spp === 1) {
      out[i] = rgba[i * 4] ?? 0;
    } else if (spp === 2) {
      out[i * 2] = rgba[i * 4] ?? 0;
      out[i * 2 + 1] = rgba[i * 4 + 3] ?? 0;
    } else {
      for (let c = 0; c < Math.min(spp, 4); c++) out[i * spp + c] = rgba[i * 4 + c] ?? 0;
    }
  }
  return out;
}

/**
 * Fetch one internal block and return its raw typed samples (chunky order):
 * Range fetch(es), decompression (or native image decode for JPEG/WebP),
 * predictor undo, planar de-interleaving and typed conversion — shared by
 * `decodeCogTileSamples` (raw values) and `decodeCogTile` (RGBA bytes).
 *
 * @param overview — optional reduced-resolution level to decode instead.
 */
export async function fetchTypedTileSamples(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  cogTileX: number,
  cogTileY: number,
  overview?: CogOverview,
): Promise<DecodedSamplesTile> {
  const shape = levelShape(metadata, overview);
  const { width, height, tileW, tileL, spp, bits } = shape;
  if (tileW <= 0 || tileL <= 0) {
    throw new Error(`Invalid COG block size ${tileW}x${tileL} in ${url}.`);
  }
  const tilesAcross = Math.ceil(width / tileW);
  const tilesDown = Math.ceil(height / tileL);
  const blockIndex = cogTileIndex(width, tileW, tileL, cogTileX, cogTileY);
  const blocksPerPlane = tilesAcross * tilesDown;
  const separate = shape.planar === PlanarConfiguration.Separate;
  const planeCount = separate ? spp : 1;
  if (
    blockIndex < 0 ||
    blockIndex >= blocksPerPlane ||
    shape.offsets.length < blocksPerPlane * planeCount
  ) {
    throw new Error(
      `Tile index ${blockIndex} out of range (${shape.offsets.length} blocks for ` +
        `${blocksPerPlane} blocks/plane x ${planeCount} plane(s)).`,
    );
  }
  const blockRow = Math.floor(blockIndex / tilesAcross);
  const blockCol = blockIndex % tilesAcross;
  const blockW = shape.layout === 'stripped' ? width : tileW;
  const blockH =
    shape.layout === 'stripped'
      ? Math.min(shape.rowsPerStrip ?? tileL, height - blockRow * tileL)
      : tileL;
  // Edge blocks are stored padded to the full block size (predictor undo
  // below therefore works on blockW x blockH), but the returned tile is
  // trimmed to the image remainder — `finish` crops after decoding, so
  // `width`/`height` are "internal tile size, except at image edges"
  // (see DecodedSamplesTile). Stripped layouts are already trimmed via
  // blockH above (single block column spans the full width).
  const trimW = shape.layout === 'stripped' ? blockW : Math.min(tileW, width - blockCol * tileW);
  const trimH = shape.layout === 'stripped' ? blockH : Math.min(tileL, height - blockRow * tileL);
  const bps = bits / 8;
  const sppPredictor = separate ? 1 : spp;

  const finish = (typed: TypedSamples): DecodedSamplesTile => {
    let data = typed.data;
    if (
      (trimW !== blockW || trimH !== blockH) &&
      data.length === blockW * blockH * spp
    ) {
      const Ctor = data.constructor as new (length: number) => TileSampleData;
      const cropped = new Ctor(trimW * trimH * spp);
      for (let row = 0; row < trimH; row++) {
        cropped.set(
          data.subarray(row * blockW * spp, row * blockW * spp + trimW * spp) as TileSampleData,
          row * trimW * spp,
        );
      }
      data = cropped;
    }
    return {
      width: trimW,
      height: trimH,
      samplesPerPixel: spp,
      bitsPerSample: typed.bitsPerSample,
      data,
      sampleFormat: typed.sampleFormat,
      ...(shape.extraSamples ? { extraSamples: shape.extraSamples } : {}),
    };
  };

  // Image codecs (JPEG/WebP): pixels straight from the browser decoder.
  if (shape.compression === TiffCompression.Jpeg || shape.compression === TiffCompression.OJopeg || shape.compression === TiffCompression.Webp) {
    if (shape.predictor !== 1) {
      throw new Error(
        `Predictor ${shape.predictor} with a JPEG/WebP-compressed TIFF is not valid ` +
          '(image-codec tiles store finished pixels; predictor must be 1).',
      );
    }
    if (!separate) {
      const raw = await fetchRawCogTile(url, rangeFetcher, shape.offsets, shape.byteCounts, blockIndex);
      const decoded = await decodeImageTileBytes(raw, shape.compression, shape.jpegTables);
      const bytes = extractChannels(decoded.rgba, spp);
      return finish({
        data: bytes,
        bitsPerSample: 8,
        sampleFormat: SampleFormat.Unsigned,
      });
    }
    // Planar-separate image tiles: one grayscale image per plane.
    const planeBytes: Uint8Array[] = [];
    for (let p = 0; p < planeCount; p++) {
      const raw = await fetchRawCogTile(url, rangeFetcher, shape.offsets, shape.byteCounts, p * blocksPerPlane + blockIndex);
      const decoded = await decodeImageTileBytes(raw, shape.compression, shape.jpegTables);
      planeBytes.push(extractChannels(decoded.rgba, 1));
    }
    const data = new Uint8Array(blockW * blockH * spp);
    for (let i = 0; i < blockW * blockH; i++) {
      for (let p = 0; p < planeCount; p++) data[i * spp + p] = planeBytes[p]?.[i] ?? 0;
    }
    return finish({ data, bitsPerSample: 8, sampleFormat: SampleFormat.Unsigned });
  }

  if (
    shape.compression === TiffCompression.CcittRle ||
    shape.compression === TiffCompression.CcittFax3 ||
    shape.compression === TiffCompression.CcittFax4 ||
    shape.compression === TiffCompression.CcittRleWordAligned
  ) {
    throw new Error(
      `CCITT fax compression (${shape.compression}) is recognised but not yet decoded by this library. ` +
        'Re-encode with GDAL, e.g. gdal_translate -co COMPRESS=DEFLATE in.tif out.tif.',
    );
  }

  // Stream codecs: fetch + decompress + predictor undo, per plane.
  const planes: TypedSamples[] = [];
  for (let p = 0; p < planeCount; p++) {
    const raw = await fetchRawCogTile(
      url, rangeFetcher, shape.offsets, shape.byteCounts,
      p * blocksPerPlane + blockIndex,
    );
    const decompressed = await decompressTile(raw, shape.compression);
    const expectedInBlock = blockW * blockH * sppPredictor;

    if (shape.predictor === 3) {
      if (bits < 8 || bits % 8 !== 0) {
        throw new Error(`Floating-point predictor requires byte-multiple samples; got ${bits}-bit.`);
      }
      const leBytes = undoPredictor3Bytes(decompressed, blockW, blockH, sppPredictor, bps);
      planes.push(bytesToTypedSamples(leBytes, bits, shape.sampleFormat, expectedInBlock, true, blockW * sppPredictor, shape.fillOrder));
    } else if (shape.predictor === 2) {
      if (bits < 8 || bits % 8 !== 0) {
        throw new Error(`Predictor 2 requires byte-multiple samples; got ${bits}-bit.`);
      }
      const leInput = shape.littleEndian || bps === 1
        ? decompressed
        : swapToLittleEndian(decompressed, bps, Math.min(decompressed.length, expectedInBlock * bps));
      const undone = undoPredictor2(leInput, blockW, blockH, sppPredictor, bps);
      planes.push(bytesToTypedSamples(undone, bits, shape.sampleFormat, expectedInBlock, true, blockW * sppPredictor, shape.fillOrder));
    } else if (shape.predictor === 1) {
      planes.push(bytesToTypedSamples(decompressed, bits, shape.sampleFormat, expectedInBlock, shape.littleEndian, blockW * sppPredictor, shape.fillOrder));
    } else {
      throw new Error(`Unsupported TIFF predictor: ${shape.predictor} (supported: 1, 2, 3).`);
    }
  }

  if (!separate) return finish(planes[0] as TypedSamples);

  // De-interleave planes into chunky order (same typed-array kind).
  const first = planes[0] as TypedSamples;
  const Ctor = first.data.constructor as new (length: number) => TileSampleData;
  const data = new Ctor(blockW * blockH * spp) as TileSampleData;
  // Every plane shares the destination's typed-array kind, so indexed
  // access is uniform; view both sides through a numeric index
  // signature (sample values keep their own width/kind semantics).
  const dataByIndex = data as unknown as Record<number, number | bigint>;
  for (let i = 0; i < blockW * blockH; i++) {
    for (let p = 0; p < planeCount; p++) {
      const sampleData = planes[p]?.data as unknown as Record<number, number | bigint> | undefined;
      dataByIndex[i * spp + p] = sampleData?.[i] ?? 0;
    }
  }
  return finish({ data, bitsPerSample: first.bitsPerSample, sampleFormat: first.sampleFormat });
}

/**
 * Decode a single COG internal tile into raw typed samples (no colour
 * conversion). This is the entry point for composing imagery from separate
 * single-band COGs — e.g. Sentinel-2 B04/B03/B02 uint16 reflectance bands —
 * where the caller applies its own stretch (see `cog-resample.ts`).
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata.
 * @param cogTileX — X position in pixels within the full COG image.
 * @param cogTileY — Y position in pixels within the full COG image.
 * @param overview — optional reduced-resolution level to decode instead.
 * @returns typed samples in chunky row-major order (see `DecodedSamplesTile`).
 */
export async function decodeCogTileSamples(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  cogTileX: number,
  cogTileY: number,
  overview?: CogOverview,
): Promise<DecodedSamplesTile> {
  return fetchTypedTileSamples(url, rangeFetcher, metadata, cogTileX, cogTileY, overview);
}

export { convertTileToRgba } from './cog-rgba';
