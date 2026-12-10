/**
 * @module core/cog-samples
 *
 * Purpose:
 *   Typed-sample tile fetching for COG imagery decoding: Range fetch one
 *   internal tile, decompress, undo the TIFF predictor, and reinterpret the
 *   bytes as Uint8Array / Uint16Array / Float32Array samples — plus the
 *   conversion of those samples to RGBA bytes. Extracted from
 *   `cog-decoder.ts` (which owns header/metadata parsing and the Float32
 *   terrain path) to keep each module focused.
 *
 * Data flow:
 *   `decodeCogTileSamples` / `decodeCogTile` (cog-decoder.ts)
 *     -> `fetchTypedTileSamples` (this module)
 *     -> typed samples for band composition (`cog-rasterizer.ts`) or RGBA
 *        conversion (`convertTileToRgba`, stretch via `cog-resample.ts`).
 *
 * Key design decisions / invariants:
 *   - Supported sample layouts: 8-bit unsigned, unsigned 16-bit and
 *     Float32, chunky (interleaved) planar configuration only.
 *   - Predictor 2 undoes integer differencing at sample width (8/16/32-bit);
 *     predictor 3 is delegated to `undoPredictor3` (single-band Float32).
 *   - Pure TypeScript — no DOM / CesiumJS dependency (worker-safe).
 */

import {
  CogOverview,
  DecodedSamplesTile,
  PhotometricInterpretation,
  PlanarConfiguration,
  SampleFormat,
  TiffMetadata,
} from './cog-types';
import { decompressTile } from './cog-decompress';
import { undoPredictor2, undoPredictor3 } from './cog-predictor';
import { RangeFetcher } from './range-fetcher';
import { sampleToByte } from './cog-resample';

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
 * Fetch one internal COG tile via HTTP Range and decompress it.
 * Shared by the RGBA (`decodeCogTile`) and Float32 (`decodeCogTileFloat32`)
 * paths. The returned bytes are still predictor-encoded if a predictor is set.
 *
 * @param url — COG file URL (for Range fetches).
 * @param rangeFetcher — RangeFetcher instance for HTTP Range requests.
 * @param metadata — parsed TIFF metadata (compression code used here).
 * @param offsets — tile offsets for the chosen resolution level (bytes).
 * @param byteCounts — compressed byte counts per tile.
 * @param tileIndex — index into `offsets`/`byteCounts` (row-major).
 */
export async function fetchDecompressedCogTile(
  url: string,
  rangeFetcher: RangeFetcher,
  metadata: TiffMetadata,
  offsets: number[],
  byteCounts: number[],
  tileIndex: number,
): Promise<Uint8Array> {
  const offset = offsets[tileIndex] ?? 0;
  const byteCount = byteCounts[tileIndex] ?? 0;
  const result = await rangeFetcher.fetchRange(
    url,
    BigInt(offset),
    BigInt(offset + byteCount - 1),
  );
  if (!result || !result.data) {
    throw new Error(`Failed to read COG tile ${tileIndex} from ${url}`);
  }
  const compressed = new Uint8Array(result.data);
  return decompressTile(compressed, metadata.compression);
}

/**
 * Reinterpret predictor-undone tile bytes as a typed sample array.
 * Supported layouts: 8-bit unsigned, unsigned 16-bit and Float32 samples
 * (chunky/interleaved). Anything else throws a descriptive error.
 *
 * @param bytes — predictor-undone tile bytes (little-endian samples).
 * @param bitsPerSample — stored depth (8, 16 or 32).
 * @param sampleFormat — TIFF SampleFormat of the first sample.
 * @param expectedSamples — `width * height * samplesPerPixel` at this tile.
 */
function bytesToTypedSamples(
  bytes: Uint8Array,
  bitsPerSample: number,
  sampleFormat: SampleFormat,
  expectedSamples: number,
): Uint8Array | Uint16Array | Float32Array {
  const bytesPerSample = bitsPerSample / 8;
  const expectedBytes = expectedSamples * bytesPerSample;
  if (bytes.length < expectedBytes) {
    throw new Error(
      `COG tile data too short (${bytes.length} bytes, expected >= ${expectedBytes} ` +
        `for ${bitsPerSample}-bit samples).`,
    );
  }
  if (bitsPerSample === 8) {
    const copy = new Uint8Array(expectedBytes);
    copy.set(bytes.subarray(0, expectedBytes));
    return copy;
  }
  if (bitsPerSample === 16 && sampleFormat === SampleFormat.Unsigned) {
    const copy = new Uint8Array(expectedBytes);
    copy.set(bytes.subarray(0, expectedBytes));
    return new Uint16Array(copy.buffer);
  }
  if (bitsPerSample === 32 && sampleFormat === SampleFormat.Float) {
    const copy = new Uint8Array(expectedBytes);
    copy.set(bytes.subarray(0, expectedBytes));
    return new Float32Array(copy.buffer);
  }
  throw new Error(
    `Unsupported COG sample layout: ${bitsPerSample}-bit samples with SampleFormat ` +
      `${sampleFormat}. Supported: 8-bit unsigned, unsigned 16-bit, Float32.`,
  );
}

/**
 * Fetch one internal COG tile and return its raw typed samples: Range fetch,
 * decompression, predictor undo and conversion to a typed array, shared by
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
  if (metadata.planarConfiguration === PlanarConfiguration.Separate) {
    throw new Error(
      'PlanarConfiguration=Separate (2) COGs are not supported; regenerate the COG ' +
        'with chunky (interleaved) samples, as GDAL COGs do by default.',
    );
  }
  const bitsPerSample = metadata.bitsPerSample[0] ?? 8;
  if (bitsPerSample % 8 !== 0 || bitsPerSample <= 0) {
    throw new Error(`Unsupported bits per sample: ${bitsPerSample} (expected a multiple of 8).`);
  }
  const imgWidth = overview?.width ?? metadata.width;
  const tileW = overview?.tileWidth ?? metadata.tileWidth;
  const tileL = overview?.tileLength ?? metadata.tileLength;
  const offsets = overview?.tileOffsets ?? metadata.tileOffsets;
  const byteCounts = overview?.tileByteCounts ?? metadata.tileByteCounts;
  const tileIndex = cogTileIndex(imgWidth, tileW, tileL, cogTileX, cogTileY);
  if (tileIndex >= offsets.length) {
    throw new Error(`Tile index ${tileIndex} out of range (${offsets.length} tiles).`);
  }

  const decompressed = await fetchDecompressedCogTile(
    url,
    rangeFetcher,
    metadata,
    offsets,
    byteCounts,
    tileIndex,
  );

  const sampleFormat = metadata.sampleFormat[0] ?? SampleFormat.Unsigned;
  const expectedSamples = tileW * tileL * metadata.samplesPerPixel;
  if (metadata.predictor === 3) {
    // Floating-point predictor: undoPredictor3 returns Float32 samples
    // directly (single-band Float32 only — see cog-predictor.ts).
    const data = undoPredictor3(decompressed, tileW, tileL, metadata.samplesPerPixel);
    return { width: tileW, height: tileL, samplesPerPixel: metadata.samplesPerPixel, bitsPerSample, data };
  }
  let samples = decompressed;
  if (metadata.predictor === 2) {
    samples = undoPredictor2(decompressed, tileW, tileL, metadata.samplesPerPixel, bitsPerSample / 8);
  }
  const data = bytesToTypedSamples(samples, bitsPerSample, sampleFormat, expectedSamples);
  return { width: tileW, height: tileL, samplesPerPixel: metadata.samplesPerPixel, bitsPerSample, data };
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
 * @returns typed samples: Uint8Array (8-bit), Uint16Array (unsigned 16-bit)
 *          or Float32Array (float), chunky row-major order.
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

/**
 * Convert typed tile samples into a Uint8ClampedArray RGBA array.
 * Handles grayscale (1 sample), RGB (3 samples) and paletted (1 sample +
 * ColorMap, photometric = 3) images at 8 bits per sample, and grayscale/RGB
 * at unsigned 16 bits per sample (linearly stretched via `sampleToByte`).
 * Assumes Chunky planar configuration (enforced by the samples decoder).
 *
 * @param samples — decoded tile samples from `fetchTypedTileSamples`.
 * @param photometric — TIFF PhotometricInterpretation of the COG.
 * @param colorMap — optional TIFF ColorMap (tag 320): `3 * 2^bits` uint16
 *        values (0–65535) in R, G, B plane order, used when the photometric
 *        interpretation is Palette.
 * @param uint16StretchMax — 16-bit sample value mapped to 255.
 */
export function convertTileToRgba(
  samples: DecodedSamplesTile,
  photometric: PhotometricInterpretation,
  colorMap?: number[],
  uint16StretchMax = 65535,
): Uint8ClampedArray {
  const { width: tileWidth, height: tileLength, samplesPerPixel, bitsPerSample: bits, data } =
    samples;
  const rgba = new Uint8ClampedArray(tileWidth * tileLength * 4);

  if (bits !== 8 && bits !== 16) {
    throw new Error(
      `decodeCogTile supports 8-bit and 16-bit samples. Got ${bits} bits; ` +
        'use decodeCogTileSamples for raw Float32 values.',
    );
  }
  if (photometric === PhotometricInterpretation.Palette && bits !== 8) {
    throw new Error(
      `Paletted COGs with ${bits}-bit palette indices are not supported (8-bit expected).`,
    );
  }

  for (let y = 0; y < tileLength; y++) {
    for (let x = 0; x < tileWidth; x++) {
      const pixelIndex = (y * tileWidth + x) * 4;
      const sampleOffset = (y * tileWidth + x) * samplesPerPixel;

      let r = 0;
      let g = 0;
      let b = 0;

      if (
        photometric === PhotometricInterpretation.Palette &&
        colorMap &&
        samplesPerPixel === 1
      ) {
        // Sample value is a palette index; ColorMap planes hold uint16
        // channel values (0–65535), scaled down to 8-bit here.
        const idx = data[sampleOffset] ?? 0;
        r = (colorMap[idx] ?? 0) >> 8;
        g = (colorMap[256 + idx] ?? 0) >> 8;
        b = (colorMap[512 + idx] ?? 0) >> 8;
      } else {
        if (samplesPerPixel >= 1) {
          r = sampleToByte(data[sampleOffset] ?? 0, bits, uint16StretchMax);
          g = r;
          b = r;
        }
        if (samplesPerPixel >= 3) {
          r = sampleToByte(data[sampleOffset] ?? 0, bits, uint16StretchMax);
          g = sampleToByte(data[sampleOffset + 1] ?? 0, bits, uint16StretchMax);
          b = sampleToByte(data[sampleOffset + 2] ?? 0, bits, uint16StretchMax);
        }

        // Photometric inversion for grayscale
        if (samplesPerPixel === 1 && photometric === PhotometricInterpretation.WhiteIsZero) {
          r = 255 - r;
          g = 255 - g;
          b = 255 - b;
        }
      }

      rgba[pixelIndex] = r;
      rgba[pixelIndex + 1] = g;
      rgba[pixelIndex + 2] = b;
      rgba[pixelIndex + 3] = 255; // opaque alpha
    }
  }

  return rgba;
}
