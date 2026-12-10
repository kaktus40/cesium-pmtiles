/**
 * @module core/cog-ifd
 *
 * Purpose:
 *   Low-level TIFF header / IFD (Image File Directory) parsing primitives for
 *   Cloud Optimized GeoTIFF (COG) files: endian-aware readers, IFD entry
 *   listing, and resolution of inline vs. offset-stored tag values.
 *
 * Data flow:
 *   first bytes of a COG (fetched via HTTP Range by `cog-decoder.ts`)
 *     -> header validation (byte order "II"/"MM", magic 42 classic or 43
 *        BigTIFF, first IFD offset) via `parseTiffHeader`
 *     -> `parseIfd` per IFD (main image + overview chain)
 *     -> `findIfdEntry` / `resolveIfdValue` per tag in `readCogMetadata`.
 *
 * Key design decisions / invariants:
 *   - Both byte orders are supported: every multi-byte read passes the
 *     file's `littleEndian` flag to DataView. Default parameters stay
 *     little-endian for backward compatibility with older callers/tests.
 *   - Classic TIFF IFD entries are 12 bytes: tag (uint16), type (uint16),
 *     count (uint32), value-or-offset (uint32). BigTIFF entries are 20
 *     bytes: count and value-or-offset become uint64. Values totalling
 *     <= 4 bytes (classic) or <= 8 bytes (BigTIFF) are stored inline in
 *     the value field (left-justified in file byte order); larger values
 *     are stored at the file offset given by that field.
 *   - `IfdEntry.valueBytes` keeps the raw value-field bytes so inline
 *     values (including a single DOUBLE) round-trip exactly even when the
 *     numeric `valueOffset` would lose precision above 2^53.
 *   - Pure TypeScript, no DOM/CesiumJS dependency (worker-safe).
 */

import { IfdEntry, TiffType } from './cog-types';

/** TIFF header size in bytes (classic): byte order (2) + magic (42) (2) + IFD offset (4). */
export const TIFF_HEADER_SIZE = 8;

/** Size of one classic-TIFF IFD entry in bytes: tag(2) + type(2) + count(4) + value/offset(4). */
export const IFD_ENTRY_SIZE = 12;

/** Size of one BigTIFF IFD entry in bytes: tag(2) + type(2) + count(8) + value/offset(8). */
export const BIGTIFF_IFD_ENTRY_SIZE = 20;

/** Parsed TIFF/BigTIFF header facts needed by all downstream readers. */
export interface TiffHeaderInfo {
  /** True for little-endian ("II"), false for big-endian ("MM"). */
  littleEndian: boolean;
  /** True for BigTIFF (magic 43). */
  isBigTiff: boolean;
  /** Byte offset of the first IFD. */
  firstIfdOffset: number;
  /** Bytes per IFD entry (12 classic, 20 BigTIFF). */
  entrySize: number;
  /** Inline value capacity in bytes (4 classic, 8 BigTIFF). */
  inlineSize: number;
}

/**
 * Parse and validate a TIFF header from its first bytes.
 *
 * @param bytes — at least 8 bytes (16 for BigTIFF) from the file start.
 * @returns header facts (endianness, flavour, first IFD offset).
 * @throws on unknown byte-order marker or magic other than 42/43.
 */
export function parseTiffHeader(bytes: Uint8Array): TiffHeaderInfo {
  if (bytes.length < 8) {
    throw new Error(`TIFF header too short (${bytes.length} bytes, expected >= 8).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  let littleEndian: boolean;
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true; // "II"
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false; // "MM"
  } else {
    throw new Error(
      `Invalid TIFF byte-order marker 0x${b0.toString(16)}${b1.toString(16)} (expected "II" or "MM").`,
    );
  }
  const magic = view.getUint16(2, littleEndian);
  if (magic === 42) {
    return {
      littleEndian,
      isBigTiff: false,
      firstIfdOffset: view.getUint32(4, littleEndian),
      entrySize: IFD_ENTRY_SIZE,
      inlineSize: 4,
    };
  }
  if (magic === 43) {
    if (bytes.length < 16) {
      throw new Error(`BigTIFF header too short (${bytes.length} bytes, expected >= 16).`);
    }
    const offsetSize = view.getUint16(4, littleEndian);
    if (offsetSize !== 8) {
      throw new Error(`Invalid BigTIFF offset size ${offsetSize} (expected 8).`);
    }
    const first = readUint64(view, 8, littleEndian);
    return {
      littleEndian,
      isBigTiff: true,
      firstIfdOffset: numberFromUint64(first),
      entrySize: BIGTIFF_IFD_ENTRY_SIZE,
      inlineSize: 8,
    };
  }
  throw new Error(`Invalid TIFF magic number: ${magic}. Expected 42 (classic) or 43 (BigTIFF).`);
}

/** Convert a uint64 (two uint32 halves) to a JS number, checking safety. */
function numberFromUint64(value: { low: number; high: number }): number {
  if (value.high > 0x1fffff) {
    throw new Error('TIFF 64-bit value exceeds the safe JavaScript number range (2^53).');
  }
  return value.high * 2 ** 32 + value.low;
}

/** Read an unsigned 64-bit integer as two 32-bit halves (exact up to 2^53). */
export function readUint64(
  view: DataView,
  offset: number,
  littleEndian = true,
): { low: number; high: number } {
  if (littleEndian) {
    return { low: view.getUint32(offset, true), high: view.getUint32(offset + 4, true) };
  }
  return { high: view.getUint32(offset, false), low: view.getUint32(offset + 4, false) };
}

/**
 * Read an unsigned 16-bit integer from a DataView.
 *
 * @param view — DataView over the header buffer.
 * @param offset — byte offset of the value.
 * @param littleEndian — byte order (default true for backward compatibility).
 */
export function readUint16(view: DataView, offset: number, littleEndian = true): number {
  return view.getUint16(offset, littleEndian);
}

/**
 * Read an unsigned 32-bit integer from a DataView.
 *
 * @param view — DataView over the header buffer.
 * @param offset — byte offset of the value.
 * @param littleEndian — byte order (default true for backward compatibility).
 */
export function readUint32(view: DataView, offset: number, littleEndian = true): number {
  return view.getUint32(offset, littleEndian);
}

/**
 * Read an ASCII string from an ArrayBuffer at a given offset and length.
 * Used for the GDAL_NODATA tag (42113), stored as ASCII (may be NUL-terminated).
 *
 * @param buffer — header buffer.
 * @param offset — byte offset where the string starts.
 * @param length — number of bytes to read.
 */
export function readAscii(buffer: ArrayBuffer, offset: number, length: number): string {
  const bytes = new Uint8Array(buffer, offset, length);
  let str = '';
  for (let i = 0; i < length; i++) {
    str += String.fromCharCode(bytes[i] ?? 0);
  }
  return str;
}

/**
 * Get the number of bytes occupied by one value of a TIFF data type.
 *
 * @param type — TIFF field type code (see `TiffType`).
 * @returns size in bytes (1 for unknown/ASCII types).
 */
export function tiffTypeSize(type: TiffType): number {
  switch (type) {
    case TiffType.Byte:
    case TiffType.SByte:
    case TiffType.Undefined:
    case TiffType.Ascii:
      return 1;
    case TiffType.Short:
    case TiffType.SShort:
      return 2;
    case TiffType.Long:
    case TiffType.SLong:
    case TiffType.Float:
    case TiffType.IFD:
      return 4;
    case TiffType.Double:
    case TiffType.Rational:
    case TiffType.SRational:
    case TiffType.LONG8:
    case TiffType.SLONG8:
    case TiffType.IFD8:
      return 8;
    default:
      return 1;
  }
}

/**
 * Resolve the effective value(s) of an IFD entry. If the value fits in the
 * inline capacity (4 bytes classic, 8 BigTIFF — pass `inlineSize`), it is
 * decoded from the entry's raw value-field bytes; otherwise `valueOffset`
 * is a file offset where the actual values begin in `buffer`.
 *
 * @param buffer — header buffer containing offset-stored values.
 * @param entry — the IFD entry to resolve.
 * @param littleEndian — file byte order (default true).
 * @param inlineSize — inline capacity in bytes (default 4).
 * @returns numeric values decoded per the entry's TIFF type, plus whether
 *          they were read via a file offset (`isOffset`).
 */
export function resolveIfdValue(
  buffer: ArrayBuffer,
  entry: IfdEntry,
  littleEndian = true,
  inlineSize = 4,
): { values: number[]; isOffset: boolean } {
  const typeSize = tiffTypeSize(entry.type);
  const totalBytes = entry.count * typeSize;

  if (totalBytes <= inlineSize) {
    // Value stored inline in the value field (left-justified in file order).
    let inlineBytes: Uint8Array;
    if (entry.valueBytes) {
      inlineBytes = entry.valueBytes;
    } else {
      inlineBytes = new Uint8Array(inlineSize);
      const view = new DataView(inlineBytes.buffer);
      if (inlineSize === 8) {
        // entry.valueOffset held a uint64 number: write it back exactly.
        view.setUint32(0, entry.valueOffset >>> 0, littleEndian);
        view.setUint32(4, Math.floor(entry.valueOffset / 2 ** 32), littleEndian);
        if (!littleEndian) {
          // Big-endian uint64: high half first — rewrite in file order.
          const tmp = new Uint8Array(inlineBytes);
          inlineBytes.set(tmp.subarray(4), 0);
          inlineBytes.set(tmp.subarray(0, 4), 4);
        }
      } else {
        view.setUint32(0, entry.valueOffset, littleEndian);
      }
    }
    return {
      values: decodeIfdValues(inlineBytes, entry.type, entry.count, littleEndian),
      isOffset: false,
    };
  }

  // Value stored at the file offset given by valueOffset. The caller must
  // guarantee the buffer covers that range (see `decodeIfdValues` for
  // reading fetched slices outside the initial header window).
  const view = new DataView(buffer);
  const values: number[] = [];
  for (let i = 0; i < entry.count; i++) {
    values.push(readTypedValue(view, entry.valueOffset + i * typeSize, entry.type, littleEndian));
  }
  return { values, isOffset: true };
}

/**
 * Read one typed numeric value from a DataView.
 *
 * @param view — DataView over the bytes to decode.
 * @param byteOffset — offset of the value within the view.
 * @param type — TIFF field type code.
 * @param littleEndian — byte order (default true).
 * @returns the decoded number (`0` for unsupported types such as ASCII).
 */
function readTypedValue(
  view: DataView,
  byteOffset: number,
  type: TiffType,
  littleEndian = true,
): number {
  switch (type) {
    case TiffType.Byte:
    case TiffType.Undefined:
      return view.getUint8(byteOffset);
    case TiffType.SByte:
      return view.getInt8(byteOffset);
    case TiffType.Short:
      return view.getUint16(byteOffset, littleEndian);
    case TiffType.SShort:
      return view.getInt16(byteOffset, littleEndian);
    case TiffType.Long:
    case TiffType.IFD:
      return view.getUint32(byteOffset, littleEndian);
    case TiffType.SLong:
      return view.getInt32(byteOffset, littleEndian);
    case TiffType.Float:
      return view.getFloat32(byteOffset, littleEndian);
    case TiffType.Double:
      return view.getFloat64(byteOffset, littleEndian);
    case TiffType.LONG8:
    case TiffType.IFD8: {
      const { low, high } = readUint64(view, byteOffset, littleEndian);
      return high * 2 ** 32 + low;
    }
    case TiffType.SLONG8: {
      const { low, high } = readUint64(view, byteOffset, littleEndian);
      const unsigned = high * 2 ** 32 + low;
      return unsigned >= 2 ** 63 ? unsigned - 2 ** 64 : unsigned;
    }
    default:
      return 0;
  }
}

/**
 * Decode `count` numeric tag values from a standalone byte slice that starts
 * exactly at the values (no file offset involved). Used by
 * `readCogMetadata` for tag arrays (TileOffsets, ColorMap, georeferencing…)
 * fetched on demand via HTTP Range when they lie outside the initial 8 KiB
 * header window — e.g. the 36000×36000 ESA WorldCover COGs, whose tile-offset
 * arrays alone exceed the first window.
 *
 * @param bytes — slice holding exactly the encoded values, in file byte order.
 * @param type — TIFF field type code of the values.
 * @param count — number of values to decode.
 * @param littleEndian — file byte order (default true).
 * @returns decoded numbers in file order.
 */
export function decodeIfdValues(
  bytes: Uint8Array,
  type: TiffType,
  count: number,
  littleEndian = true,
): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const typeSize = tiffTypeSize(type);
  const values: number[] = [];
  for (let i = 0; i < count; i++) {
    values.push(readTypedValue(view, i * typeSize, type, littleEndian));
  }
  return values;
}

/**
 * Parse all IFD entries starting at `ifdOffset`.
 * Classic TIFF layout: uint16 entry count, then `count` 12-byte entries.
 * BigTIFF layout: uint64 entry count, then `count` 20-byte entries.
 *
 * @param buffer — header buffer.
 * @param ifdOffset — byte offset of the IFD.
 * @param littleEndian — file byte order (default true).
 * @param isBigTiff — true for BigTIFF files (default false).
 * @returns entries in file order (tags are sorted ascending per TIFF spec).
 */
export function parseIfd(
  buffer: ArrayBuffer,
  ifdOffset: number,
  littleEndian = true,
  isBigTiff = false,
): IfdEntry[] {
  const view = new DataView(buffer);
  const entries: IfdEntry[] = [];
  if (isBigTiff) {
    const { low, high } = readUint64(view, ifdOffset, littleEndian);
    const numEntries = high * 2 ** 32 + low;
    let offset = ifdOffset + 8;
    for (let i = 0; i < numEntries; i++) {
      const tag = view.getUint16(offset, littleEndian);
      const type = view.getUint16(offset + 2, littleEndian) as TiffType;
      const countParts = readUint64(view, offset + 4, littleEndian);
      const count = countParts.high * 2 ** 32 + countParts.low;
      const valueParts = readUint64(view, offset + 12, littleEndian);
      const valueOffset = valueParts.high * 2 ** 32 + valueParts.low;
      const valueBytes = new Uint8Array(buffer, offset + 12, 8).slice();
      entries.push({ tag, type, count, valueOffset, valueBytes });
      offset += BIGTIFF_IFD_ENTRY_SIZE;
    }
    return entries;
  }
  const numEntries = readUint16(view, ifdOffset, littleEndian);
  let offset = ifdOffset + 2;
  for (let i = 0; i < numEntries; i++) {
    const tag = readUint16(view, offset, littleEndian);
    const type = readUint16(view, offset + 2, littleEndian) as TiffType;
    const count = readUint32(view, offset + 4, littleEndian);
    const valueOffset = readUint32(view, offset + 8, littleEndian);
    const valueBytes = new Uint8Array(buffer, offset + 8, 4).slice();
    entries.push({ tag, type, count, valueOffset, valueBytes });
    offset += IFD_ENTRY_SIZE;
  }
  return entries;
}

/**
 * Find an IFD entry by tag number.
 *
 * @param entries — entries of one IFD (from `parseIfd`).
 * @param tag — TIFF tag number (e.g. 256 for ImageWidth).
 * @returns the entry, or `undefined` when the tag is absent.
 */
export function findIfdEntry(entries: IfdEntry[], tag: number): IfdEntry | undefined {
  return entries.find((e) => e.tag === tag);
}
