/**
 * @module core/cog-decompress
 *
 * Purpose:
 *   Decompression of individual COG internal tile byte blocks, according to
 *   the TIFF Compression tag (259). This is the first step of tile decoding,
 *   before predictor undo (see `cog-predictor.ts`) and pixel conversion.
 *
 * Data flow:
 *   raw tile bytes (fetched via HTTP Range)
 *     -> `decompressTile(raw, compression)`
 *     -> decompressed bytes (still predictor-encoded, if any)
 *     -> predictor undo + pixel conversion in `cog-decoder.ts`.
 *
 * Key design decisions / invariants:
 *   - Supported compressions: None (1), LZW (5, TIFF variant — the GDAL COG
 *     default), Deflate (8) and PackBits (32773).
 *   - Deflate uses the native `DecompressionStream('deflate')` API
 *     (Chrome/Edge 115+, Firefox 118+, Safari 17+); no pako dependency.
 *   - All functions are pure (no DOM, no CesiumJS) so they can run in a
 *     Service Worker or Web Worker.
 */

import { TiffCompression } from './cog-types';

/**
 * Decompress PackBits TIFF compression (tag 32773).
 * PackBits is a simple run-length encoding used by TIFF and COG: each packet
 * starts with a header byte `n`. If `0 <= n <= 127`, the next `n + 1` bytes
 * are copied literally. If `129 <= n <= 255`, the next byte is repeated
 * `257 - n` times. Header `128` is a no-operation.
 */
function decodePackBits(data: Uint8Array): Uint8Array {
  const output: number[] = [];
  let i = 0;
  while (i < data.length) {
    const header = data[i] ?? 0;
    i++;
    if (header >= 0 && header <= 127) {
      // Literal run: next (header + 1) bytes are copied as-is.
      const runLength = header + 1;
      for (let j = 0; j < runLength && i < data.length; j++) {
        const value = data[i] ?? 0;
        output.push(value);
        i++;
      }
    } else if (header >= 129 && header <= 255) {
      // Replicated run: next byte is repeated (257 - header) times.
      const runLength = 257 - header;
      const value = data[i] ?? 0;
      i++;
      for (let j = 0; j < runLength; j++) {
        output.push(value);
      }
    } else if (header === 128) {
      // No-op: ignore.
    }
  }
  return Uint8Array.from(output);
}

/**
 * Decompress raw Deflate (TIFF compression 8).
 * Uses the native `DecompressionStream('deflate')` API
 * (Chrome 115+, Edge 115+, Firefox 118+, Safari 17+).
 *
 * @param data — compressed tile bytes.
 * @returns decompressed bytes (predictor-encoded if a predictor is set).
 * @throws if `DecompressionStream` is unavailable in this runtime.
 */
async function decodeDeflate(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'Deflate compression (TIFF tag 8) requires the DecompressionStream API. ' +
        'Ensure running on a browser that supports it, or use uncompressed (1) or PackBits (32773) COGs.',
    );
  }
  // Copy into a standalone ArrayBuffer so the Blob part type-checks against
  // `Uint8Array<ArrayBuffer>` (Range fetch results may be views).
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const compressed = new Blob([copy.buffer], { type: 'application/octet-stream' });
  const decompressStream = new DecompressionStream('deflate');
  const stream = compressed.stream().pipeThrough(decompressStream);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalLength += value.length;
  }
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/**
 * Decompress LZW (TIFF compression 5) — the TIFF variant of LZW, as produced
 * by GDAL/libtiff (`-co COMPRESS=LZW`, the GDAL COG default).
 *
 * TIFF LZW specifics (vs. GIF):
 *   - Codes are packed **MSB-first** into the byte stream.
 *   - Special codes: 256 = ClearCode (reset table), 257 = EndOfInformation.
 *   - The table starts with entries 0–255 (single bytes); the first free
 *     entry is 258. Code width starts at 9 bits and grows to 12; the table
 *     holds at most 4096 entries (the encoder emits ClearCode when full).
 *   - **Early change**: the width grows when the next free entry reaches
 *     `2^width − 1` (one code earlier than GIF). Verified byte-for-byte
 *     against GDAL-generated COGs in `tests/cog-decoder.test.ts`.
 *
 * @param data — compressed tile bytes.
 * @returns decompressed bytes (predictor-encoded if a predictor is set).
 * @throws on an invalid code referencing a table entry that does not exist.
 */
function decodeLzw(data: Uint8Array): Uint8Array {
  const CLEAR_CODE = 256;
  const EOI_CODE = 257;
  const FIRST_FREE_CODE = 258;
  const MAX_TABLE_SIZE = 4096; // 2^12
  const MAX_WIDTH = 12;

  let table: Uint8Array[] = [];
  let nextCode = FIRST_FREE_CODE;
  let width = 9;
  let prev: Uint8Array | null = null;

  const resetTable = (): void => {
    table = [];
    for (let i = 0; i < 256; i++) {
      table.push(new Uint8Array([i]));
    }
    table.push(new Uint8Array(0), new Uint8Array(0)); // ClearCode, EOI placeholders
    nextCode = FIRST_FREE_CODE;
    width = 9;
    prev = null;
  };
  resetTable();

  // MSB-first bit reader: codes are read from the high bits of the stream.
  let bitBuffer = 0;
  let bitCount = 0;
  let bytePos = 0;
  const readCode = (codeWidth: number): number => {
    while (bitCount < codeWidth) {
      if (bytePos >= data.length) return -1;
      bitBuffer = (bitBuffer << 8) | (data[bytePos] ?? 0);
      bytePos++;
      bitCount += 8;
    }
    const code = (bitBuffer >>> (bitCount - codeWidth)) & ((1 << codeWidth) - 1);
    bitCount -= codeWidth;
    bitBuffer &= (1 << bitCount) - 1;
    return code;
  };

  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const code = readCode(width);
    if (code === -1) break; // truncated stream: return what we have
    if (code === CLEAR_CODE) {
      resetTable();
      continue;
    }
    if (code === EOI_CODE) break;

    let entry: Uint8Array;
    const existing = code < nextCode ? table[code] : undefined;
    if (existing && existing.length > 0) {
      entry = existing;
    } else if (code === nextCode && prev !== null) {
      // KwKwK case: the code refers to the entry being built right now
      // (prev + its own first byte).
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev);
      entry[prev.length] = prev[0] ?? 0;
    } else {
      throw new Error(
        `Invalid TIFF LZW code ${code} (next free entry ${nextCode}, width ${width} bits).`,
      );
    }

    chunks.push(entry);
    totalLength += entry.length;

    if (prev !== null && nextCode < MAX_TABLE_SIZE) {
      const newEntry = new Uint8Array(prev.length + 1);
      newEntry.set(prev);
      newEntry[prev.length] = entry[0] ?? 0;
      table[nextCode] = newEntry;
      nextCode++;
      // TIFF early change: widen one code before the width would overflow.
      if (width < MAX_WIDTH && nextCode >= (1 << width) - 1) {
        width++;
      }
    }
    prev = entry;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/**
 * Decompress tile data according to the COG compression type (tag 259).
 *
 * @param raw — compressed tile bytes as fetched via HTTP Range.
 * @param compression — TIFF compression code.
 * @returns decompressed bytes (predictor-encoded if a predictor is set).
 * @throws for unsupported compressions (clear message).
 */
export async function decompressTile(
  raw: Uint8Array,
  compression: TiffCompression,
): Promise<Uint8Array> {
  switch (compression) {
    case TiffCompression.None:
      return raw;
    case TiffCompression.Lzw:
      return decodeLzw(raw);
    case TiffCompression.PackBits:
      return decodePackBits(raw);
    case TiffCompression.Deflate:
      return decodeDeflate(raw);
    default:
      throw new Error(
        `Unsupported TIFF compression: ${compression}. ` +
          'Supported: None (1), LZW (5), Deflate (8), PackBits (32773).',
      );
  }
}
