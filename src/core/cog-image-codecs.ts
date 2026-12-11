/**
 * @module core/cog-image-codecs
 *
 * Purpose:
 *   Decode JPEG- (TIFF compression 7 / OJPEG 6) and WebP-compressed (50001)
 *   TIFF tiles with the browser's native image decoder (`createImageBitmap`),
 *   returning raw RGBA bytes that the samples pipeline then treats as
 *   8-bit samples. These codecs store finished images, not a byte stream,
 *   so they cannot go through `decompressTile` + predictor undo (their
 *   predictor is always 1 in practice).
 *
 * Data flow:
 *   raw tile bytes (HTTP Range)
 *     -> optional JPEG table (tag 347) splicing
 *     -> `createImageBitmap(Blob)` (Chromium/Firefox/Safari; also workers)
 *     -> RGBA bytes -> channel extraction in `cog-samples.ts`.
 *
 * Key design decisions / invariants:
 *   - JPEG tables (tag 347): when present and the tile stream lacks its own
 *     SOI, the tables segment is spliced: `FFD8 <tables> <tile> FFD9`.
 *     GDAL/libtiff writes complete interchange streams per tile, in which
 *     case the spliced copy is still a valid JPEG (duplicate DQT/DHT
 *     segments are legal).
 *   - Decoding requires a browser/worker runtime with `createImageBitmap`;
 *     in Node.js (unit tests) calls fail with an explicit message instead
 *     of a confusing ReferenceError.
 *   - Pure core module: only DOM types used are Blob/createImageBitmap,
 *     both available in dedicated workers.
 */

import { TiffCompression } from './cog-types';

/** True when this runtime can decode JPEG/WebP tiles via createImageBitmap. */
export function supportsImageCodecs(): boolean {
  return typeof createImageBitmap === 'function';
}

/**
 * Splice JPEG tables (tag 347) into an abbreviated JPEG tile stream.
 * Returns the original bytes unchanged when no tables are supplied.
 *
 * @param tileBytes — compressed JPEG tile bytes as stored in the TIFF.
 * @param jpegTables — optional tag-347 payload (may itself start with SOI).
 */
export function spliceJpegTables(tileBytes: Uint8Array, jpegTables?: Uint8Array): Uint8Array {
  if (!jpegTables || jpegTables.length === 0) return tileBytes;
  const hasSoi = tileBytes[0] === 0xff && tileBytes[1] === 0xd8;
  let tableBytes = jpegTables;
  // Normalise the tables segment to bare segment payloads between SOI/EOI.
  if (tableBytes[0] === 0xff && tableBytes[1] === 0xd8) {
    tableBytes = tableBytes.subarray(2);
  }
  if (
    tableBytes.length >= 2 &&
    tableBytes[tableBytes.length - 2] === 0xff &&
    tableBytes[tableBytes.length - 1] === 0xd9
  ) {
    tableBytes = tableBytes.subarray(0, tableBytes.length - 2);
  }
  let body = tileBytes;
  if (hasSoi) body = body.subarray(2);
  if (body.length >= 2 && body[body.length - 2] === 0xff && body[body.length - 1] === 0xd9) {
    body = body.subarray(0, body.length - 2);
  }
  const out = new Uint8Array(2 + tableBytes.length + body.length + 2);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(tableBytes, 2);
  out.set(body, 2 + tableBytes.length);
  out[out.length - 2] = 0xff;
  out[out.length - 1] = 0xd9;
  return out;
}

/**
 * Decode one JPEG/WebP TIFF tile into RGBA bytes via createImageBitmap.
 *
 * @param raw — tile bytes as stored in the file.
 * @param compression — TIFF compression code (7 JPEG or 50001 WebP).
 * @param jpegTables — optional TIFF tag-347 payload for abbreviated JPEG.
 * @returns decoded pixels: `{width, height, rgba}` (RGBA8, row-major).
 * @throws when createImageBitmap is unavailable (e.g. Node.js tests).
 */
export async function decodeImageTileBytes(
  raw: Uint8Array,
  compression: TiffCompression,
  jpegTables?: Uint8Array,
): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> {
  if (!supportsImageCodecs()) {
    throw new Error(
      `TIFF compression ${compression} (${compression === TiffCompression.Webp ? 'WebP' : 'JPEG'}) ` +
        'requires the browser createImageBitmap API, which is unavailable in this runtime. ' +
        'Run in a browser/worker, or re-encode with GDAL (-co COMPRESS=DEFLATE).',
    );
  }
  const bytes =
    compression === TiffCompression.Jpeg || compression === TiffCompression.OJopeg
      ? spliceJpegTables(raw, jpegTables)
      : raw;
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const mime = compression === TiffCompression.Webp ? 'image/webp' : 'image/jpeg';
  const blob = new Blob([copy.buffer], { type: mime });
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch (err) {
    throw new Error(
      `Failed to decode ${compression === TiffCompression.Webp ? 'WebP' : 'JPEG'} TIFF tile ` +
        `(${bytes.length} bytes) with createImageBitmap: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  try {
    const canvasLike = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvasLike.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable');
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    return { width: bitmap.width, height: bitmap.height, rgba: imageData.data };
  } finally {
    bitmap.close?.();
  }
}
