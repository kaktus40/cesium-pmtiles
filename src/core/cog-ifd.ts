/**
 * @module core/cog-ifd
 *
 * Purpose:
 *   Low-level TIFF header / IFD (Image File Directory) parsing primitives for
 *   Cloud Optimized GeoTIFF (COG) files: little-endian readers, IFD entry
 *   listing, and resolution of inline vs. offset-stored tag values.
 *
 * Data flow:
 *   first bytes of a COG (fetched via HTTP Range by `cog-decoder.ts`)
 *     -> header validation (byte order "II", magic 42, first IFD offset)
 *     -> `parseIfd` per IFD (main image + overview chain)
 *     -> `findIfdEntry` / `resolveIfdValue` per tag in `readCogMetadata`.
 *
 * Key design decisions / invariants:
 *   - Little-endian ("II") only — all multi-byte reads pass `true` for
 *     little-endian to DataView. Big-endian COGs are rejected by the caller.
 *   - An IFD entry is 12 bytes: tag (uint16), type (uint16), count (uint32),
 *     value-or-offset (uint32). Values totalling <= 4 bytes are stored inline
 *     in the value-or-offset field (left-justified); larger values are stored
 *     at the file offset given by that field.
 *   - Pure TypeScript, no DOM/CesiumJS dependency (worker-safe).
 */

import { IfdEntry, TiffType } from './cog-types';

/** TIFF header size in bytes: byte order (2) + magic (42) (2) + IFD offset (4). */
export const TIFF_HEADER_SIZE = 8;

/** Size of one IFD entry in bytes: tag(2) + type(2) + count(4) + value/offset(4). */
export const IFD_ENTRY_SIZE = 12;

/**
 * Read a little-endian unsigned 16-bit integer from a DataView.
 *
 * @param view — DataView over the header buffer.
 * @param offset — byte offset of the value.
 */
export function readUint16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

/**
 * Read a little-endian unsigned 32-bit integer from a DataView.
 *
 * @param view — DataView over the header buffer.
 * @param offset — byte offset of the value.
 */
export function readUint32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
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
      return 1;
    case TiffType.Short:
    case TiffType.SShort:
      return 2;
    case TiffType.Long:
    case TiffType.SLong:
    case TiffType.Float:
      return 4;
    case TiffType.Double:
    case TiffType.Rational:
      return 8;
    default:
      return 1;
  }
}

/**
 * Resolve the effective value(s) of an IFD entry. If the value fits in 4 bytes
 * it is stored inline in the `valueOffset` field; otherwise `valueOffset` is
 * a file offset where the actual values begin.
 *
 * @param buffer — header buffer containing the referenced values.
 * @param entry — the IFD entry to resolve.
 * @returns numeric values decoded per the entry's TIFF type, plus whether
 *          they were read via a file offset (`isOffset`).
 */
export function resolveIfdValue(
  buffer: ArrayBuffer,
  entry: IfdEntry,
): { values: number[]; isOffset: boolean } {
  const typeSize = tiffTypeSize(entry.type);
  const totalBytes = entry.count * typeSize;

  if (totalBytes <= 4) {
    // Value is stored inline in the 4-byte value/offset field itself.
    // Reconstruct those 4 little-endian bytes and read from them.
    const inlineBytes = new Uint8Array(4);
    new DataView(inlineBytes.buffer).setUint32(0, entry.valueOffset, true);
    return { values: decodeIfdValues(inlineBytes, entry.type, entry.count), isOffset: false };
  }

  // Value is stored at the file offset given by valueOffset. The caller must
  // guarantee the buffer covers that range (see `decodeIfdValues` for reading
  // fetched slices that live outside the initial header window).
  const view = new DataView(buffer);
  const values: number[] = [];
  for (let i = 0; i < entry.count; i++) {
    values.push(readTypedValue(view, entry.valueOffset + i * typeSize, entry.type));
  }
  return { values, isOffset: true };
}

/**
 * Read one typed little-endian numeric value from a DataView.
 *
 * @param view — DataView over the bytes to decode.
 * @param byteOffset — offset of the value within the view.
 * @param type — TIFF field type code.
 * @returns the decoded number (`0` for unsupported types such as ASCII).
 */
function readTypedValue(view: DataView, byteOffset: number, type: TiffType): number {
  switch (type) {
    case TiffType.Byte:
      return view.getUint8(byteOffset);
    case TiffType.Short:
      return view.getUint16(byteOffset, true);
    case TiffType.Long:
      return view.getUint32(byteOffset, true);
    case TiffType.SShort:
      return view.getInt16(byteOffset, true);
    case TiffType.SLong:
      return view.getInt32(byteOffset, true);
    case TiffType.Float:
      return view.getFloat32(byteOffset, true);
    case TiffType.Double:
      return view.getFloat64(byteOffset, true);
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
 * @param bytes — slice holding exactly the encoded values, little-endian.
 * @param type — TIFF field type code of the values.
 * @param count — number of values to decode.
 * @returns decoded numbers in file order.
 */
export function decodeIfdValues(bytes: Uint8Array, type: TiffType, count: number): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const typeSize = tiffTypeSize(type);
  const values: number[] = [];
  for (let i = 0; i < count; i++) {
    values.push(readTypedValue(view, i * typeSize, type));
  }
  return values;
}

/**
 * Parse all IFD entries starting at `ifdOffset`.
 * Layout: uint16 entry count, then `count` 12-byte entries.
 *
 * @param buffer — header buffer.
 * @param ifdOffset — byte offset of the IFD.
 * @returns entries in file order (tags are sorted ascending per TIFF spec).
 */
export function parseIfd(buffer: ArrayBuffer, ifdOffset: number): IfdEntry[] {
  const view = new DataView(buffer);
  const numEntries = readUint16(view, ifdOffset);
  const entries: IfdEntry[] = [];
  let offset = ifdOffset + 2;
  for (let i = 0; i < numEntries; i++) {
    const tag = readUint16(view, offset);
    const type = readUint16(view, offset + 2);
    const count = readUint32(view, offset + 4);
    const valueOffset = readUint32(view, offset + 8);
    entries.push({ tag, type, count, valueOffset });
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
