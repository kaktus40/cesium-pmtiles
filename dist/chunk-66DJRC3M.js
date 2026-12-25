import {
  PromiseLruCache,
  toStandaloneArrayBuffer
} from "./chunk-KC5WRMLJ.js";

// src/core/cog-types.ts
var TiffByteOrder = /* @__PURE__ */ ((TiffByteOrder2) => {
  TiffByteOrder2[TiffByteOrder2["LittleEndian"] = 18761] = "LittleEndian";
  TiffByteOrder2[TiffByteOrder2["BigEndian"] = 19789] = "BigEndian";
  return TiffByteOrder2;
})(TiffByteOrder || {});
var TiffType = /* @__PURE__ */ ((TiffType3) => {
  TiffType3[TiffType3["Byte"] = 1] = "Byte";
  TiffType3[TiffType3["Ascii"] = 2] = "Ascii";
  TiffType3[TiffType3["Short"] = 3] = "Short";
  TiffType3[TiffType3["Long"] = 4] = "Long";
  TiffType3[TiffType3["Rational"] = 5] = "Rational";
  TiffType3[TiffType3["SByte"] = 6] = "SByte";
  TiffType3[TiffType3["Undefined"] = 7] = "Undefined";
  TiffType3[TiffType3["SShort"] = 8] = "SShort";
  TiffType3[TiffType3["SLong"] = 9] = "SLong";
  TiffType3[TiffType3["SRational"] = 10] = "SRational";
  TiffType3[TiffType3["Float"] = 11] = "Float";
  TiffType3[TiffType3["Double"] = 12] = "Double";
  TiffType3[TiffType3["IFD"] = 13] = "IFD";
  TiffType3[TiffType3["LONG8"] = 16] = "LONG8";
  TiffType3[TiffType3["SLONG8"] = 17] = "SLONG8";
  TiffType3[TiffType3["IFD8"] = 18] = "IFD8";
  return TiffType3;
})(TiffType || {});
var TiffCompression = /* @__PURE__ */ ((TiffCompression2) => {
  TiffCompression2[TiffCompression2["None"] = 1] = "None";
  TiffCompression2[TiffCompression2["CcittRle"] = 2] = "CcittRle";
  TiffCompression2[TiffCompression2["CcittFax3"] = 3] = "CcittFax3";
  TiffCompression2[TiffCompression2["CcittFax4"] = 4] = "CcittFax4";
  TiffCompression2[TiffCompression2["Lzw"] = 5] = "Lzw";
  TiffCompression2[TiffCompression2["OJopeg"] = 6] = "OJopeg";
  TiffCompression2[TiffCompression2["Jpeg"] = 7] = "Jpeg";
  TiffCompression2[TiffCompression2["Deflate"] = 8] = "Deflate";
  TiffCompression2[TiffCompression2["Next"] = 32766] = "Next";
  TiffCompression2[TiffCompression2["CcittRleWordAligned"] = 32771] = "CcittRleWordAligned";
  TiffCompression2[TiffCompression2["PackBits"] = 32773] = "PackBits";
  TiffCompression2[TiffCompression2["ThunderScan"] = 32809] = "ThunderScan";
  TiffCompression2[TiffCompression2["DeflateLegacy"] = 32946] = "DeflateLegacy";
  TiffCompression2[TiffCompression2["Lerc"] = 34887] = "Lerc";
  TiffCompression2[TiffCompression2["Lzma"] = 34925] = "Lzma";
  TiffCompression2[TiffCompression2["Zstd"] = 5e4] = "Zstd";
  TiffCompression2[TiffCompression2["Webp"] = 50001] = "Webp";
  TiffCompression2[TiffCompression2["JpegXl"] = 50002] = "JpegXl";
  return TiffCompression2;
})(TiffCompression || {});
var PhotometricInterpretation = /* @__PURE__ */ ((PhotometricInterpretation3) => {
  PhotometricInterpretation3[PhotometricInterpretation3["WhiteIsZero"] = 0] = "WhiteIsZero";
  PhotometricInterpretation3[PhotometricInterpretation3["BlackIsZero"] = 1] = "BlackIsZero";
  PhotometricInterpretation3[PhotometricInterpretation3["Rgb"] = 2] = "Rgb";
  PhotometricInterpretation3[PhotometricInterpretation3["Palette"] = 3] = "Palette";
  PhotometricInterpretation3[PhotometricInterpretation3["Mask"] = 4] = "Mask";
  PhotometricInterpretation3[PhotometricInterpretation3["Separated"] = 5] = "Separated";
  PhotometricInterpretation3[PhotometricInterpretation3["YCbCr"] = 6] = "YCbCr";
  PhotometricInterpretation3[PhotometricInterpretation3["Cielab"] = 8] = "Cielab";
  PhotometricInterpretation3[PhotometricInterpretation3["Icclab"] = 9] = "Icclab";
  PhotometricInterpretation3[PhotometricInterpretation3["Itulab"] = 10] = "Itulab";
  PhotometricInterpretation3[PhotometricInterpretation3["CFA"] = 32803] = "CFA";
  PhotometricInterpretation3[PhotometricInterpretation3["LinearRgb"] = 34892] = "LinearRgb";
  return PhotometricInterpretation3;
})(PhotometricInterpretation || {});
var PlanarConfiguration = /* @__PURE__ */ ((PlanarConfiguration3) => {
  PlanarConfiguration3[PlanarConfiguration3["Chunky"] = 1] = "Chunky";
  PlanarConfiguration3[PlanarConfiguration3["Separate"] = 2] = "Separate";
  return PlanarConfiguration3;
})(PlanarConfiguration || {});
var SampleFormat = /* @__PURE__ */ ((SampleFormat2) => {
  SampleFormat2[SampleFormat2["Unsigned"] = 1] = "Unsigned";
  SampleFormat2[SampleFormat2["Signed"] = 2] = "Signed";
  SampleFormat2[SampleFormat2["Float"] = 3] = "Float";
  return SampleFormat2;
})(SampleFormat || {});

// src/core/cog-ifd.ts
var TIFF_HEADER_SIZE = 8;
var IFD_ENTRY_SIZE = 12;
var BIGTIFF_IFD_ENTRY_SIZE = 20;
function parseTiffHeader(bytes) {
  if (bytes.length < 8) {
    throw new Error(`TIFF header too short (${bytes.length} bytes, expected >= 8).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  let littleEndian;
  if (b0 === 73 && b1 === 73) {
    littleEndian = true;
  } else if (b0 === 77 && b1 === 77) {
    littleEndian = false;
  } else {
    throw new Error(
      `Invalid TIFF byte-order marker 0x${b0.toString(16)}${b1.toString(16)} (expected "II" or "MM").`
    );
  }
  const magic = view.getUint16(2, littleEndian);
  if (magic === 42) {
    return {
      littleEndian,
      isBigTiff: false,
      firstIfdOffset: view.getUint32(4, littleEndian),
      entrySize: IFD_ENTRY_SIZE,
      inlineSize: 4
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
      inlineSize: 8
    };
  }
  throw new Error(`Invalid TIFF magic number: ${magic}. Expected 42 (classic) or 43 (BigTIFF).`);
}
function numberFromUint64(value) {
  if (value.high > 2097151) {
    throw new Error("TIFF 64-bit value exceeds the safe JavaScript number range (2^53).");
  }
  return value.high * 2 ** 32 + value.low;
}
function readUint64(view, offset, littleEndian = true) {
  if (littleEndian) {
    return { low: view.getUint32(offset, true), high: view.getUint32(offset + 4, true) };
  }
  return { high: view.getUint32(offset, false), low: view.getUint32(offset + 4, false) };
}
function readUint16(view, offset, littleEndian = true) {
  return view.getUint16(offset, littleEndian);
}
function readUint32(view, offset, littleEndian = true) {
  return view.getUint32(offset, littleEndian);
}
function readAscii(buffer, offset, length) {
  const bytes = new Uint8Array(buffer, offset, length);
  let str = "";
  for (let i = 0; i < length; i++) {
    str += String.fromCharCode(bytes[i] ?? 0);
  }
  return str;
}
function tiffTypeSize(type) {
  switch (type) {
    case 1 /* Byte */:
    case 6 /* SByte */:
    case 7 /* Undefined */:
    case 2 /* Ascii */:
      return 1;
    case 3 /* Short */:
    case 8 /* SShort */:
      return 2;
    case 4 /* Long */:
    case 9 /* SLong */:
    case 11 /* Float */:
    case 13 /* IFD */:
      return 4;
    case 12 /* Double */:
    case 5 /* Rational */:
    case 10 /* SRational */:
    case 16 /* LONG8 */:
    case 17 /* SLONG8 */:
    case 18 /* IFD8 */:
      return 8;
    default:
      return 1;
  }
}
function resolveIfdValue(buffer, entry, littleEndian = true, inlineSize = 4) {
  const typeSize = tiffTypeSize(entry.type);
  const totalBytes = entry.count * typeSize;
  if (totalBytes <= inlineSize) {
    let inlineBytes;
    if (entry.valueBytes) {
      inlineBytes = entry.valueBytes;
    } else {
      inlineBytes = new Uint8Array(inlineSize);
      const view2 = new DataView(inlineBytes.buffer);
      if (inlineSize === 8) {
        view2.setUint32(0, entry.valueOffset >>> 0, littleEndian);
        view2.setUint32(4, Math.floor(entry.valueOffset / 2 ** 32), littleEndian);
        if (!littleEndian) {
          const tmp = new Uint8Array(inlineBytes);
          inlineBytes.set(tmp.subarray(4), 0);
          inlineBytes.set(tmp.subarray(0, 4), 4);
        }
      } else {
        view2.setUint32(0, entry.valueOffset, littleEndian);
      }
    }
    return {
      values: decodeIfdValues(inlineBytes, entry.type, entry.count, littleEndian),
      isOffset: false
    };
  }
  const view = new DataView(buffer);
  const values = [];
  for (let i = 0; i < entry.count; i++) {
    values.push(readTypedValue(view, entry.valueOffset + i * typeSize, entry.type, littleEndian));
  }
  return { values, isOffset: true };
}
function readTypedValue(view, byteOffset, type, littleEndian = true) {
  switch (type) {
    case 1 /* Byte */:
    case 7 /* Undefined */:
      return view.getUint8(byteOffset);
    case 6 /* SByte */:
      return view.getInt8(byteOffset);
    case 3 /* Short */:
      return view.getUint16(byteOffset, littleEndian);
    case 8 /* SShort */:
      return view.getInt16(byteOffset, littleEndian);
    case 4 /* Long */:
    case 13 /* IFD */:
      return view.getUint32(byteOffset, littleEndian);
    case 9 /* SLong */:
      return view.getInt32(byteOffset, littleEndian);
    case 11 /* Float */:
      return view.getFloat32(byteOffset, littleEndian);
    case 12 /* Double */:
      return view.getFloat64(byteOffset, littleEndian);
    case 16 /* LONG8 */:
    case 18 /* IFD8 */: {
      const { low, high } = readUint64(view, byteOffset, littleEndian);
      return high * 2 ** 32 + low;
    }
    case 17 /* SLONG8 */: {
      const { low, high } = readUint64(view, byteOffset, littleEndian);
      const unsigned = high * 2 ** 32 + low;
      return unsigned >= 2 ** 63 ? unsigned - 2 ** 64 : unsigned;
    }
    default:
      return 0;
  }
}
function decodeIfdValues(bytes, type, count, littleEndian = true) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const typeSize = tiffTypeSize(type);
  const values = [];
  for (let i = 0; i < count; i++) {
    values.push(readTypedValue(view, i * typeSize, type, littleEndian));
  }
  return values;
}
function parseIfd(buffer, ifdOffset, littleEndian = true, isBigTiff = false) {
  const view = new DataView(buffer);
  const entries = [];
  if (isBigTiff) {
    const { low, high } = readUint64(view, ifdOffset, littleEndian);
    const numEntries2 = high * 2 ** 32 + low;
    let offset2 = ifdOffset + 8;
    for (let i = 0; i < numEntries2; i++) {
      const tag = view.getUint16(offset2, littleEndian);
      const type = view.getUint16(offset2 + 2, littleEndian);
      const countParts = readUint64(view, offset2 + 4, littleEndian);
      const count = countParts.high * 2 ** 32 + countParts.low;
      const valueParts = readUint64(view, offset2 + 12, littleEndian);
      const valueOffset = valueParts.high * 2 ** 32 + valueParts.low;
      const valueBytes = new Uint8Array(buffer, offset2 + 12, 8).slice();
      entries.push({ tag, type, count, valueOffset, valueBytes });
      offset2 += BIGTIFF_IFD_ENTRY_SIZE;
    }
    return entries;
  }
  const numEntries = readUint16(view, ifdOffset, littleEndian);
  let offset = ifdOffset + 2;
  for (let i = 0; i < numEntries; i++) {
    const tag = readUint16(view, offset, littleEndian);
    const type = readUint16(view, offset + 2, littleEndian);
    const count = readUint32(view, offset + 4, littleEndian);
    const valueOffset = readUint32(view, offset + 8, littleEndian);
    const valueBytes = new Uint8Array(buffer, offset + 8, 4).slice();
    entries.push({ tag, type, count, valueOffset, valueBytes });
    offset += IFD_ENTRY_SIZE;
  }
  return entries;
}
function findIfdEntry(entries, tag) {
  return entries.find((e) => e.tag === tag);
}

// src/core/cog-decompress.ts
function decodePackBits(data) {
  const output = [];
  let i = 0;
  while (i < data.length) {
    const header = data[i] ?? 0;
    i++;
    if (header >= 0 && header <= 127) {
      const runLength = header + 1;
      for (let j = 0; j < runLength && i < data.length; j++) {
        const value = data[i] ?? 0;
        output.push(value);
        i++;
      }
    } else if (header >= 129 && header <= 255) {
      const runLength = 257 - header;
      const value = data[i] ?? 0;
      i++;
      for (let j = 0; j < runLength; j++) {
        output.push(value);
      }
    } else if (header === 128) {
    }
  }
  return Uint8Array.from(output);
}
async function decodeStream(data, format, label) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(
      `${label} requires the DecompressionStream API. Ensure a browser that supports it, or use uncompressed (1) or PackBits (32773) COGs.`
    );
  }
  let decompressStream;
  try {
    decompressStream = new DecompressionStream(format);
  } catch {
    throw new Error(
      `${label} is not supported by this runtime's DecompressionStream (format '${format}' unavailable). Re-encode the file with GDAL, e.g. gdal_translate -co COMPRESS=DEFLATE input.tif output.tif.`
    );
  }
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const compressed = new Blob([copy.buffer], { type: "application/octet-stream" });
  const stream = compressed.stream().pipeThrough(decompressStream);
  const reader = stream.getReader();
  const chunks = [];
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
function decodeLzw(data) {
  const CLEAR_CODE = 256;
  const EOI_CODE = 257;
  const FIRST_FREE_CODE = 258;
  const MAX_TABLE_SIZE = 4096;
  const MAX_WIDTH = 12;
  let table = [];
  let nextCode = FIRST_FREE_CODE;
  let width = 9;
  let prev = null;
  const resetTable = () => {
    table = [];
    for (let i = 0; i < 256; i++) {
      table.push(new Uint8Array([i]));
    }
    table.push(new Uint8Array(0), new Uint8Array(0));
    nextCode = FIRST_FREE_CODE;
    width = 9;
    prev = null;
  };
  resetTable();
  let bitBuffer = 0;
  let bitCount = 0;
  let bytePos = 0;
  const readCode = (codeWidth) => {
    while (bitCount < codeWidth) {
      if (bytePos >= data.length) return -1;
      bitBuffer = bitBuffer << 8 | (data[bytePos] ?? 0);
      bytePos++;
      bitCount += 8;
    }
    const code = bitBuffer >>> bitCount - codeWidth & (1 << codeWidth) - 1;
    bitCount -= codeWidth;
    bitBuffer &= (1 << bitCount) - 1;
    return code;
  };
  const chunks = [];
  let totalLength = 0;
  while (true) {
    const code = readCode(width);
    if (code === -1) break;
    if (code === CLEAR_CODE) {
      resetTable();
      continue;
    }
    if (code === EOI_CODE) break;
    let entry;
    const existing = code < nextCode ? table[code] : void 0;
    if (existing && existing.length > 0) {
      entry = existing;
    } else if (code === nextCode && prev !== null) {
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev);
      entry[prev.length] = prev[0] ?? 0;
    } else {
      throw new Error(
        `Invalid TIFF LZW code ${code} (next free entry ${nextCode}, width ${width} bits).`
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
var COMPRESSION_NAMES = {
  1: "None",
  2: "CCITT RLE",
  3: "CCITT Group 3 fax",
  4: "CCITT Group 4 fax",
  5: "LZW",
  6: "OJPEG",
  7: "JPEG",
  8: "Deflate",
  9: "JBIG (T.82)",
  32766: "NeXT",
  32771: "CCITT RLE word-aligned",
  32773: "PackBits",
  32809: "ThunderScan",
  32908: "Pixar Film",
  32909: "Pixar Log",
  32946: "Deflate (legacy)",
  34661: "JBIG",
  34887: "LERC",
  34925: "LZMA",
  5e4: "ZSTD",
  50001: "WebP",
  50002: "JPEG XL"
};
async function decompressTile(raw, compression) {
  switch (compression) {
    case 1 /* None */:
      return raw;
    case 5 /* Lzw */:
      return decodeLzw(raw);
    case 32773 /* PackBits */:
      return decodePackBits(raw);
    case 8 /* Deflate */:
    case 32946 /* DeflateLegacy */:
      return decodeStream(raw, "deflate", `Deflate compression (TIFF ${compression})`);
    case 5e4 /* Zstd */:
      return decodeStream(raw, "zstd", "ZSTD compression (TIFF 50000)");
    case 7 /* Jpeg */:
    case 6 /* OJopeg */:
      throw new Error(
        "JPEG-compressed TIFF tiles must be decoded via cog-image-codecs (createImageBitmap); decompressTile received compression 7 directly."
      );
    case 50001 /* Webp */:
      throw new Error(
        "WebP-compressed TIFF tiles must be decoded via cog-image-codecs (createImageBitmap); decompressTile received compression 50001 directly."
      );
    case 2 /* CcittRle */:
    case 3 /* CcittFax3 */:
    case 4 /* CcittFax4 */:
    case 32771 /* CcittRleWordAligned */:
      throw new Error(
        "CCITT fax decoding is not implemented yet; decompressTile received fax directly. Re-encode with GDAL, e.g. gdal_translate -co COMPRESS=DEFLATE in.tif out.tif."
      );
    default: {
      const name = COMPRESSION_NAMES[compression] ?? "unknown codec";
      throw new Error(
        `Unsupported TIFF compression: ${compression} (${name}). Supported: None (1), LZW (5), JPEG (7), Deflate (8/32946), PackBits (32773), ZSTD (50000, where natively available), WebP (50001). CCITT fax is recognised but not decoded yet. Re-encode with GDAL, e.g. gdal_translate -co COMPRESS=DEFLATE in.tif out.tif.`
      );
    }
  }
}

// src/core/cog-image-codecs.ts
function supportsImageCodecs() {
  return typeof createImageBitmap === "function";
}
function spliceJpegTables(tileBytes, jpegTables) {
  if (!jpegTables || jpegTables.length === 0) return tileBytes;
  const hasSoi = tileBytes[0] === 255 && tileBytes[1] === 216;
  let tableBytes = jpegTables;
  if (tableBytes[0] === 255 && tableBytes[1] === 216) {
    tableBytes = tableBytes.subarray(2);
  }
  if (tableBytes.length >= 2 && tableBytes[tableBytes.length - 2] === 255 && tableBytes[tableBytes.length - 1] === 217) {
    tableBytes = tableBytes.subarray(0, tableBytes.length - 2);
  }
  let body = tileBytes;
  if (hasSoi) body = body.subarray(2);
  if (body.length >= 2 && body[body.length - 2] === 255 && body[body.length - 1] === 217) {
    body = body.subarray(0, body.length - 2);
  }
  const out = new Uint8Array(2 + tableBytes.length + body.length + 2);
  out[0] = 255;
  out[1] = 216;
  out.set(tableBytes, 2);
  out.set(body, 2 + tableBytes.length);
  out[out.length - 2] = 255;
  out[out.length - 1] = 217;
  return out;
}
async function decodeImageTileBytes(raw, compression, jpegTables) {
  if (!supportsImageCodecs()) {
    throw new Error(
      `TIFF compression ${compression} (${compression === 50001 /* Webp */ ? "WebP" : "JPEG"}) requires the browser createImageBitmap API, which is unavailable in this runtime. Run in a browser/worker, or re-encode with GDAL (-co COMPRESS=DEFLATE).`
    );
  }
  const bytes = compression === 7 /* Jpeg */ || compression === 6 /* OJopeg */ ? spliceJpegTables(raw, jpegTables) : raw;
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const mime = compression === 50001 /* Webp */ ? "image/webp" : "image/jpeg";
  const blob = new Blob([copy.buffer], { type: mime });
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch (err) {
    throw new Error(
      `Failed to decode ${compression === 50001 /* Webp */ ? "WebP" : "JPEG"} TIFF tile (${bytes.length} bytes) with createImageBitmap: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  try {
    const canvasLike = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvasLike.getContext("2d");
    if (!ctx) throw new Error("OffscreenCanvas 2d context unavailable");
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    return { width: bitmap.width, height: bitmap.height, rgba: imageData.data };
  } finally {
    bitmap.close?.();
  }
}

// src/core/cog-predictor.ts
function undoPredictor2(data, width, height, samplesPerPixel, bytesPerSample) {
  const rowSamples = width * samplesPerPixel;
  if (data.length < rowSamples * height * bytesPerSample) {
    throw new Error(
      `Predictor 2: tile data too short (${data.length} bytes, expected >= ${rowSamples * height * bytesPerSample}).`
    );
  }
  const result = new Uint8Array(data.length);
  result.set(data);
  if (bytesPerSample === 8) {
    const view64 = new BigUint64Array(result.buffer, result.byteOffset, rowSamples * height);
    for (let row = 0; row < height; row++) {
      const rowStart = row * rowSamples;
      for (let i = samplesPerPixel; i < rowSamples; i++) {
        const index = rowStart + i;
        view64[index] = (view64[index] ?? 0n) + (view64[index - samplesPerPixel] ?? 0n);
      }
    }
    return result;
  }
  const view = bytesPerSample === 1 ? new Uint8Array(result.buffer, result.byteOffset, result.length) : bytesPerSample === 2 ? new Uint16Array(result.buffer, result.byteOffset, rowSamples * height) : new Uint32Array(result.buffer, result.byteOffset, rowSamples * height);
  const viewByIndex = view;
  for (let row = 0; row < height; row++) {
    const rowStart = row * rowSamples;
    for (let i = samplesPerPixel; i < rowSamples; i++) {
      const index = rowStart + i;
      viewByIndex[index] = (viewByIndex[index] ?? 0) + (viewByIndex[index - samplesPerPixel] ?? 0);
    }
  }
  return result;
}
function undoPredictor3Bytes(data, width, height, samplesPerPixel, bytesPerSample) {
  const rowSamples = width * samplesPerPixel;
  const rowBytes = rowSamples * bytesPerSample;
  const expected = rowBytes * height;
  if (data.length < expected) {
    throw new Error(
      `Floating-point predictor: tile data too short (${data.length} bytes, expected >= ${expected}).`
    );
  }
  const out = new Uint8Array(expected);
  const stride = samplesPerPixel;
  for (let row = 0; row < height; row++) {
    const rowStart = row * rowBytes;
    const accumulated = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const prev = i >= stride ? accumulated[i - stride] ?? 0 : 0;
      accumulated[i] = (data[rowStart + i] ?? 0) + prev & 255;
    }
    for (let s = 0; s < rowSamples; s++) {
      const dest = rowStart + s * bytesPerSample;
      for (let p = 0; p < bytesPerSample; p++) {
        out[dest + (bytesPerSample - 1 - p)] = accumulated[p * rowSamples + s] ?? 0;
      }
    }
  }
  return out;
}
function undoPredictor3(data, width, height, samplesPerPixel) {
  if (samplesPerPixel !== 1) {
    throw new Error(
      `undoPredictor3 (single-band helper) requires samplesPerPixel=1, got ${samplesPerPixel}. Use undoPredictor3Bytes for multi-sample tiles.`
    );
  }
  const bytes = undoPredictor3Bytes(data, width, height, 1, 4);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

// src/core/cog-resample.ts
function bilinearSample(values, width, height, px, py) {
  const x = Math.max(0, Math.min(width - 1, px));
  const y = Math.max(0, Math.min(height - 1, py));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const v00 = values[y0 * width + x0] ?? 0;
  const v10 = values[y0 * width + x1] ?? 0;
  const v01 = values[y1 * width + x0] ?? 0;
  const v11 = values[y1 * width + x1] ?? 0;
  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}
function sampleToByte(value, bitsPerSample, stretchMax) {
  if (bitsPerSample === 8) {
    return Math.max(0, Math.min(255, Math.round(value)));
  }
  if (!(stretchMax > 0)) return 0;
  const scaled = value / stretchMax * 255;
  return Math.max(0, Math.min(255, Math.round(scaled)));
}

// src/core/cog-rgba.ts
function tileValueToByte(value, bits, format, stretchMax) {
  if (format === 3 /* Float */) {
    return Math.max(0, Math.min(255, Math.round(value * 255)));
  }
  if (format === 2 /* Signed */) {
    if (bits >= 64) return Math.max(0, Math.min(255, Math.round((value + 2 ** 63) / 2 ** 64 * 255)));
    const max = 2 ** (bits - 1);
    return Math.max(0, Math.min(255, Math.round((value + max) / (2 * max - 1) * 255)));
  }
  if (bits < 8) {
    return Math.round(value / (2 ** bits - 1) * 255);
  }
  return sampleToByte(value, bits, stretchMax);
}
function labToRgb(lRaw, aRaw, bRaw, bits, format) {
  let L, a, b;
  if (format === 3 /* Float */) {
    [L, a, b] = [lRaw, aRaw, bRaw];
  } else if (bits === 8) {
    L = lRaw * 100 / 255;
    a = aRaw - 128;
    b = bRaw - 128;
  } else {
    L = lRaw * 100 / 65535;
    a = aRaw / 257 - 128;
    b = bRaw / 257 - 128;
  }
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t) => t ** 3 > 8856e-6 ? t ** 3 : (t - 16 / 116) / 7.787;
  const X = inv(fx) * 0.95047;
  const Y = L > 7.9996 ? fy ** 3 : L / 903.3;
  const Z = inv(fz) * 1.08883;
  const lin = (c) => {
    const s = c <= 31308e-7 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(s * 255)));
  };
  return [
    lin(3.2406 * X - 1.5372 * Y - 0.4986 * Z),
    lin(-0.9689 * X + 1.8758 * Y + 0.0415 * Z),
    lin(0.0557 * X - 0.204 * Y + 1.057 * Z)
  ];
}
function convertTileToRgba(samples, photometric, colorMap, uint16StretchMax = 65535, extraSamples) {
  const { width: tileWidth, height: tileLength, samplesPerPixel: spp, bitsPerSample: bits, data } = samples;
  const format = samples.sampleFormat ?? 1 /* Unsigned */;
  const extras = extraSamples ?? samples.extraSamples;
  const rgba = new Uint8ClampedArray(tileWidth * tileLength * 4);
  const byte = (v) => tileValueToByte(v, bits, format, uint16StretchMax);
  const hasAlphaSample = (count) => extras !== void 0 ? extras.some((e) => e === 1 || e === 2) : count >= 4;
  for (let y = 0; y < tileLength; y++) {
    for (let x = 0; x < tileWidth; x++) {
      const pixelIndex = (y * tileWidth + x) * 4;
      const off = (y * tileWidth + x) * spp;
      const at = (c) => data[off + c] ?? 0;
      let r = 0, g = 0, b = 0, a = 255;
      if (photometric === 3 /* Palette */ && colorMap && spp === 1) {
        const idx = Math.round(at(0));
        const entries = Math.max(1, Math.floor(colorMap.length / 3));
        const i = Math.min(Math.max(idx, 0), entries - 1);
        r = (colorMap[i] ?? 0) >> 8;
        g = (colorMap[entries + i] ?? 0) >> 8;
        b = (colorMap[2 * entries + i] ?? 0) >> 8;
      } else if (photometric === 5 /* Separated */ && spp >= 4) {
        const c = byte(at(0)), m = byte(at(1)), yy = byte(at(2)), k = byte(at(3));
        r = Math.round((255 - c) * (255 - k) / 255);
        g = Math.round((255 - m) * (255 - k) / 255);
        b = Math.round((255 - yy) * (255 - k) / 255);
      } else if (photometric === 6 /* YCbCr */ && spp >= 3) {
        const Y = byte(at(0));
        const cb = byte(at(1)) - 128;
        const cr = byte(at(2)) - 128;
        r = Math.max(0, Math.min(255, Math.round(Y + 1.402 * cr)));
        g = Math.max(0, Math.min(255, Math.round(Y - 0.344136 * cb - 0.714136 * cr)));
        b = Math.max(0, Math.min(255, Math.round(Y + 1.772 * cb)));
      } else if (photometric === 8 /* Cielab */ && spp >= 3) {
        [r, g, b] = labToRgb(at(0), at(1), at(2), bits, format);
      } else if (spp >= 3) {
        r = byte(at(0));
        g = byte(at(1));
        b = byte(at(2));
        if (spp >= 4 && hasAlphaSample(spp)) a = byte(at(3));
      } else if (spp === 2) {
        let v = byte(at(0));
        if (photometric === 0 /* WhiteIsZero */) v = 255 - v;
        r = g = b = v;
        a = byte(at(1));
      } else {
        let v = byte(at(0));
        if (photometric === 0 /* WhiteIsZero */) v = 255 - v;
        r = g = b = v;
      }
      rgba[pixelIndex] = r;
      rgba[pixelIndex + 1] = g;
      rgba[pixelIndex + 2] = b;
      rgba[pixelIndex + 3] = a;
    }
  }
  return rgba;
}

// src/core/cog-samples.ts
function levelShape(metadata, overview) {
  const bitsList = overview?.bitsPerSample ?? metadata.bitsPerSample;
  const bits = bitsList[0] ?? 8;
  if (bitsList.some((b) => b !== bits)) {
    throw new Error(
      `Mixed bits-per-sample across channels (${bitsList.join(",")}) is not supported; all samples must share one depth (regenerate with uniform NBITS).`
    );
  }
  const layout = overview?.layout ?? metadata.layout ?? (metadata.tileOffsets.length ? "tiled" : "stripped");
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
    sampleFormat: (overview?.sampleFormat ?? metadata.sampleFormat)[0] ?? 1 /* Unsigned */,
    extraSamples: overview?.extraSamples ?? metadata.extraSamples,
    jpegTables: overview?.jpegTables ?? metadata.jpegTables,
    fillOrder: overview?.fillOrder ?? metadata.fillOrder ?? 1
  };
}
function cogTileIndex(width, tileWidth, tileLength, tileX, tileY) {
  const tilesPerRow = Math.ceil(width / tileWidth);
  const row = Math.floor(tileY / tileLength);
  const col = Math.floor(tileX / tileWidth);
  return row * tilesPerRow + col;
}
async function fetchRawCogTile(url, rangeFetcher, offsets, byteCounts, blockIndex) {
  const offset = offsets[blockIndex] ?? 0;
  const byteCount = byteCounts[blockIndex] ?? 0;
  if (byteCount <= 0) {
    throw new Error(`COG block ${blockIndex} in ${url} has no data (byte count ${byteCount}).`);
  }
  const result = await rangeFetcher.fetchRange(
    url,
    BigInt(offset),
    BigInt(offset + byteCount - 1)
  );
  if (!result || !result.data) {
    throw new Error(`Failed to read COG block ${blockIndex} from ${url}`);
  }
  return new Uint8Array(result.data);
}
async function fetchDecompressedCogTile(url, rangeFetcher, metadata, offsets, byteCounts, tileIndex) {
  const raw = await fetchRawCogTile(url, rangeFetcher, offsets, byteCounts, tileIndex);
  return decompressTile(raw, metadata.compression);
}
function halfToFloat32(bits) {
  const sign = bits >> 15 & 1 ? -1 : 1;
  const exp = bits >> 10 & 31;
  const frac = bits & 1023;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14;
  if (exp === 31) return frac === 0 ? sign * Infinity : Number.NaN;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}
function swapToLittleEndian(bytes, bps, expected) {
  const out = new Uint8Array(expected);
  for (let i = 0; i < expected; i += bps) {
    for (let b = 0; b < bps; b++) {
      out[i + b] = bytes[i + (bps - 1 - b)] ?? 0;
    }
  }
  return out;
}
function bytesToTypedSamples(bytes, bitsPerSample, sampleFormat, expectedSamples, littleEndian, rowSamples, fillOrder = 1) {
  if (bitsPerSample < 8) {
    const rowBytes = Math.ceil(rowSamples * bitsPerSample / 8);
    const rows = rowSamples > 0 ? expectedSamples / rowSamples : 0;
    if (bytes.length < rowBytes * rows) {
      throw new Error(
        `COG block data too short (${bytes.length} bytes, expected >= ${rowBytes * rows} for packed ${bitsPerSample}-bit samples).`
      );
    }
    const data2 = new Uint8Array(expectedSamples);
    const mask = (1 << bitsPerSample) - 1;
    let out = 0;
    for (let r = 0; r < rows; r++) {
      let bitPos = r * rowBytes * 8;
      for (let s = 0; s < rowSamples; s++) {
        const byteIdx = Math.floor(bitPos / 8);
        const withinByte = bitPos % 8;
        const shift = fillOrder === 2 ? withinByte : 8 - bitsPerSample - withinByte;
        data2[out++] = (bytes[byteIdx] ?? 0) >> shift & mask;
        bitPos += bitsPerSample;
      }
    }
    return { data: data2, bitsPerSample, sampleFormat: 1 /* Unsigned */ };
  }
  if (bitsPerSample % 8 !== 0) {
    throw new Error(`Unsupported bits per sample: ${bitsPerSample} (expected 1,2,4 or a multiple of 8).`);
  }
  const bps = bitsPerSample / 8;
  const expectedBytes = expectedSamples * bps;
  if (bytes.length < expectedBytes) {
    throw new Error(
      `COG block data too short (${bytes.length} bytes, expected >= ${expectedBytes} for ${bitsPerSample}-bit samples).`
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (i) => i * bps;
  if (bitsPerSample === 8) {
    if (sampleFormat === 2 /* Signed */) {
      const data3 = new Int8Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data3[i] = view.getInt8(at(i));
      return { data: data3, bitsPerSample, sampleFormat };
    }
    const data2 = new Uint8Array(expectedSamples);
    data2.set(bytes.subarray(0, expectedBytes));
    return { data: data2, bitsPerSample, sampleFormat: 1 /* Unsigned */ };
  }
  if (bitsPerSample === 16) {
    if (sampleFormat === 3 /* Float */) {
      const data3 = new Float32Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) {
        data3[i] = halfToFloat32(view.getUint16(at(i), littleEndian));
      }
      return { data: data3, bitsPerSample: 32, sampleFormat: 3 /* Float */ };
    }
    if (sampleFormat === 2 /* Signed */) {
      const data3 = new Int16Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data3[i] = view.getInt16(at(i), littleEndian);
      return { data: data3, bitsPerSample, sampleFormat };
    }
    const data2 = new Uint16Array(expectedSamples);
    for (let i = 0; i < expectedSamples; i++) data2[i] = view.getUint16(at(i), littleEndian);
    return { data: data2, bitsPerSample, sampleFormat: 1 /* Unsigned */ };
  }
  if (bitsPerSample === 32) {
    if (sampleFormat === 3 /* Float */) {
      const data3 = new Float32Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data3[i] = view.getFloat32(at(i), littleEndian);
      return { data: data3, bitsPerSample, sampleFormat };
    }
    if (sampleFormat === 2 /* Signed */) {
      const data3 = new Int32Array(expectedSamples);
      for (let i = 0; i < expectedSamples; i++) data3[i] = view.getInt32(at(i), littleEndian);
      return { data: data3, bitsPerSample, sampleFormat };
    }
    const data2 = new Uint32Array(expectedSamples);
    for (let i = 0; i < expectedSamples; i++) data2[i] = view.getUint32(at(i), littleEndian);
    return { data: data2, bitsPerSample, sampleFormat: 1 /* Unsigned */ };
  }
  const data = new Float64Array(expectedSamples);
  for (let i = 0; i < expectedSamples; i++) {
    if (sampleFormat === 3 /* Float */) {
      data[i] = view.getFloat64(at(i), littleEndian);
    } else if (sampleFormat === 2 /* Signed */) {
      data[i] = Number(view.getBigInt64(at(i), littleEndian));
    } else {
      data[i] = Number(view.getBigUint64(at(i), littleEndian));
    }
  }
  return { data, bitsPerSample: 64, sampleFormat };
}
function extractChannels(rgba, spp) {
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
async function fetchTypedTileSamples(url, rangeFetcher, metadata, cogTileX, cogTileY, overview) {
  const shape = levelShape(metadata, overview);
  const { width, height, tileW, tileL, spp, bits } = shape;
  if (tileW <= 0 || tileL <= 0) {
    throw new Error(`Invalid COG block size ${tileW}x${tileL} in ${url}.`);
  }
  const tilesAcross = Math.ceil(width / tileW);
  const tilesDown = Math.ceil(height / tileL);
  const blockIndex = cogTileIndex(width, tileW, tileL, cogTileX, cogTileY);
  const blocksPerPlane = tilesAcross * tilesDown;
  const separate = shape.planar === 2 /* Separate */;
  const planeCount = separate ? spp : 1;
  if (blockIndex < 0 || blockIndex >= blocksPerPlane || shape.offsets.length < blocksPerPlane * planeCount) {
    throw new Error(
      `Tile index ${blockIndex} out of range (${shape.offsets.length} blocks for ${blocksPerPlane} blocks/plane x ${planeCount} plane(s)).`
    );
  }
  const blockRow = Math.floor(blockIndex / tilesAcross);
  const blockCol = blockIndex % tilesAcross;
  const blockW = shape.layout === "stripped" ? width : tileW;
  const blockH = shape.layout === "stripped" ? Math.min(shape.rowsPerStrip ?? tileL, height - blockRow * tileL) : tileL;
  const trimW = shape.layout === "stripped" ? blockW : Math.min(tileW, width - blockCol * tileW);
  const trimH = shape.layout === "stripped" ? blockH : Math.min(tileL, height - blockRow * tileL);
  const bps = bits / 8;
  const sppPredictor = separate ? 1 : spp;
  const finish = (typed) => {
    let data2 = typed.data;
    if ((trimW !== blockW || trimH !== blockH) && data2.length === blockW * blockH * spp) {
      const Ctor2 = data2.constructor;
      const cropped = new Ctor2(trimW * trimH * spp);
      for (let row = 0; row < trimH; row++) {
        cropped.set(
          data2.subarray(row * blockW * spp, row * blockW * spp + trimW * spp),
          row * trimW * spp
        );
      }
      data2 = cropped;
    }
    return {
      width: trimW,
      height: trimH,
      samplesPerPixel: spp,
      bitsPerSample: typed.bitsPerSample,
      data: data2,
      sampleFormat: typed.sampleFormat,
      ...shape.extraSamples ? { extraSamples: shape.extraSamples } : {}
    };
  };
  if (shape.compression === 7 /* Jpeg */ || shape.compression === 6 /* OJopeg */ || shape.compression === 50001 /* Webp */) {
    if (shape.predictor !== 1) {
      throw new Error(
        `Predictor ${shape.predictor} with a JPEG/WebP-compressed TIFF is not valid (image-codec tiles store finished pixels; predictor must be 1).`
      );
    }
    if (!separate) {
      const raw = await fetchRawCogTile(url, rangeFetcher, shape.offsets, shape.byteCounts, blockIndex);
      const decoded = await decodeImageTileBytes(raw, shape.compression, shape.jpegTables);
      const bytes = extractChannels(decoded.rgba, spp);
      return finish({
        data: bytes,
        bitsPerSample: 8,
        sampleFormat: 1 /* Unsigned */
      });
    }
    const planeBytes = [];
    for (let p = 0; p < planeCount; p++) {
      const raw = await fetchRawCogTile(url, rangeFetcher, shape.offsets, shape.byteCounts, p * blocksPerPlane + blockIndex);
      const decoded = await decodeImageTileBytes(raw, shape.compression, shape.jpegTables);
      planeBytes.push(extractChannels(decoded.rgba, 1));
    }
    const data2 = new Uint8Array(blockW * blockH * spp);
    for (let i = 0; i < blockW * blockH; i++) {
      for (let p = 0; p < planeCount; p++) data2[i * spp + p] = planeBytes[p]?.[i] ?? 0;
    }
    return finish({ data: data2, bitsPerSample: 8, sampleFormat: 1 /* Unsigned */ });
  }
  if (shape.compression === 2 /* CcittRle */ || shape.compression === 3 /* CcittFax3 */ || shape.compression === 4 /* CcittFax4 */ || shape.compression === 32771 /* CcittRleWordAligned */) {
    throw new Error(
      `CCITT fax compression (${shape.compression}) is recognised but not yet decoded by this library. Re-encode with GDAL, e.g. gdal_translate -co COMPRESS=DEFLATE in.tif out.tif.`
    );
  }
  const planes = [];
  for (let p = 0; p < planeCount; p++) {
    const raw = await fetchRawCogTile(
      url,
      rangeFetcher,
      shape.offsets,
      shape.byteCounts,
      p * blocksPerPlane + blockIndex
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
      const leInput = shape.littleEndian || bps === 1 ? decompressed : swapToLittleEndian(decompressed, bps, Math.min(decompressed.length, expectedInBlock * bps));
      const undone = undoPredictor2(leInput, blockW, blockH, sppPredictor, bps);
      planes.push(bytesToTypedSamples(undone, bits, shape.sampleFormat, expectedInBlock, true, blockW * sppPredictor, shape.fillOrder));
    } else if (shape.predictor === 1) {
      planes.push(bytesToTypedSamples(decompressed, bits, shape.sampleFormat, expectedInBlock, shape.littleEndian, blockW * sppPredictor, shape.fillOrder));
    } else {
      throw new Error(`Unsupported TIFF predictor: ${shape.predictor} (supported: 1, 2, 3).`);
    }
  }
  if (!separate) return finish(planes[0]);
  const first = planes[0];
  const Ctor = first.data.constructor;
  const data = new Ctor(blockW * blockH * spp);
  const dataByIndex = data;
  for (let i = 0; i < blockW * blockH; i++) {
    for (let p = 0; p < planeCount; p++) {
      const sampleData = planes[p]?.data;
      dataByIndex[i * spp + p] = sampleData?.[i] ?? 0;
    }
  }
  return finish({ data, bitsPerSample: first.bitsPerSample, sampleFormat: first.sampleFormat });
}
async function decodeCogTileSamples(url, rangeFetcher, metadata, cogTileX, cogTileY, overview) {
  return fetchTypedTileSamples(url, rangeFetcher, metadata, cogTileX, cogTileY, overview);
}

// src/core/cog-projection.ts
var DEG2RAD = Math.PI / 180;
var RAD2DEG = 180 / Math.PI;
var WGS84_A = 6378137;
var WGS84_INV_F = 298.257223563;
var EPSG_WEB_MERCATOR = 3857;
var GEOGRAPHIC_WGS84 = {
  kind: "geographic",
  epsg: 4326,
  semiMajorAxis: WGS84_A,
  inverseFlattening: WGS84_INV_F,
  centralMeridianDeg: 0,
  latitudeOfOriginDeg: 0,
  scaleFactor: 1,
  falseEasting: 0,
  falseNorthing: 0
};
function utmCrsFromEpsg(epsg) {
  let zone;
  let south;
  if (epsg >= 32601 && epsg <= 32660) {
    zone = epsg - 32600;
    south = false;
  } else if (epsg >= 32701 && epsg <= 32760) {
    zone = epsg - 32700;
    south = true;
  } else {
    return void 0;
  }
  return {
    kind: "transverse-mercator",
    epsg,
    semiMajorAxis: WGS84_A,
    inverseFlattening: WGS84_INV_F,
    centralMeridianDeg: zone * 6 - 183,
    latitudeOfOriginDeg: 0,
    scaleFactor: 0.9996,
    falseEasting: 5e5,
    falseNorthing: south ? 1e7 : 0
  };
}
function crsFromGeoKeys(directory, doubles) {
  if (directory.length < 4) return void 0;
  const numberOfKeys = directory[3] ?? 0;
  const values = /* @__PURE__ */ new Map();
  for (let i = 0; i < numberOfKeys; i++) {
    const base = 4 + i * 4;
    if (base + 3 >= directory.length) break;
    const keyId = directory[base] ?? 0;
    const location = directory[base + 1] ?? 0;
    const valueOffset = directory[base + 3] ?? 0;
    if (location === 0) {
      values.set(keyId, valueOffset);
    } else if (location === 34736) {
      const v = doubles[valueOffset];
      if (v !== void 0) values.set(keyId, v);
    }
  }
  if (values.size === 0) return void 0;
  const semiMajorAxis = values.get(2056) ?? WGS84_A;
  const inverseFlattening = values.get(2058) ?? WGS84_INV_F;
  const modelType = values.get(1024);
  const geographicEpsg = values.get(2048);
  const projectedEpsg = values.get(3072);
  if (modelType === 2 || modelType === void 0 && geographicEpsg !== void 0) {
    return {
      ...GEOGRAPHIC_WGS84,
      ...geographicEpsg !== void 0 ? { epsg: geographicEpsg } : {},
      semiMajorAxis,
      inverseFlattening
    };
  }
  if (projectedEpsg !== void 0) {
    const utm = utmCrsFromEpsg(projectedEpsg);
    if (utm) return { ...utm, semiMajorAxis, inverseFlattening };
    if (projectedEpsg === EPSG_WEB_MERCATOR) {
      return {
        kind: "web-mercator",
        epsg: projectedEpsg,
        semiMajorAxis,
        inverseFlattening: 0,
        centralMeridianDeg: 0,
        latitudeOfOriginDeg: 0,
        scaleFactor: 1,
        falseEasting: 0,
        falseNorthing: 0
      };
    }
  }
  if (values.get(3074) === 1 || projectedEpsg === 32767) {
    return {
      kind: "transverse-mercator",
      ...projectedEpsg !== void 0 && projectedEpsg !== 32767 ? { epsg: projectedEpsg } : {},
      semiMajorAxis,
      inverseFlattening,
      centralMeridianDeg: values.get(3079) ?? 0,
      latitudeOfOriginDeg: values.get(3080) ?? 0,
      scaleFactor: values.get(3091) ?? 1,
      falseEasting: values.get(3081) ?? 0,
      falseNorthing: values.get(3082) ?? 0
    };
  }
  return {
    kind: "unsupported",
    ...projectedEpsg !== void 0 ? { epsg: projectedEpsg } : {},
    semiMajorAxis,
    inverseFlattening,
    centralMeridianDeg: 0,
    latitudeOfOriginDeg: 0,
    scaleFactor: 1,
    falseEasting: 0,
    falseNorthing: 0
  };
}
function meridianArc(a, e2, phiRad) {
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  return a * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phiRad - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phiRad) + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phiRad) - 35 * e6 / 3072 * Math.sin(6 * phiRad));
}
function transverseMercatorForward(crs, lonDeg, latDeg) {
  const a = crs.semiMajorAxis;
  const f = 1 / crs.inverseFlattening;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const phi = latDeg * DEG2RAD;
  const dLambda = (lonDeg - crs.centralMeridianDeg) * DEG2RAD;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const tanPhi = Math.tan(phi);
  const n = a / Math.sqrt(1 - e2 * sinPhi * sinPhi);
  const t = tanPhi * tanPhi;
  const c = ep2 * cosPhi * cosPhi;
  const bigA = dLambda * cosPhi;
  const m = meridianArc(a, e2, phi);
  const m0 = meridianArc(a, e2, crs.latitudeOfOriginDeg * DEG2RAD);
  const a2 = bigA * bigA;
  const x = crs.falseEasting + crs.scaleFactor * n * (bigA + (1 - t + c) * bigA * a2 / 6 + (5 - 18 * t + t * t + 72 * c - 58 * ep2) * bigA * a2 * a2 / 120);
  const y = crs.falseNorthing + crs.scaleFactor * (m - m0 + n * tanPhi * (a2 / 2 + (5 - t + 9 * c + 4 * c * c) * a2 * a2 / 24 + (61 - 58 * t + t * t + 600 * c - 330 * ep2) * a2 * a2 * a2 / 720));
  return { x, y };
}
function transverseMercatorInverse(crs, x, y) {
  const a = crs.semiMajorAxis;
  const f = 1 / crs.inverseFlattening;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const m0 = meridianArc(a, e2, crs.latitudeOfOriginDeg * DEG2RAD);
  const m = m0 + (y - crs.falseNorthing) / crs.scaleFactor;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  const mu = m / (a * (1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const phi1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) + 151 * e1 ** 3 / 96 * Math.sin(6 * mu) + 1097 * e1 ** 4 / 512 * Math.sin(8 * mu);
  const sin1 = Math.sin(phi1);
  const cos1 = Math.cos(phi1);
  const tan1 = Math.tan(phi1);
  const c1 = ep2 * cos1 * cos1;
  const t1 = tan1 * tan1;
  const n1 = a / Math.sqrt(1 - e2 * sin1 * sin1);
  const r1 = a * (1 - e2) / (1 - e2 * sin1 * sin1) ** 1.5;
  const d = (x - crs.falseEasting) / (n1 * crs.scaleFactor);
  const d2 = d * d;
  const phi = phi1 - n1 * tan1 / r1 * (d2 / 2 - (5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * ep2) * d2 * d2 / 24 + (61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * ep2 - 3 * c1 * c1) * d2 * d2 * d2 / 720);
  const lambda = crs.centralMeridianDeg * DEG2RAD + (d - (1 + 2 * t1 + c1) * d * d2 / 6 + (5 - 2 * c1 + 28 * t1 - 8 * c1 * c1 + 8 * ep2 + 24 * t1 * t1) * d * d2 * d2 / 120) / cos1;
  return { lon: lambda * RAD2DEG, lat: phi * RAD2DEG };
}
function projectLonLat(crs, lonDeg, latDeg) {
  switch (crs.kind) {
    case "geographic":
      return { x: lonDeg, y: latDeg };
    case "transverse-mercator":
      return transverseMercatorForward(crs, lonDeg, latDeg);
    case "web-mercator": {
      const phi = Math.max(-85.05112878, Math.min(85.05112878, latDeg)) * DEG2RAD;
      return {
        x: crs.semiMajorAxis * lonDeg * DEG2RAD,
        y: crs.semiMajorAxis * Math.log(Math.tan(Math.PI / 4 + phi / 2))
      };
    }
    default:
      throw new Error(
        `Unsupported COG coordinate reference system` + (crs.epsg !== void 0 ? ` (EPSG:${crs.epsg})` : "") + ": only EPSG:4326, UTM (EPSG:326xx/327xx), EPSG:3857 and explicit transverse Mercator GeoKeys are supported."
      );
  }
}
function unprojectToLonLat(crs, x, y) {
  switch (crs.kind) {
    case "geographic":
      return { lon: x, lat: y };
    case "transverse-mercator":
      return transverseMercatorInverse(crs, x, y);
    case "web-mercator":
      return {
        lon: x / crs.semiMajorAxis * RAD2DEG,
        lat: (2 * Math.atan(Math.exp(y / crs.semiMajorAxis)) - Math.PI / 2) * RAD2DEG
      };
    default:
      throw new Error(
        `Unsupported COG coordinate reference system` + (crs.epsg !== void 0 ? ` (EPSG:${crs.epsg})` : "") + ": only EPSG:4326, UTM (EPSG:326xx/327xx), EPSG:3857 and explicit transverse Mercator GeoKeys are supported."
      );
  }
}

// src/core/cog-geo.ts
function selectOverview(metadata, desiredWidthPixels) {
  const overviews = metadata.overviews;
  if (!overviews || overviews.length === 0) return void 0;
  for (let i = overviews.length - 1; i >= 0; i--) {
    const overview = overviews[i];
    if (overview && overview.width >= desiredWidthPixels) return overview;
  }
  return void 0;
}
function getCogCrs(metadata) {
  return metadata.crs ?? GEOGRAPHIC_WGS84;
}
function nativePixelSizeAtLevel(metadata, overview) {
  if (!metadata.pixelScale || metadata.pixelScale.x <= 0) return void 0;
  const effWidth = overview?.width ?? metadata.width;
  const effHeight = overview?.height ?? metadata.height;
  if (effWidth <= 0 || effHeight <= 0) return void 0;
  return {
    x: metadata.pixelScale.x * metadata.width / effWidth,
    y: metadata.pixelScale.y * metadata.height / effHeight
  };
}
function selectOverviewByNativePixelSize(metadata, targetPixelSize) {
  const overviews = metadata.overviews;
  if (!overviews || overviews.length === 0 || !(targetPixelSize > 0)) return void 0;
  for (let i = overviews.length - 1; i >= 0; i--) {
    const overview = overviews[i];
    if (!overview) continue;
    const size = nativePixelSizeAtLevel(metadata, overview);
    if (size && size.x <= targetPixelSize) return overview;
  }
  return void 0;
}
function getCogLonLatBounds(metadata) {
  const native = getCogBounds(metadata);
  if (!native) return void 0;
  const crs = getCogCrs(metadata);
  if (crs.kind === "geographic") return native;
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const top = unprojectToLonLat(crs, native.west + (native.east - native.west) * t, native.north);
    const bottom = unprojectToLonLat(crs, native.west + (native.east - native.west) * t, native.south);
    const left = unprojectToLonLat(crs, native.west, native.north - (native.north - native.south) * t);
    const right = unprojectToLonLat(crs, native.east, native.north - (native.north - native.south) * t);
    for (const p of [top, bottom, left, right]) {
      west = Math.min(west, p.lon);
      east = Math.max(east, p.lon);
      south = Math.min(south, p.lat);
      north = Math.max(north, p.lat);
    }
  }
  return { west, south, east, north };
}
function getCogBounds(metadata) {
  if (!metadata.origin || !metadata.pixelScale) return void 0;
  return {
    west: metadata.origin.lon,
    north: metadata.origin.lat,
    east: metadata.origin.lon + metadata.pixelScale.x * metadata.width,
    south: metadata.origin.lat - metadata.pixelScale.y * metadata.height
  };
}
function cogExtentToPixels(metadata, extent, imgWidth, imgHeight, fallbackRectangle) {
  if (metadata.origin && metadata.pixelScale && metadata.pixelScale.x > 0) {
    const scaleX = metadata.width / imgWidth;
    const scaleY = metadata.height / imgHeight;
    const px = metadata.pixelScale.x * scaleX;
    const py = metadata.pixelScale.y * scaleY;
    return {
      minX: (extent.west - metadata.origin.lon) / px,
      maxX: (extent.east - metadata.origin.lon) / px,
      minY: (metadata.origin.lat - extent.north) / py,
      maxY: (metadata.origin.lat - extent.south) / py
    };
  }
  const rect = fallbackRectangle ?? getCogBounds(metadata) ?? {
    west: -180,
    south: -90,
    east: 180,
    north: 90
  };
  const clampedWest = Math.max(extent.west, rect.west);
  const clampedSouth = Math.max(extent.south, rect.south);
  const clampedEast = Math.min(extent.east, rect.east);
  const clampedNorth = Math.min(extent.north, rect.north);
  return {
    minX: (clampedWest - rect.west) / (rect.east - rect.west) * imgWidth,
    maxX: (clampedEast - rect.west) / (rect.east - rect.west) * imgWidth,
    minY: (rect.north - clampedNorth) / (rect.north - rect.south) * imgHeight,
    maxY: (rect.north - clampedSouth) / (rect.north - rect.south) * imgHeight
  };
}
var RECTANGLE_EDGE_EPSILON_DEGREES = 1e-7;
function insetBoundsDegrees(bounds) {
  const width = bounds.east - bounds.west;
  const height = bounds.north - bounds.south;
  const epsX = width > 0 ? Math.min(RECTANGLE_EDGE_EPSILON_DEGREES, width / 4) : 0;
  const epsY = height > 0 ? Math.min(RECTANGLE_EDGE_EPSILON_DEGREES, height / 4) : 0;
  return {
    west: bounds.west + epsX,
    south: bounds.south + epsY,
    east: bounds.east - epsX,
    north: bounds.north - epsY
  };
}

// src/core/cog-decoder.ts
var MAX_HEADER_FETCH_BYTES = 8 * 1024;
async function readCogMetadata(url, rangeFetcher) {
  const result = await rangeFetcher.fetchRange(url, 0n, BigInt(MAX_HEADER_FETCH_BYTES - 1));
  if (!result || !result.data) {
    throw new Error(`Failed to read COG header from ${url}`);
  }
  const headerBytes = new Uint8Array(result.data);
  const header = parseTiffHeader(headerBytes);
  const { littleEndian, isBigTiff } = header;
  const entrySize = header.entrySize;
  const inlineSize = header.inlineSize;
  const windows = [
    { start: 0, data: headerBytes }
  ];
  const readBytes = async (offset, length) => {
    for (const w of windows) {
      if (offset >= w.start && offset + length <= w.start + w.data.length) {
        return w.data.subarray(offset - w.start, offset - w.start + length);
      }
    }
    const fetched = await rangeFetcher.fetchRange(
      url,
      BigInt(offset),
      BigInt(offset + length - 1)
    );
    if (!fetched || !fetched.data) {
      throw new Error(
        `Failed to fetch COG metadata bytes ${offset}-${offset + length - 1} from ${url}`
      );
    }
    const data = new Uint8Array(fetched.data);
    windows.push({ start: offset, data });
    return data;
  };
  const parseIfdAt = async (ifdOffset) => {
    const countSize = isBigTiff ? 8 : 2;
    const countBytes = await readBytes(ifdOffset, countSize);
    const countView = new DataView(countBytes.buffer, countBytes.byteOffset, countBytes.byteLength);
    let numEntries;
    if (isBigTiff) {
      const { low, high } = readUint64(countView, 0, littleEndian);
      numEntries = high * 2 ** 32 + low;
    } else {
      numEntries = readUint16(countView, 0, littleEndian);
    }
    const bytes = await readBytes(ifdOffset, countSize + numEntries * entrySize);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const parsedEntries = [];
    let offset = countSize;
    for (let i = 0; i < numEntries; i++) {
      const tag = view.getUint16(offset, littleEndian);
      const type = view.getUint16(offset + 2, littleEndian);
      let count;
      let valueOffset;
      let valueBytes;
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
  const resolveValues = async (entry) => {
    if (!entry) return [];
    const totalBytes = entry.count * tiffTypeSize(entry.type);
    if (totalBytes <= inlineSize) {
      return resolveIfdValue(new ArrayBuffer(0), entry, littleEndian, inlineSize).values;
    }
    const bytes = await readBytes(entry.valueOffset, totalBytes);
    return decodeIfdValues(bytes, entry.type, entry.count, littleEndian);
  };
  const valueOf = async (ifdEntries, tag, defaultValue) => {
    const values = await resolveValues(findIfdEntry(ifdEntries, tag));
    return values[0] ?? defaultValue;
  };
  const valuesOf = async (ifdEntries, tag) => resolveValues(findIfdEntry(ifdEntries, tag));
  const rawBytesOf = async (entry) => {
    if (!entry) return void 0;
    if (entry.count <= inlineSize) {
      return (entry.valueBytes ?? new Uint8Array(inlineSize)).slice(0, entry.count);
    }
    return readBytes(entry.valueOffset, entry.count);
  };
  const readLevel = async (entries2) => {
    const width = await valueOf(entries2, 256, 0);
    const height = await valueOf(entries2, 257, 0);
    const bitsPerSample = await valuesOf(entries2, 258);
    const samplesPerPixel = await valueOf(entries2, 277, 1);
    const compression = await valueOf(entries2, 259, 1);
    const photometric = await valueOf(entries2, 262, 1);
    const planarConfiguration = await valueOf(entries2, 284, 1);
    const sampleFormat = await valuesOf(entries2, 339);
    const predictor = await valueOf(entries2, 317, 1);
    const extraSamples = await valuesOf(entries2, 338);
    const fillOrder = await valueOf(entries2, 266, 1);
    const tileWidthTag = await valueOf(entries2, 322, 0);
    const tileOffsetsTiled = await valuesOf(entries2, 324);
    let layout;
    let tileWidth;
    let tileLength;
    let rowsPerStrip;
    let tileOffsets;
    let tileByteCounts;
    if (tileWidthTag > 0 && tileOffsetsTiled.length > 0) {
      layout = "tiled";
      tileWidth = tileWidthTag;
      tileLength = await valueOf(entries2, 323, height);
      tileOffsets = tileOffsetsTiled;
      tileByteCounts = await valuesOf(entries2, 325);
    } else {
      layout = "stripped";
      rowsPerStrip = await valueOf(entries2, 278, height);
      tileWidth = width;
      tileLength = rowsPerStrip;
      tileOffsets = await valuesOf(entries2, 273);
      tileByteCounts = await valuesOf(entries2, 279);
    }
    const colorMap = await valuesOf(entries2, 320);
    const jpegTables = await rawBytesOf(findIfdEntry(entries2, 347));
    return {
      width,
      height,
      bitsPerSample: bitsPerSample.length ? bitsPerSample : [8],
      samplesPerPixel,
      compression,
      photometric,
      planarConfiguration,
      sampleFormat: sampleFormat.length ? sampleFormat : [1 /* Unsigned */],
      predictor,
      ...extraSamples.length ? { extraSamples } : {},
      ...fillOrder !== 1 ? { fillOrder } : {},
      layout,
      ...layout === "stripped" ? { rowsPerStrip } : {},
      tileWidth,
      tileLength,
      tileOffsets,
      tileByteCounts,
      ...colorMap.length ? { colorMap } : {},
      ...jpegTables && jpegTables.length ? { jpegTables } : {}
    };
  };
  const entries = await parseIfdAt(header.firstIfdOffset);
  const main = await readLevel(entries);
  let noDataValue;
  const noDataEntry = findIfdEntry(entries, 42113);
  if (noDataEntry) {
    const noDataBytes = noDataEntry.count <= inlineSize ? (noDataEntry.valueBytes ?? new Uint8Array(inlineSize)).subarray(0, noDataEntry.count) : await readBytes(noDataEntry.valueOffset, noDataEntry.count);
    const text = new TextDecoder().decode(noDataBytes);
    const parsed = Number.parseFloat(text.replace(/\0.*$/s, "").trim());
    if (Number.isFinite(parsed)) noDataValue = parsed;
  }
  let statisticsMin;
  let statisticsMax;
  const gdalMetaEntry = findIfdEntry(entries, 42112);
  if (gdalMetaEntry && gdalMetaEntry.count > 0 && gdalMetaEntry.count <= 262144) {
    const gdalMetaBytes = gdalMetaEntry.count <= inlineSize ? (gdalMetaEntry.valueBytes ?? new Uint8Array(inlineSize)).subarray(0, gdalMetaEntry.count) : await readBytes(gdalMetaEntry.valueOffset, gdalMetaEntry.count);
    const xml = new TextDecoder().decode(gdalMetaBytes);
    const minMatch = /<MDI\s+key=["']STATISTICS_MINIMUM["'][^>]*>([^<]+)<\/MDI>/i.exec(xml);
    const maxMatch = /<MDI\s+key=["']STATISTICS_MAXIMUM["'][^>]*>([^<]+)<\/MDI>/i.exec(xml);
    const minParsed = minMatch ? Number.parseFloat(minMatch[1].trim()) : Number.NaN;
    const maxParsed = maxMatch ? Number.parseFloat(maxMatch[1].trim()) : Number.NaN;
    if (Number.isFinite(minParsed)) statisticsMin = minParsed;
    if (Number.isFinite(maxParsed)) statisticsMax = maxParsed;
  }
  const scaleValues = await valuesOf(entries, 33550);
  const pixelScale = scaleValues.length >= 2 ? { x: scaleValues[0] ?? 0, y: scaleValues[1] ?? 0, z: scaleValues[2] ?? 0 } : void 0;
  const tieValues = await valuesOf(entries, 33922);
  const origin = tieValues.length >= 5 && pixelScale ? {
    lon: (tieValues[3] ?? 0) - (tieValues[0] ?? 0) * pixelScale.x,
    lat: (tieValues[4] ?? 0) + (tieValues[1] ?? 0) * pixelScale.y
  } : void 0;
  const geoKeyDirectory = await valuesOf(entries, 34735);
  const geoKeyDoubles = await valuesOf(entries, 34736);
  const crs = geoKeyDirectory.length > 0 ? crsFromGeoKeys(geoKeyDirectory, geoKeyDoubles) : void 0;
  const metadata = {
    width: main.width,
    height: main.height,
    bitsPerSample: main.bitsPerSample,
    samplesPerPixel: main.samplesPerPixel,
    compression: main.compression,
    photometric: main.photometric,
    planarConfiguration: main.planarConfiguration,
    sampleFormat: main.sampleFormat,
    predictor: main.predictor,
    ...noDataValue !== void 0 ? { noDataValue } : {},
    ...statisticsMin !== void 0 ? { statisticsMin } : {},
    ...statisticsMax !== void 0 ? { statisticsMax } : {},
    tileWidth: main.tileWidth,
    tileLength: main.tileLength,
    tileOffsets: main.tileOffsets,
    tileByteCounts: main.tileByteCounts,
    layout: main.layout,
    ...main.rowsPerStrip !== void 0 ? { rowsPerStrip: main.rowsPerStrip } : {},
    littleEndian,
    isBigTiff,
    ...main.extraSamples ? { extraSamples: main.extraSamples } : {},
    ...main.fillOrder !== void 0 ? { fillOrder: main.fillOrder } : {},
    ...main.jpegTables ? { jpegTables: main.jpegTables } : {},
    ...main.colorMap ? { colorMap: main.colorMap } : {},
    ...pixelScale ? { pixelScale } : {},
    ...origin ? { origin } : {},
    ...crs ? { crs } : {},
    // Remember the file version this metadata was parsed from, so the
    // persistent cache can invalidate tiles decoded from an older file.
    ...result.etag ? { etag: result.etag } : {}
  };
  const readNextIfdOffset = async (ifdOffset, ifdEntries) => {
    const ptrOffset = ifdOffset + (isBigTiff ? 8 : 2) + ifdEntries.length * entrySize;
    const ptrBytes = await readBytes(ptrOffset, isBigTiff ? 8 : 4);
    const view = new DataView(ptrBytes.buffer, ptrBytes.byteOffset, ptrBytes.byteLength);
    if (isBigTiff) {
      const { low, high } = readUint64(view, 0, littleEndian);
      return high * 2 ** 32 + low;
    }
    return view.getUint32(0, littleEndian);
  };
  const overviews = [];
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
      ...level.rowsPerStrip !== void 0 ? { rowsPerStrip: level.rowsPerStrip } : {},
      littleEndian,
      isBigTiff,
      compression: level.compression,
      photometric: level.photometric,
      planarConfiguration: level.planarConfiguration,
      bitsPerSample: level.bitsPerSample,
      samplesPerPixel: level.samplesPerPixel,
      predictor: level.predictor,
      sampleFormat: level.sampleFormat,
      ...level.extraSamples ? { extraSamples: level.extraSamples } : {},
      ...level.fillOrder !== void 0 ? { fillOrder: level.fillOrder } : {},
      ...level.jpegTables ? { jpegTables: level.jpegTables } : {},
      ...level.colorMap ? { colorMap: level.colorMap } : {}
    });
    nextIfdOffset = await readNextIfdOffset(nextIfdOffset, overviewEntries);
    overviewLevel++;
  }
  if (overviews.length > 0) {
    metadata.overviews = overviews;
  }
  return metadata;
}
async function decodeCogTileFloat32(url, rangeFetcher, metadata, cogTileX, cogTileY, overview) {
  if (metadata.samplesPerPixel !== 1) {
    throw new Error(
      `decodeCogTileFloat32 requires a single-band COG. Got ${metadata.samplesPerPixel} samples per pixel.`
    );
  }
  const samples = await fetchTypedTileSamples(
    url,
    rangeFetcher,
    metadata,
    cogTileX,
    cogTileY,
    overview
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
    sourceHeight: samples.height
  };
}
async function decodeCogTile(url, rangeFetcher, metadata, cogTileX, cogTileY, overview, options) {
  const samples = await fetchTypedTileSamples(
    url,
    rangeFetcher,
    metadata,
    cogTileX,
    cogTileY,
    overview
  );
  const isImageCodec = metadata.compression === 7 /* Jpeg */ || metadata.compression === 6 /* OJopeg */ || metadata.compression === 50001 /* Webp */;
  const effectivePhotometric = isImageCodec ? samples.samplesPerPixel === 1 ? 1 /* BlackIsZero */ : 2 /* Rgb */ : metadata.photometric;
  const rgba = convertTileToRgba(
    samples,
    effectivePhotometric,
    overview?.colorMap ?? metadata.colorMap,
    options?.uint16StretchMax ?? 65535,
    metadata.extraSamples
  );
  return {
    width: samples.width,
    height: samples.height,
    rgba,
    sourceWidth: samples.width,
    sourceHeight: samples.height
  };
}

// src/core/cog-rasterize.ts
function tileKey(tx, ty) {
  return tx * 65536 + ty;
}
function prepareRasterSource(spec) {
  const { metadata, overview } = spec;
  const effWidth = overview?.width ?? metadata.width;
  const effHeight = overview?.height ?? metadata.height;
  let originX = metadata.origin?.lon;
  let originY = metadata.origin?.lat;
  let pixelSizeX = nativePixelSizeAtLevel(metadata, overview)?.x;
  let pixelSizeY = nativePixelSizeAtLevel(metadata, overview)?.y;
  if ((originX === void 0 || originY === void 0 || !pixelSizeX || !pixelSizeY) && spec.fallbackBounds) {
    const b = spec.fallbackBounds;
    originX = b.west;
    originY = b.north;
    pixelSizeX = (b.east - b.west) / effWidth;
    pixelSizeY = (b.north - b.south) / effHeight;
  }
  if (originX === void 0 || originY === void 0 || !pixelSizeX || !pixelSizeY || pixelSizeX <= 0 || pixelSizeY <= 0) {
    throw new Error(
      `COG ${spec.url} has no usable georeferencing (ModelPixelScale/ModelTiepoint) and no fallback bounds were provided.`
    );
  }
  return {
    ...spec,
    effWidth,
    effHeight,
    effTileW: overview?.tileWidth ?? metadata.tileWidth,
    effTileL: overview?.tileLength ?? metadata.tileLength,
    pixelSizeX,
    pixelSizeY,
    originX,
    originY,
    tiles: /* @__PURE__ */ new Map()
  };
}
function computeTileNativeCoords(options) {
  const { crs, extent, outputWidth: tw, outputHeight: th } = options;
  const mercY = (latDeg) => Math.log(Math.tan(Math.PI / 4 + latDeg * Math.PI / 360));
  const mercNorth = mercY(extent.north);
  const mercSouth = mercY(extent.south);
  const nativeCoords = new Float32Array(tw * th * 2);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let row = 0; row < th; row++) {
    const my = mercNorth + (row + 0.5) / th * (mercSouth - mercNorth);
    const lat = (2 * Math.atan(Math.exp(my)) - Math.PI / 2) * 180 / Math.PI;
    for (let col = 0; col < tw; col++) {
      const lon = extent.west + (col + 0.5) / tw * (extent.east - extent.west);
      const native = projectLonLat(crs, lon, lat);
      const i = (row * tw + col) * 2;
      nativeCoords[i] = native.x;
      nativeCoords[i + 1] = native.y;
      if (native.x < minX) minX = native.x;
      if (native.x > maxX) maxX = native.x;
      if (native.y < minY) minY = native.y;
      if (native.y > maxY) maxY = native.y;
    }
  }
  return { nativeCoords, bbox: { minX, minY, maxX, maxY } };
}
var CogTileSampleCache = class {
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
  constructor(rangeFetcher, maxEntries = 96, tileLoader, persistentCache) {
    this.rangeFetcher = rangeFetcher;
    this.tileLoader = tileLoader;
    this.persistentCache = persistentCache;
    this.cache = new PromiseLruCache(maxEntries);
  }
  rangeFetcher;
  tileLoader;
  persistentCache;
  cache;
  /** Number of entries currently held (for tests/diagnostics). */
  get size() {
    return this.cache.size;
  }
  /** Drop every cached tile. In-flight promises are unaffected. */
  clear() {
    this.cache.clear();
  }
  /**
   * Get (decoding on first use) the internal tile `(tx, ty)` of a source.
   * Coordinates are tile indices at the source's chosen resolution level.
   * Concurrent requests for the same tile coalesce onto one decode.
   */
  /** Cache key of one internal tile of `source` (url + overview level + indices). */
  keyOf(source, tx, ty) {
    const level = source.overview?.level ?? 0;
    return `${source.url}#${level}#${tx},${ty}`;
  }
  get(source, tx, ty) {
    const level = source.overview?.level ?? 0;
    const key = this.keyOf(source, tx, ty);
    return this.cache.getOrLoad(key, async () => {
      const persistent = this.persistentCache;
      if (persistent) {
        const hit = await persistent.getSamples(
          source.url,
          level,
          tx,
          ty,
          source.metadata.etag
        );
        if (hit) return hit;
      }
      const tile = this.tileLoader ? await this.tileLoader(source, tx, ty) : await decodeCogTileSamples(
        source.url,
        this.rangeFetcher,
        source.metadata,
        tx * source.effTileW,
        ty * source.effTileL,
        source.overview
      );
      if (persistent) {
        await persistent.putSamples(
          source.url,
          level,
          tx,
          ty,
          tile,
          source.metadata.etag
        );
      }
      return tile;
    });
  }
  /**
   * Look up one internal tile WITHOUT decoding: in-memory hit first,
   * then the persistent cache (a hit also warms the in-memory cache).
   * Returns `undefined` on any miss/failure — the caller decides how
   * to load it (e.g. a worker `rgba` job). Used by the imagery
   * provider's worker fast-path to serve tiles entirely from cache.
   */
  async peek(source, tx, ty) {
    const key = this.keyOf(source, tx, ty);
    const memory = this.cache.get(key);
    if (memory) {
      try {
        return await memory;
      } catch {
        return void 0;
      }
    }
    const persistent = this.persistentCache;
    if (!persistent) return void 0;
    const level = source.overview?.level ?? 0;
    const hit = await persistent.getSamples(source.url, level, tx, ty, source.metadata.etag);
    if (hit) this.cache.set(key, hit);
    return hit;
  }
  /**
   * Store an externally decoded tile (e.g. one returned by a worker
   * `rgba` job) in the in-memory cache and, when configured, the
   * persistent cache under the source metadata's ETag. Persistent
   * failures are swallowed (best-effort, like every cache write here).
   */
  async put(source, tx, ty, tile) {
    this.cache.set(this.keyOf(source, tx, ty), tile);
    const persistent = this.persistentCache;
    if (!persistent) return;
    const level = source.overview?.level ?? 0;
    try {
      await persistent.putSamples(source.url, level, tx, ty, tile, source.metadata.etag);
    } catch {
    }
  }
  /**
   * Populate `source.tiles` from the caches alone (no decoding) for
   * every internal tile overlapping `bbox`.
   *
   * @returns `true` when every needed tile was found (the source is
   *          then ready for `composeRasterTile`); `false` on the
   *          first miss — any tiles already placed stay harmless
   *          because the prepared source is per-request.
   */
  async tryLoadSourceTiles(source, bbox) {
    for (const { tx, ty } of overlappingTileCoords(source, bbox)) {
      const tile = await this.peek(source, tx, ty);
      if (!tile) return false;
      source.tiles.set(tileKey(tx, ty), tile);
    }
    return true;
  }
};
function overlappingTileCoords(source, bbox) {
  const gx0 = (bbox.minX - source.originX) / source.pixelSizeX;
  const gx1 = (bbox.maxX - source.originX) / source.pixelSizeX;
  const gy0 = (source.originY - bbox.maxY) / source.pixelSizeY;
  const gy1 = (source.originY - bbox.minY) / source.pixelSizeY;
  const pxMin = Math.max(0, Math.floor(Math.min(gx0, gx1)) - 1);
  const pxMax = Math.min(source.effWidth - 1, Math.ceil(Math.max(gx0, gx1)) + 1);
  const pyMin = Math.max(0, Math.floor(Math.min(gy0, gy1)) - 1);
  const pyMax = Math.min(source.effHeight - 1, Math.ceil(Math.max(gy0, gy1)) + 1);
  const coords = [];
  if (pxMax < pxMin || pyMax < pyMin) return coords;
  for (let ty = Math.floor(pyMin / source.effTileL); ty <= Math.floor(pyMax / source.effTileL); ty++) {
    for (let tx = Math.floor(pxMin / source.effTileW); tx <= Math.floor(pxMax / source.effTileW); tx++) {
      coords.push({ tx, ty });
    }
  }
  return coords;
}
async function loadSourceTiles(cache, source, bbox) {
  const jobs = overlappingTileCoords(source, bbox).map(
    ({ tx, ty }) => cache.get(source, tx, ty).then((tile) => {
      source.tiles.set(tileKey(tx, ty), tile);
    })
  );
  await Promise.all(jobs);
}
function valueAt(source, tile, localX, localY, channel) {
  void source;
  const idx = (localY * tile.width + localX) * tile.samplesPerPixel + channel;
  return tile.data[idx] ?? 0;
}
function sampleSource(source, px, py) {
  if (px < -0.5 || py < -0.5 || px > source.effWidth - 0.5 || py > source.effHeight - 0.5) {
    return void 0;
  }
  const cx = Math.max(0, Math.min(source.effWidth - 1, Math.round(px)));
  const cy = Math.max(0, Math.min(source.effHeight - 1, Math.round(py)));
  const centreTile = source.tiles.get(tileKey(Math.floor(cx / source.effTileW), Math.floor(cy / source.effTileL)));
  if (!centreTile) return void 0;
  const spp = centreTile.samplesPerPixel;
  const centre = [];
  for (let c = 0; c < spp; c++) {
    centre.push(
      valueAt(source, centreTile, cx - Math.floor(cx / source.effTileW) * source.effTileW, cy - Math.floor(cy / source.effTileL) * source.effTileL, c)
    );
  }
  const nodata = source.metadata.noDataValue;
  if (nodata !== void 0 && centre.some((v) => v === nodata)) return void 0;
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const fx = px - x0;
  const fy = py - y0;
  const corners = [
    [x0, y0],
    [x0 + 1, y0],
    [x0, y0 + 1],
    [x0 + 1, y0 + 1]
  ];
  const result = new Array(spp).fill(0);
  for (const [gxRaw, gyRaw] of corners) {
    const gx = Math.max(0, Math.min(source.effWidth - 1, gxRaw));
    const gy = Math.max(0, Math.min(source.effHeight - 1, gyRaw));
    const tx = Math.floor(gx / source.effTileW);
    const ty = Math.floor(gy / source.effTileL);
    const tile = source.tiles.get(tileKey(tx, ty));
    if (!tile) return void 0;
    const lx = gx - tx * source.effTileW;
    const ly = gy - ty * source.effTileL;
    const w = (gxRaw === x0 ? 1 - fx : fx) * (gyRaw === y0 ? 1 - fy : fy);
    for (let c = 0; c < spp; c++) {
      let v = valueAt(source, tile, lx, ly, c);
      if (nodata !== void 0 && v === nodata) v = centre[c] ?? v;
      result[c] = (result[c] ?? 0) + v * w;
    }
  }
  return result;
}
function sourceToByte(source, value, stretchMax) {
  const metaBits = source.metadata.bitsPerSample[0] ?? 8;
  const format = source.metadata.sampleFormat[0] ?? 1;
  if (format === 3) {
    return Math.max(0, Math.min(255, Math.round(value * 255)));
  }
  if (format === 2) {
    if (metaBits >= 64) return Math.max(0, Math.min(255, Math.round((value + 2 ** 63) / 2 ** 64 * 255)));
    const max = 2 ** (metaBits - 1);
    return Math.max(0, Math.min(255, Math.round((value + max) / (2 * max - 1) * 255)));
  }
  if (metaBits < 8) {
    return Math.round(value / (2 ** metaBits - 1) * 255);
  }
  return sampleToByte(value, metaBits, stretchMax);
}
function composeRasterTile(options) {
  const {
    sources,
    mode,
    nativeCoords,
    outputWidth,
    outputHeight,
    uint16StretchMax,
    demRender,
    bandMath
  } = options;
  const totalPixels = outputWidth * outputHeight;
  const rgba = new Uint8ClampedArray(totalPixels * 4);
  const preparedDem = demRender && mode === "single" && sources[0] ? prepareDemRender(sources[0], demRender) : void 0;
  const bmMin = bandMath?.minValue ?? -1;
  const bmMax = bandMath?.maxValue ?? 1;
  const bmInvSpan = bmMax > bmMin ? 1 / (bmMax - bmMin) : 0;
  const bmPalette = bandMath?.palette ?? "ndvi";
  const bmStops = bmPalette === "viridis" ? VIRIDIS_STOPS : NDVI_STOPS;
  const src0 = sources[0];
  const src1 = sources[1];
  const src2 = sources[2];
  for (let i = 0; i < totalPixels; i++) {
    const nativeX = nativeCoords[i * 2] ?? 0;
    const nativeY = nativeCoords[i * 2 + 1] ?? 0;
    const out = i * 4;
    if (mode === "bands") {
      if (!src0 || !src1) continue;
      const s0 = sampleSource(
        src0,
        (nativeX - src0.originX) / src0.pixelSizeX - 0.5,
        (src0.originY - nativeY) / src0.pixelSizeY - 0.5
      );
      if (s0 === void 0) continue;
      const s1 = sampleSource(
        src1,
        (nativeX - src1.originX) / src1.pixelSizeX - 0.5,
        (src1.originY - nativeY) / src1.pixelSizeY - 0.5
      );
      if (s1 === void 0) continue;
      if (bandMath) {
        const a = s0[0] ?? 0;
        const b = s1[0] ?? 0;
        const denom = a + b;
        const idx = denom !== 0 ? (a - b) / denom : 0;
        const t = bmInvSpan > 0 ? Math.max(0, Math.min(1, (idx - bmMin) * bmInvSpan)) : 0;
        if (bmPalette === "grayscale") {
          const v = Math.round(t * 255);
          rgba[out] = v;
          rgba[out + 1] = v;
          rgba[out + 2] = v;
          rgba[out + 3] = 255;
        } else {
          const [r, g, bl] = interpolatePalette(t, bmStops);
          rgba[out] = r;
          rgba[out + 1] = g;
          rgba[out + 2] = bl;
          rgba[out + 3] = 255;
        }
        continue;
      }
      if (!src2) continue;
      const s2 = sampleSource(
        src2,
        (nativeX - src2.originX) / src2.pixelSizeX - 0.5,
        (src2.originY - nativeY) / src2.pixelSizeY - 0.5
      );
      if (s2 === void 0) continue;
      rgba[out] = sourceToByte(src0, s0[0] ?? 0, uint16StretchMax);
      rgba[out + 1] = sourceToByte(src1, s1[0] ?? 0, uint16StretchMax);
      rgba[out + 2] = sourceToByte(src2, s2[0] ?? 0, uint16StretchMax);
      rgba[out + 3] = 255;
      continue;
    }
    const source = sources[0];
    const px = (nativeX - source.originX) / source.pixelSizeX - 0.5;
    const py = (source.originY - nativeY) / source.pixelSizeY - 0.5;
    const meta = source.metadata;
    if (preparedDem) {
      renderDemPixel(rgba, out, source, px, py, preparedDem);
      continue;
    }
    if (meta.photometric === 3 /* Palette */) {
      if (px < -0.5 || py < -0.5 || px > source.effWidth - 0.5 || py > source.effHeight - 0.5) {
        continue;
      }
      const gx = Math.max(0, Math.min(source.effWidth - 1, Math.round(px)));
      const gy = Math.max(0, Math.min(source.effHeight - 1, Math.round(py)));
      const tx = Math.floor(gx / source.effTileW);
      const ty = Math.floor(gy / source.effTileL);
      const tile = source.tiles.get(tileKey(tx, ty));
      const colorMap = source.overview?.colorMap ?? meta.colorMap;
      if (!tile || !colorMap) continue;
      const idx = tile.data[(gy - ty * source.effTileL) * tile.width + (gx - tx * source.effTileW)] ?? 0;
      if (meta.noDataValue !== void 0 && idx === meta.noDataValue) continue;
      const entries = Math.max(1, Math.floor(colorMap.length / 3));
      const ci = Math.min(Math.max(Math.round(idx), 0), entries - 1);
      rgba[out] = (colorMap[ci] ?? 0) >> 8;
      rgba[out + 1] = (colorMap[entries + ci] ?? 0) >> 8;
      rgba[out + 2] = (colorMap[2 * entries + ci] ?? 0) >> 8;
      rgba[out + 3] = 255;
      continue;
    }
    const sampled = sampleSource(source, px, py);
    if (!sampled) continue;
    const hasAlphaSample = meta.extraSamples?.some((e) => e === 1 || e === 2) ?? sampled.length >= 4;
    if (meta.photometric === 5 /* Separated */ && sampled.length >= 4) {
      const c = sourceToByte(source, sampled[0] ?? 0, uint16StretchMax);
      const m = sourceToByte(source, sampled[1] ?? 0, uint16StretchMax);
      const yy = sourceToByte(source, sampled[2] ?? 0, uint16StretchMax);
      const k = sourceToByte(source, sampled[3] ?? 0, uint16StretchMax);
      rgba[out] = Math.round((255 - c) * (255 - k) / 255);
      rgba[out + 1] = Math.round((255 - m) * (255 - k) / 255);
      rgba[out + 2] = Math.round((255 - yy) * (255 - k) / 255);
      rgba[out + 3] = 255;
    } else if ((sampled.length ?? 0) >= 3) {
      rgba[out] = sourceToByte(source, sampled[0] ?? 0, uint16StretchMax);
      rgba[out + 1] = sourceToByte(source, sampled[1] ?? 0, uint16StretchMax);
      rgba[out + 2] = sourceToByte(source, sampled[2] ?? 0, uint16StretchMax);
      rgba[out + 3] = sampled.length >= 4 && hasAlphaSample ? sourceToByte(source, sampled[3] ?? 0, uint16StretchMax) : 255;
    } else {
      let v = sourceToByte(source, sampled[0] ?? 0, uint16StretchMax);
      if (meta.photometric === 0 /* WhiteIsZero */) v = 255 - v;
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = sampled.length === 2 ? sourceToByte(source, sampled[1] ?? 0, uint16StretchMax) : 255;
    }
  }
  return rgba;
}
var TERRAIN_STOPS = [
  [0, 29, 78, 56],
  [0.2, 69, 137, 74],
  [0.45, 196, 189, 108],
  [0.7, 152, 104, 64],
  [0.88, 175, 168, 162],
  [1, 250, 250, 252]
];
var VIRIDIS_STOPS = [
  [0, 68, 1, 84],
  [0.25, 59, 82, 139],
  [0.5, 33, 145, 140],
  [0.75, 94, 201, 98],
  [1, 253, 231, 37]
];
var NDVI_STOPS = [
  [0, 140, 45, 25],
  [0.35, 215, 135, 60],
  [0.5, 245, 235, 130],
  [0.75, 110, 195, 75],
  [1, 15, 105, 40]
];
function interpolatePalette(t, stops) {
  const clamped = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1];
    const b = stops[i];
    if (clamped <= b[0]) {
      const f = b[0] > a[0] ? (clamped - a[0]) / (b[0] - a[0]) : 0;
      return [
        Math.round(a[1] + f * (b[1] - a[1])),
        Math.round(a[2] + f * (b[2] - a[2])),
        Math.round(a[3] + f * (b[3] - a[3]))
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}
var SLOPE_STOPS = [
  [0, 44, 162, 95],
  [0.33, 254, 224, 139],
  [0.66, 252, 141, 89],
  [1, 215, 48, 39]
];
var ASPECT_WHEEL = [
  [0, 59, 130, 246],
  // North
  [0.25, 34, 197, 94],
  // East
  [0.5, 245, 158, 11],
  // South
  [0.75, 217, 70, 239],
  // West
  [1, 59, 130, 246]
  // North wrap
];
function prepareDemRender(source, demRender) {
  const minElev = demRender.minElevation ?? source.metadata.statisticsMin ?? 0;
  const maxElev = demRender.maxElevation ?? source.metadata.statisticsMax ?? 3e3;
  const span = maxElev - minElev;
  const palette = demRender.palette ?? "terrain";
  const crsKind = source.metadata.crs?.kind;
  const isProjected = crsKind === "transverse-mercator" || crsKind === "web-mercator" || Math.abs(source.pixelSizeX) > 1;
  const cellX = Math.max(1e-6, Math.abs(source.pixelSizeX) * (isProjected ? 1 : 111320));
  const cellY = Math.max(1e-6, Math.abs(source.pixelSizeY) * (isProjected ? 1 : 110540));
  const zFactor = demRender.zFactor ?? 1;
  const zenithRad = (90 - (demRender.altitudeDeg ?? 45)) * Math.PI / 180;
  const azimuthRad = (demRender.azimuthDeg ?? 315) * Math.PI / 180;
  const minSlopeDeg = demRender.minSlopeDeg ?? 0;
  const maxSlopeDeg = demRender.maxSlopeDeg ?? 60;
  const slopeSpan = maxSlopeDeg - minSlopeDeg;
  const intervalMeters = Math.max(0.1, demRender.intervalMeters ?? 50);
  const majorEvery = Math.max(1, Math.round(demRender.majorEvery ?? 5));
  const paletteStops = demRender.mode === "slope" && !demRender.palette ? SLOPE_STOPS : palette === "viridis" ? VIRIDIS_STOPS : TERRAIN_STOPS;
  return {
    mode: demRender.mode,
    minElev,
    invSpan: span > 0 ? 1 / span : 0,
    palette,
    paletteStops,
    invTwoCellX: zFactor / (2 * cellX),
    invTwoCellY: zFactor / (2 * cellY),
    lx: Math.sin(zenithRad) * Math.sin(azimuthRad),
    ly: Math.sin(zenithRad) * Math.cos(azimuthRad),
    lz: Math.cos(zenithRad),
    minSlopeDeg,
    invSlopeSpan: slopeSpan > 0 ? 1 / slopeSpan : 0,
    intervalMeters,
    majorIntervalMeters: intervalMeters * majorEvery,
    lineColor: demRender.lineColor ?? [40, 35, 30, 180]
  };
}
function renderDemPixel(rgba, out, source, px, py, dem) {
  const center = sampleSource(source, px, py)?.[0];
  if (center === void 0 || !Number.isFinite(center)) return;
  if (dem.mode === "colormap") {
    const t = dem.invSpan > 0 ? Math.max(0, Math.min(1, (center - dem.minElev) * dem.invSpan)) : 0;
    if (dem.palette === "grayscale") {
      const v = Math.round(t * 255);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = 255;
      return;
    }
    const [r, g, b] = interpolatePalette(t, dem.paletteStops);
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = 255;
    return;
  }
  const hW = sampleSource(source, px - 1, py)?.[0] ?? center;
  const hE = sampleSource(source, px + 1, py)?.[0] ?? center;
  const hN = sampleSource(source, px, py - 1)?.[0] ?? center;
  const hS = sampleSource(source, px, py + 1)?.[0] ?? center;
  if (dem.mode === "contour") {
    const binC = Math.floor(center / dem.intervalMeters);
    const crossesMinor = Math.floor(hE / dem.intervalMeters) !== binC || Math.floor(hS / dem.intervalMeters) !== binC;
    if (!crossesMinor) return;
    const majorC = Math.floor(center / dem.majorIntervalMeters);
    const crossesMajor = Math.floor(hE / dem.majorIntervalMeters) !== majorC || Math.floor(hS / dem.majorIntervalMeters) !== majorC;
    rgba[out] = dem.lineColor[0];
    rgba[out + 1] = dem.lineColor[1];
    rgba[out + 2] = dem.lineColor[2];
    rgba[out + 3] = crossesMajor ? 255 : dem.lineColor[3];
    return;
  }
  const dzdx = (hE - hW) * dem.invTwoCellX;
  const dzdy = (hS - hN) * dem.invTwoCellY;
  if (dem.mode === "slope") {
    const slopeDeg = Math.atan(Math.hypot(dzdx, dzdy)) * 180 / Math.PI;
    const t = dem.invSlopeSpan > 0 ? Math.max(0, Math.min(1, (slopeDeg - dem.minSlopeDeg) * dem.invSlopeSpan)) : 0;
    if (dem.palette === "grayscale") {
      const v = Math.round(t * 255);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = 255;
      return;
    }
    const [r, g, b] = interpolatePalette(t, dem.paletteStops);
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = 255;
    return;
  }
  if (dem.mode === "aspect") {
    if (Math.abs(dzdx) < 1e-7 && Math.abs(dzdy) < 1e-7) {
      rgba[out] = 128;
      rgba[out + 1] = 128;
      rgba[out + 2] = 128;
      rgba[out + 3] = 255;
      return;
    }
    const deg = (Math.atan2(dzdx, -dzdy) * 180 / Math.PI + 360) % 360;
    const [r, g, b] = interpolatePalette(deg / 360, ASPECT_WHEEL);
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = 255;
    return;
  }
  const norm = Math.sqrt(dzdx * dzdx + dzdy * dzdy + 1);
  const dot = Math.max(0, (-dzdx * dem.lx + dzdy * dem.ly + dem.lz) / norm);
  const shade = Math.max(0, Math.min(255, Math.round(dot * 255)));
  rgba[out] = shade;
  rgba[out + 1] = shade;
  rgba[out + 2] = shade;
  rgba[out + 3] = 255;
}
function sampleBilinearHeightGrid(grid, gridWidth, gridHeight, gx, gy) {
  const x0 = Math.max(0, Math.min(gridWidth - 1, Math.floor(gx)));
  const y0 = Math.max(0, Math.min(gridHeight - 1, Math.floor(gy)));
  const x1 = Math.min(gridWidth - 1, x0 + 1);
  const y1 = Math.min(gridHeight - 1, y0 + 1);
  const fx = Math.max(0, Math.min(1, gx - x0));
  const fy = Math.max(0, Math.min(1, gy - y0));
  let sum = 0;
  let weightSum = 0;
  const corners = [
    [x0, y0, (1 - fx) * (1 - fy)],
    [x1, y0, fx * (1 - fy)],
    [x0, y1, (1 - fx) * fy],
    [x1, y1, fx * fy]
  ];
  for (const [cx, cy, weight] of corners) {
    if (weight === 0) continue;
    const value = grid[cy * gridWidth + cx] ?? Number.NaN;
    if (Number.isFinite(value)) {
      sum += value * weight;
      weightSum += weight;
    }
  }
  return weightSum > 0 ? sum / weightSum : Number.NaN;
}

// src/core/cog-idb-cache.ts
var COG_IDB_DB_NAME = "cesium-pmtiles-cog-cache";
var COG_IDB_STORE_NAME = "entries";
var COG_IDB_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var COG_IDB_DEFAULT_MAX_ENTRIES = 512;
function cloneValue(value) {
  const clone = globalThis.structuredClone;
  if (typeof clone !== "function") return value;
  try {
    return clone(value);
  } catch {
    return value;
  }
}
function estimateByteSize(value, seen = /* @__PURE__ */ new Set()) {
  if (value === null || value === void 0) return 0;
  if (typeof value === "string") return value.length * 2;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (typeof value === "object") {
    if (seen.has(value)) return 0;
    seen.add(value);
    let total = 0;
    const records = Array.isArray(value) ? value : Object.values(value);
    for (const item of records) total += estimateByteSize(item, seen);
    return total;
  }
  return 0;
}
function cogIdbMetadataKey(url) {
  return `metadata:${url}`;
}
function cogIdbTileKey(kind, url, level, tx, ty) {
  return `${kind}:${url}#${level}#${tx},${ty}`;
}
function createMemoryCogIdbStore() {
  const map = /* @__PURE__ */ new Map();
  const store = {
    async get(key) {
      const entry = map.get(key);
      return entry ? cloneValue(entry) : void 0;
    },
    async put(entry) {
      map.set(entry.key, cloneValue(entry));
    },
    async delete(key) {
      map.delete(key);
    },
    async clear() {
      map.clear();
    },
    async entries() {
      return [...map.values()].map((entry) => cloneValue(entry));
    }
  };
  store.cogIdbStoreKind = "memory";
  return store;
}
function createIndexedDbCogIdbStore(dbName = COG_IDB_DB_NAME) {
  const factory = globalThis.indexedDB;
  if (!factory) return null;
  const openDb = () => new Promise((resolve, reject) => {
    const request = factory.open(dbName, 1);
    request.onupgradeneeded = () => {
      const db2 = request.result;
      if (!db2.objectStoreNames.contains(COG_IDB_STORE_NAME)) {
        db2.createObjectStore(COG_IDB_STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  let dbPromise = null;
  const db = () => {
    dbPromise ??= openDb();
    return dbPromise;
  };
  const run = async (mode, makeRequest) => {
    const database = await db();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(COG_IDB_STORE_NAME, mode);
      let result;
      let requestError;
      try {
        const request = makeRequest(transaction.objectStore(COG_IDB_STORE_NAME));
        request.onsuccess = () => {
          result = request.result;
        };
        request.onerror = () => {
          requestError = request.error;
        };
      } catch (error) {
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(requestError ?? transaction.error);
      transaction.onabort = () => reject(requestError ?? transaction.error ?? new Error("IndexedDB transaction aborted"));
    });
  };
  const store = {
    async get(key) {
      return run("readonly", (s) => s.get(key));
    },
    async put(entry) {
      await run("readwrite", (s) => s.put(entry));
    },
    async delete(key) {
      await run("readwrite", (s) => s.delete(key));
    },
    async clear() {
      await run("readwrite", (s) => s.clear());
    },
    async entries() {
      return run("readonly", (s) => s.getAll());
    }
  };
  store.cogIdbStoreKind = "indexeddb";
  return store;
}
var CogIdbCache = class {
  store;
  ttlMs;
  maxEntries;
  now;
  onError;
  persistentFlag;
  /**
   * @param options — see {@link CogIdbCacheOptions}. Without `store`, an
   *        IndexedDB store is used when available, else a memory store.
   */
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? COG_IDB_DEFAULT_TTL_MS;
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries ?? COG_IDB_DEFAULT_MAX_ENTRIES) || 0);
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
    const provided = options.store;
    const idbStore = provided ? null : createIndexedDbCogIdbStore(options.dbName ?? COG_IDB_DB_NAME);
    this.store = provided ?? idbStore ?? createMemoryCogIdbStore();
    const active = this.store;
    this.persistentFlag = active.cogIdbStoreKind !== "memory";
  }
  /**
   * Whether entries actually survive a page reload. `false` when the
   * memory fallback is in use (no IndexedDB in this runtime); custom
   * stores count as persistent unless they tag themselves as memory.
   */
  get persistent() {
    return this.persistentFlag;
  }
  /** Report a storage failure without letting it escape (see the header). */
  report(error) {
    try {
      this.onError?.(error);
    } catch {
    }
  }
  /** Expiry instant for an entry saved at `savedAt` under the configured TTL. */
  expiryFor(savedAt) {
    return this.ttlMs > 0 ? savedAt + this.ttlMs : Number.POSITIVE_INFINITY;
  }
  /**
   * Read the entry for `key`, applying TTL expiry and (when
   * `currentEtag` is known) ETag invalidation. Hits refresh
   * `lastUsedAt`. Storage failures and invalid entries read as misses.
   *
   * @returns the payload, or `undefined` on any miss.
   */
  async getEntry(key, currentEtag) {
    if (this.maxEntries <= 0) return void 0;
    let entry;
    try {
      entry = await this.store.get(key);
    } catch (error) {
      this.report(error);
      return void 0;
    }
    if (!entry) return void 0;
    const now = this.now();
    const etagMismatch = currentEtag !== void 0 && entry.etag !== void 0 && entry.etag !== currentEtag;
    if (now >= entry.expiresAt || etagMismatch) {
      try {
        await this.store.delete(key);
      } catch (error) {
        this.report(error);
      }
      return void 0;
    }
    if (entry.lastUsedAt !== now) {
      try {
        await this.store.put({ ...entry, lastUsedAt: now });
      } catch (error) {
        this.report(error);
      }
    }
    return entry.value;
  }
  /** Store `entry`, then prune expired entries and enforce `maxEntries` (LRU). */
  async putEntry(entry) {
    if (this.maxEntries <= 0) return;
    try {
      await this.store.put(entry);
      const now = this.now();
      const all = await this.store.entries();
      const stale = all.filter((e) => e.key !== entry.key && now >= e.expiresAt);
      for (const e of stale) await this.store.delete(e.key);
      const liveCount = all.length - stale.length;
      if (liveCount > this.maxEntries) {
        const byRecency = all.filter((e) => e.key !== entry.key && now < e.expiresAt).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        let excess = liveCount - this.maxEntries;
        for (const victim of byRecency) {
          if (excess <= 0) break;
          await this.store.delete(victim.key);
          excess--;
        }
      }
    } catch (error) {
      this.report(error);
    }
  }
  /** Remove every entry belonging to `url` (metadata + tiles). Returns the count. */
  async deleteByUrl(url) {
    try {
      const all = await this.store.entries();
      const victims = all.filter((e) => e.url === url);
      for (const victim of victims) await this.store.delete(victim.key);
      return victims.length;
    } catch (error) {
      this.report(error);
      return 0;
    }
  }
  /** Remove every entry in the cache (all COGs). */
  async clear() {
    try {
      await this.store.clear();
    } catch (error) {
      this.report(error);
    }
  }
  /** Number of entries currently stored (for tests/diagnostics). */
  async entryCount() {
    try {
      return (await this.store.entries()).length;
    } catch (error) {
      this.report(error);
      return 0;
    }
  }
  /**
   * Cached metadata for `url`, if present and fresh. When
   * `currentEtag` is supplied (e.g. from a just-fetched header), an
   * entry recorded under a different ETag is invalidated instead.
   */
  async getMetadata(url, currentEtag) {
    return this.getEntry(cogIdbMetadataKey(url), currentEtag);
  }
  /**
   * Store `metadata` for `url`. The entry's ETag is `etag` when given,
   * else `metadata.etag` (captured by `readCogMetadata`). When the new
   * ETag differs from a previously stored metadata ETag, all of the
   * URL's decoded tiles are purged first — they were decoded from the
   * old file version.
   */
  async putMetadata(url, metadata, etag) {
    const effectiveEtag = etag ?? metadata.etag;
    if (effectiveEtag !== void 0) {
      try {
        const previous = await this.store.get(cogIdbMetadataKey(url));
        if (previous && previous.etag !== void 0 && previous.etag !== effectiveEtag) {
          await this.deleteByUrl(url);
        }
      } catch (error) {
        this.report(error);
      }
    }
    const now = this.now();
    await this.putEntry({
      key: cogIdbMetadataKey(url),
      kind: "metadata",
      url,
      ...effectiveEtag !== void 0 ? { etag: effectiveEtag } : {},
      savedAt: now,
      expiresAt: this.expiryFor(now),
      lastUsedAt: now,
      byteSize: estimateByteSize(metadata),
      value: metadata
    });
  }
  /**
   * Cached decoded sample tile (`tx`, `ty` tile indices at overview
   * `level`), if present and fresh. `currentEtag` is normally the
   * source metadata's ETag: a mismatch invalidates the tile (and the
   * read returns `undefined` so the caller re-decodes).
   */
  async getSamples(url, level, tx, ty, currentEtag) {
    return this.getEntry(cogIdbTileKey("samples", url, level, tx, ty), currentEtag);
  }
  /** Store a decoded sample tile under its source ETag (when known). */
  async putSamples(url, level, tx, ty, tile, etag) {
    const now = this.now();
    await this.putEntry({
      key: cogIdbTileKey("samples", url, level, tx, ty),
      kind: "samples",
      url,
      ...etag !== void 0 ? { etag } : {},
      savedAt: now,
      expiresAt: this.expiryFor(now),
      lastUsedAt: now,
      byteSize: tile.data.byteLength,
      value: tile
    });
  }
  /**
   * Cached decoded Float32 height tile (`tx`, `ty` tile indices at
   * overview `level`), if present and fresh; same ETag rule as
   * {@link CogIdbCache.getSamples}.
   */
  async getHeights(url, level, tx, ty, currentEtag) {
    return this.getEntry(cogIdbTileKey("heights", url, level, tx, ty), currentEtag);
  }
  /** Store a decoded height tile under its source ETag (when known). */
  async putHeights(url, level, tx, ty, tile, etag) {
    const now = this.now();
    await this.putEntry({
      key: cogIdbTileKey("heights", url, level, tx, ty),
      kind: "heights",
      url,
      ...etag !== void 0 ? { etag } : {},
      savedAt: now,
      expiresAt: this.expiryFor(now),
      lastUsedAt: now,
      byteSize: tile.heights.byteLength,
      value: tile
    });
  }
};
function resolveCogIdbCache(option) {
  if (option === void 0 || option === false) return void 0;
  if (option === true) return new CogIdbCache();
  if (option instanceof CogIdbCache) return option;
  return new CogIdbCache(option);
}

// src/core/cog-worker-job.ts
var metadataCacheByFetcher = /* @__PURE__ */ new WeakMap();
function metadataCacheFor(rangeFetcher) {
  let cache = metadataCacheByFetcher.get(rangeFetcher);
  if (!cache) {
    cache = /* @__PURE__ */ new Map();
    metadataCacheByFetcher.set(rangeFetcher, cache);
  }
  return cache;
}
var sampleCacheByFetcher = /* @__PURE__ */ new WeakMap();
function sampleCacheFor(rangeFetcher) {
  let cache = sampleCacheByFetcher.get(rangeFetcher);
  if (!cache) {
    cache = new CogTileSampleCache(rangeFetcher, 96);
    sampleCacheByFetcher.set(rangeFetcher, cache);
  }
  return cache;
}
function nativeCoordsBbox(coords) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < coords.length; i += 2) {
    const x = coords[i] ?? 0;
    const y = coords[i + 1] ?? 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}
async function runCogWorkerJob(request, rangeFetcher) {
  try {
    const metadataCache = metadataCacheFor(rangeFetcher);
    if (request.kind === "metadata") {
      const metadata2 = await readCogMetadata(request.url, rangeFetcher);
      metadataCache.set(request.url, metadata2);
      return { id: request.id, ok: true, kind: request.kind, metadata: metadata2 };
    }
    if (request.metadata) {
      metadataCache.set(request.url, request.metadata);
    }
    if (request.kind === "rgba") {
      const wireSources = request.sources ?? [];
      if (wireSources.length === 0 || !request.nativeCoords || !request.outputWidth || !request.outputHeight) {
        throw new Error(`COG worker rgba job ${request.id} is missing sources or native coordinates.`);
      }
      const specs = wireSources.map((source) => {
        if (source.metadata) metadataCache.set(source.url, source.metadata);
        const resolved = source.metadata ?? metadataCache.get(source.url);
        if (!resolved) {
          throw new Error(`COG worker rgba job ${request.id} is missing TIFF metadata for ${source.url}.`);
        }
        return {
          url: source.url,
          metadata: resolved,
          ...source.overview ? { overview: source.overview } : {},
          ...source.fallbackBounds ? { fallbackBounds: source.fallbackBounds } : {}
        };
      });
      const nativeCoords = new Float32Array(request.nativeCoords);
      const prepared = specs.map((s) => prepareRasterSource(s));
      const bbox = nativeCoordsBbox(nativeCoords);
      const cache = sampleCacheFor(rangeFetcher);
      await Promise.all(prepared.map((s) => loadSourceTiles(cache, s, bbox)));
      const rgba = composeRasterTile({
        sources: prepared,
        mode: request.mode ?? "single",
        nativeCoords,
        outputWidth: request.outputWidth,
        outputHeight: request.outputHeight,
        uint16StretchMax: request.uint16StretchMax ?? 65535,
        ...request.demRender ? { demRender: request.demRender } : {},
        ...request.bandMath ? { bandMath: request.bandMath } : {}
      });
      const returnedSamples = request.returnSamples ? prepared.flatMap(
        (source, sourceIndex) => [...source.tiles.entries()].map(([key, tile2]) => ({
          sourceIndex,
          tileX: Math.floor(key / 65536),
          tileY: key % 65536,
          level: source.overview?.level ?? 0,
          width: tile2.width,
          height: tile2.height,
          samplesPerPixel: tile2.samplesPerPixel,
          bitsPerSample: tile2.bitsPerSample,
          sampleFormat: tile2.sampleFormat ?? 1 /* Unsigned */,
          data: toStandaloneArrayBuffer(tile2.data).slice(0)
        }))
      ) : void 0;
      if (request.preferBitmap && typeof OffscreenCanvas !== "undefined" && typeof OffscreenCanvas.prototype.transferToImageBitmap === "function") {
        const canvas = new OffscreenCanvas(request.outputWidth, request.outputHeight);
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          throw new Error(`COG worker rgba job ${request.id}: OffscreenCanvas 2d context unavailable.`);
        }
        const w = request.outputWidth;
        const h = request.outputHeight;
        const rowBytes = w * 4;
        const flipped = new Uint8ClampedArray(rgba.length);
        for (let row = 0; row < h; row++) {
          const srcOffset = (h - 1 - row) * rowBytes;
          flipped.set(rgba.subarray(srcOffset, srcOffset + rowBytes), row * rowBytes);
        }
        ctx.putImageData(new ImageData(flipped, w, h), 0, 0);
        return {
          id: request.id,
          ok: true,
          kind: request.kind,
          width: request.outputWidth,
          height: request.outputHeight,
          data: toStandaloneArrayBuffer(rgba),
          bitmap: canvas.transferToImageBitmap(),
          ...returnedSamples ? { samples: returnedSamples } : {}
        };
      }
      if (request.preferBitmap && typeof createImageBitmap === "function" && typeof ImageData !== "undefined") {
        const bitmap = await createImageBitmap(
          new ImageData(
            rgba,
            request.outputWidth,
            request.outputHeight
          ),
          { imageOrientation: "flipY", premultiplyAlpha: "none" }
        );
        return {
          id: request.id,
          ok: true,
          kind: request.kind,
          width: request.outputWidth,
          height: request.outputHeight,
          data: toStandaloneArrayBuffer(rgba),
          bitmap,
          ...returnedSamples ? { samples: returnedSamples } : {}
        };
      }
      return {
        id: request.id,
        ok: true,
        kind: request.kind,
        width: request.outputWidth,
        height: request.outputHeight,
        data: toStandaloneArrayBuffer(rgba),
        ...returnedSamples ? { samples: returnedSamples } : {}
      };
    }
    const metadata = request.metadata ?? metadataCache.get(request.url);
    if (!metadata) {
      throw new Error(`COG worker ${request.kind} job ${request.id} is missing TIFF metadata.`);
    }
    if (request.kind === "float32") {
      const tile2 = await decodeCogTileFloat32(
        request.url,
        rangeFetcher,
        metadata,
        request.tileX,
        request.tileY,
        request.overview
      );
      return {
        id: request.id,
        ok: true,
        kind: request.kind,
        width: tile2.width,
        height: tile2.height,
        data: toStandaloneArrayBuffer(tile2.heights)
      };
    }
    const tile = await decodeCogTileSamples(
      request.url,
      rangeFetcher,
      metadata,
      request.tileX,
      request.tileY,
      request.overview
    );
    return {
      id: request.id,
      ok: true,
      kind: request.kind,
      width: tile.width,
      height: tile.height,
      samplesPerPixel: tile.samplesPerPixel,
      bitsPerSample: tile.bitsPerSample,
      sampleFormat: tile.sampleFormat,
      data: toStandaloneArrayBuffer(tile.data)
    };
  } catch (err) {
    return {
      id: request.id,
      ok: false,
      kind: request.kind,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

// src/core/cog-worker.ts
function sampleTypedArray(buffer, bits, format) {
  if (bits <= 8) {
    return format === 2 /* Signed */ && bits === 8 ? new Int8Array(buffer) : new Uint8Array(buffer);
  }
  if (bits === 16) {
    return format === 2 /* Signed */ ? new Int16Array(buffer) : new Uint16Array(buffer);
  }
  if (bits === 32) {
    return format === 3 /* Float */ ? new Float32Array(buffer) : format === 2 /* Signed */ ? new Int32Array(buffer) : new Uint32Array(buffer);
  }
  if (bits === 64) {
    return new Float64Array(buffer);
  }
  throw new Error(`COG worker returned samples with unsupported bitsPerSample ${bits}.`);
}
var CogWorkerDecoder = class {
  worker;
  pending = /* @__PURE__ */ new Map();
  nextId = 1;
  disposed = false;
  /**
   * Metadata objects already sent to the worker, by URL. Providers reuse
   * one parsed metadata object per COG, so after the first tile job (or a
   * `readMetadata` call, which primes this map) later jobs omit the
   * metadata payload instead of structured-cloning its tile-offset arrays
   * on every post. A different metadata object for the same URL is sent
   * again and refreshes the worker-side cache.
   */
  sentMetadata = /* @__PURE__ */ new Map();
  onMessage = (event) => {
    const response = event.data;
    if (!response || typeof response.id !== "number") return;
    const job = this.pending.get(response.id);
    if (!job) return;
    this.pending.delete(response.id);
    if (response.ok && (response.data || response.metadata || response.bitmap)) {
      job.resolve(response);
    } else {
      job.reject(
        new Error(
          response.error ?? `COG worker job ${response.id} failed without a message.`
        )
      );
    }
  };
  /** @param worker — a browser `Worker` running `dist/cog-worker.js` (or a test double). */
  constructor(worker) {
    this.worker = worker;
    this.worker.addEventListener("message", this.onMessage);
  }
  /**
   * Return the metadata to embed in a tile job for `url`: the object
   * itself the first time this decoder sends it, `undefined` afterwards
   * (the worker already cached that exact object).
   */
  metadataToSend(url, metadata) {
    if (this.sentMetadata.get(url) === metadata) return void 0;
    this.sentMetadata.set(url, metadata);
    return metadata;
  }
  /** Send one job and await its response payload, optionally transferring buffers. */
  send(request, transfer) {
    if (this.disposed) {
      return Promise.reject(new Error("CogWorkerDecoder has been disposed."));
    }
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      this.worker.postMessage({ ...request, id }, transfer);
    } catch (err) {
      this.pending.delete(id);
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return promise;
  }
  /**
   * Decode one internal tile into raw typed samples, in the worker.
   * Mirrors `decodeCogTileSamples` (same parameters after the fetcher).
   */
  async decodeSamples(url, metadata, tileX, tileY, overview) {
    const response = await this.send({
      kind: "samples",
      url,
      metadata: this.metadataToSend(url, metadata),
      overview,
      tileX,
      tileY
    });
    const buffer = response.data;
    const bits = response.bitsPerSample ?? 8;
    const format = response.sampleFormat ?? 1 /* Unsigned */;
    const data = sampleTypedArray(buffer, bits, format);
    return {
      width: response.width ?? 0,
      height: response.height ?? 0,
      samplesPerPixel: response.samplesPerPixel ?? 1,
      bitsPerSample: bits,
      data,
      sampleFormat: format,
      ...metadata.extraSamples ? { extraSamples: metadata.extraSamples } : {}
    };
  }
  /**
   * Decode one Float32 elevation tile, in the worker.
   * Mirrors `decodeCogTileFloat32` (same parameters after the fetcher).
   */
  async decodeFloat32(url, metadata, tileX, tileY, overview) {
    const response = await this.send({
      kind: "float32",
      url,
      metadata: this.metadataToSend(url, metadata),
      overview,
      tileX,
      tileY
    });
    return {
      width: response.width ?? 0,
      height: response.height ?? 0,
      heights: new Float32Array(response.data),
      sourceWidth: response.width ?? 0,
      sourceHeight: response.height ?? 0
    };
  }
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
  async composeRgba(params) {
    const response = await this.sendCompose(params, false);
    return new Uint8ClampedArray(response.data);
  }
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
  async composeRgbaWithSamples(params) {
    const response = await this.sendCompose(params, false);
    return {
      rgba: new Uint8ClampedArray(response.data),
      samples: this.decodeReturnedSamples(response, params)
    };
  }
  /**
   * Rebuild returned sample tiles (`rgba` replies, item 3) into
   * {@link DecodedSamplesTile}s routed by source index.
   *
   * @returns the tiles, or `undefined` when the reply carried none.
   */
  decodeReturnedSamples(response, params) {
    if (!response.samples || response.samples.length === 0) return void 0;
    return response.samples.map((wire) => ({
      sourceIndex: wire.sourceIndex,
      tileX: wire.tileX,
      tileY: wire.tileY,
      level: wire.level,
      tile: {
        width: wire.width,
        height: wire.height,
        samplesPerPixel: wire.samplesPerPixel,
        bitsPerSample: wire.bitsPerSample,
        data: sampleTypedArray(wire.data, wire.bitsPerSample, wire.sampleFormat),
        sampleFormat: wire.sampleFormat,
        ...params.sources[wire.sourceIndex]?.metadata.extraSamples ? { extraSamples: params.sources[wire.sourceIndex].metadata.extraSamples } : {}
      }
    }));
  }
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
  async composeBitmap(params) {
    const response = await this.sendCompose(params, true);
    if (response.bitmap) {
      const samples2 = this.decodeReturnedSamples(response, params);
      return {
        bitmap: response.bitmap,
        ...response.data ? { rgba: new Uint8ClampedArray(response.data) } : {},
        ...samples2 ? { samples: samples2 } : {}
      };
    }
    if (typeof createImageBitmap !== "function" || typeof ImageData === "undefined") {
      throw new Error(
        "composeBitmap: worker replied with RGBA bytes but this environment has no createImageBitmap/ImageData to wrap them in; use composeRgba instead."
      );
    }
    const rgba = new Uint8ClampedArray(response.data);
    const bitmap = await createImageBitmap(
      new ImageData(rgba.slice(), params.outputWidth, params.outputHeight),
      { imageOrientation: "flipY", premultiplyAlpha: "none" }
    );
    const samples = this.decodeReturnedSamples(response, params);
    return { bitmap, rgba, ...samples ? { samples } : {} };
  }
  /**
   * Shared `rgba` job sender behind {@link composeRgba} /
   * {@link composeBitmap}. Copies + transfers the native coordinates
   * (caller's array stays intact) and applies send-once metadata.
   *
   * @param params — compose inputs (see {@link CogWorkerComposeParams}).
   * @param preferBitmap — ask the worker for a bitmap reply (2.1).
   * @returns the raw worker response (`data` bytes and/or `bitmap`).
   */
  async sendCompose(params, preferBitmap) {
    const coordsCopy = params.nativeCoords.slice();
    const coordsBuffer = coordsCopy.buffer;
    const sources = params.sources.map((s) => ({
      url: s.url,
      metadata: this.metadataToSend(s.url, s.metadata),
      ...s.overview ? { overview: s.overview } : {},
      ...s.fallbackBounds ? { fallbackBounds: s.fallbackBounds } : {}
    }));
    return this.send(
      {
        kind: "rgba",
        url: params.sources[0]?.url ?? "",
        tileX: 0,
        tileY: 0,
        sources,
        mode: params.mode,
        nativeCoords: coordsBuffer,
        outputWidth: params.outputWidth,
        outputHeight: params.outputHeight,
        uint16StretchMax: params.uint16StretchMax,
        ...params.demRender ? { demRender: params.demRender } : {},
        ...params.bandMath ? { bandMath: params.bandMath } : {},
        ...preferBitmap ? { preferBitmap: true } : {},
        ...params.returnSamples ? { returnSamples: true } : {}
      },
      [coordsBuffer]
    );
  }
  /**
   * Parse one COG's header/metadata in the worker (Range reads + IFD parse
   * off the main thread). Mirrors `readCogMetadata` (same result shape).
   *
   * @param url — COG URL to parse.
   */
  async readMetadata(url) {
    const response = await this.send({ kind: "metadata", url, tileX: 0, tileY: 0 });
    if (!response.metadata) {
      throw new Error(`COG worker returned no metadata for ${url}.`);
    }
    this.sentMetadata.set(url, response.metadata);
    return response.metadata;
  }
  /**
   * Reject every pending job, detach the message listener and terminate the
   * underlying worker. The decoder must not be used afterwards.
   */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.removeEventListener("message", this.onMessage);
    for (const job of this.pending.values()) {
      job.reject(new Error("CogWorkerDecoder disposed while a decode was pending."));
    }
    this.pending.clear();
    this.sentMetadata.clear();
    this.worker.terminate?.();
  }
};
function createCogWorkerDecoder(workerUrl) {
  if (typeof Worker === "undefined") {
    throw new Error(
      "createCogWorkerDecoder requires a Web Worker runtime (browser). In Node.js, pass a CogWorkerLike test double to CogWorkerDecoder instead."
    );
  }
  return new CogWorkerDecoder(new Worker(workerUrl));
}

// src/core/native-coords-cache.ts
var NativeCoordsCache = class {
  cache = /* @__PURE__ */ new Map();
  maxEntries;
  constructor(options = {}) {
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries ?? 256) || 0);
  }
  /** Number of entries currently held (for tests/diagnostics). */
  get size() {
    return this.cache.size;
  }
  /**
   * Return the cached entry for `key`, refreshing its recency
   * (true LRU), or `undefined` on a miss.
   */
  get(key) {
    const existing = this.cache.get(key);
    if (existing) {
      this.cache.delete(key);
      this.cache.set(key, existing);
    }
    return existing;
  }
  /** Store `value` under `key`, evicting least-recently-used entries if over capacity. */
  set(key, value) {
    if (this.maxEntries <= 0) return;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== void 0 && oldest !== key) this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }
  /** Remove `key` if present. Returns whether an entry was present. */
  delete(key) {
    return this.cache.delete(key);
  }
  /** Drop every entry. */
  clear() {
    this.cache.clear();
  }
};

// src/core/cog-worker-pool.ts
var CogWorkerPool = class {
  decoders;
  /** In-flight job count per child, same order as `decoders`. */
  inflight;
  disposed = false;
  /**
   * @param decoders — child clients (one per worker). Must be non-empty;
   *        typically built by {@link createCogWorkerPool} or from test
   *        doubles wrapping `runCogWorkerJob`.
   * @throws when `decoders` is empty.
   */
  constructor(decoders) {
    if (!Array.isArray(decoders) || decoders.length === 0) {
      throw new Error("CogWorkerPool requires at least one worker decoder.");
    }
    this.decoders = decoders;
    this.inflight = decoders.map(() => 0);
  }
  /** Number of workers in the pool. */
  get size() {
    return this.decoders.length;
  }
  /** Index of the least-busy child (lowest in-flight count, first on ties). */
  pickChild() {
    let best = 0;
    for (let i = 1; i < this.inflight.length; i++) {
      if ((this.inflight[i] ?? 0) < (this.inflight[best] ?? 0)) best = i;
    }
    return best;
  }
  /** Dispatch one job to the least-busy child, tracking its in-flight count. */
  async dispatch(run) {
    if (this.disposed) {
      throw new Error("CogWorkerPool has been disposed.");
    }
    const index = this.pickChild();
    this.inflight[index] = (this.inflight[index] ?? 0) + 1;
    try {
      return await run(this.decoders[index]);
    } finally {
      this.inflight[index] = Math.max(0, (this.inflight[index] ?? 0) - 1);
    }
  }
  /** Decode one internal tile into raw typed samples, on the least-busy worker. */
  decodeSamples(url, metadata, tileX, tileY, overview) {
    return this.dispatch((d) => d.decodeSamples(url, metadata, tileX, tileY, overview));
  }
  /** Decode one Float32 elevation tile, on the least-busy worker. */
  decodeFloat32(url, metadata, tileX, tileY, overview) {
    return this.dispatch((d) => d.decodeFloat32(url, metadata, tileX, tileY, overview));
  }
  /** Compose one RGBA tile (decode + resample), on the least-busy worker. */
  composeRgba(params) {
    return this.dispatch((d) => d.composeRgba(params));
  }
  /**
   * Compose one RGBA tile with a transferred `ImageBitmap` (2.1), on
   * the least-busy child that supports `composeBitmap`. Built-in
   * children (`CogWorkerDecoder`) always do; custom doubles may not.
   *
   * @throws when no child supports bitmap composition (callers fall
   *         back to {@link composeRgba}).
   */
  async composeBitmap(params) {
    if (this.disposed) {
      throw new Error("CogWorkerPool has been disposed.");
    }
    let best = -1;
    for (let i = 0; i < this.decoders.length; i++) {
      const child = this.decoders[i];
      if (typeof child.composeBitmap !== "function") continue;
      if (best === -1 || (this.inflight[i] ?? 0) < (this.inflight[best] ?? 0)) best = i;
    }
    if (best === -1) {
      throw new Error(
        "CogWorkerPool.composeBitmap: no child worker supports bitmap composition; use composeRgba."
      );
    }
    this.inflight[best] = (this.inflight[best] ?? 0) + 1;
    try {
      const child = this.decoders[best];
      return await child.composeBitmap(
        params
      );
    } finally {
      this.inflight[best] = Math.max(0, (this.inflight[best] ?? 0) - 1);
    }
  }
  /**
   * Compose one RGBA tile returning the decoded internal tiles too
   * (item 3), on the least-busy child that supports
   * `composeRgbaWithSamples`. Built-in children always do.
   *
   * @throws when no child supports it (callers fall back to
   *         {@link composeRgba}).
   */
  async composeRgbaWithSamples(params) {
    if (this.disposed) {
      throw new Error("CogWorkerPool has been disposed.");
    }
    let best = -1;
    for (let i = 0; i < this.decoders.length; i++) {
      const child = this.decoders[i];
      if (typeof child.composeRgbaWithSamples !== "function") continue;
      if (best === -1 || (this.inflight[i] ?? 0) < (this.inflight[best] ?? 0)) best = i;
    }
    if (best === -1) {
      throw new Error(
        "CogWorkerPool.composeRgbaWithSamples: no child worker supports returning samples; use composeRgba."
      );
    }
    this.inflight[best] = (this.inflight[best] ?? 0) + 1;
    try {
      const child = this.decoders[best];
      return await child.composeRgbaWithSamples(params);
    } finally {
      this.inflight[best] = Math.max(0, (this.inflight[best] ?? 0) - 1);
    }
  }
  /** Parse one COG's metadata on the least-busy worker. */
  readMetadata(url) {
    return this.dispatch((d) => d.readMetadata(url));
  }
  /** Dispose every child worker. Safe to call twice. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const decoder of this.decoders) {
      try {
        decoder.dispose();
      } catch {
      }
    }
  }
};
function createCogWorkerPool(workerUrl, poolSize = 2) {
  const size = Math.max(1, Math.floor(poolSize) || 1);
  const decoders = [];
  for (let i = 0; i < size; i++) {
    decoders.push(new CogWorkerDecoder(new Worker(workerUrl)));
  }
  return new CogWorkerPool(decoders);
}
function createCogWorkerDecoderForUrl(workerUrl, poolSize = 1) {
  if (Math.floor(poolSize) > 1) {
    return createCogWorkerPool(workerUrl, poolSize);
  }
  if (typeof Worker === "undefined") {
    throw new Error(
      "createCogWorkerDecoderForUrl requires a Web Worker runtime (browser). In Node.js, pass a CogWorkerLike test double to CogWorkerDecoder instead."
    );
  }
  return new CogWorkerDecoder(new Worker(workerUrl));
}

export {
  TiffByteOrder,
  TiffType,
  TiffCompression,
  PhotometricInterpretation,
  PlanarConfiguration,
  SampleFormat,
  TIFF_HEADER_SIZE,
  IFD_ENTRY_SIZE,
  BIGTIFF_IFD_ENTRY_SIZE,
  parseTiffHeader,
  readUint64,
  readUint16,
  readUint32,
  readAscii,
  tiffTypeSize,
  resolveIfdValue,
  decodeIfdValues,
  parseIfd,
  findIfdEntry,
  decompressTile,
  supportsImageCodecs,
  spliceJpegTables,
  decodeImageTileBytes,
  undoPredictor2,
  undoPredictor3Bytes,
  undoPredictor3,
  bilinearSample,
  sampleToByte,
  convertTileToRgba,
  cogTileIndex,
  fetchRawCogTile,
  fetchDecompressedCogTile,
  fetchTypedTileSamples,
  decodeCogTileSamples,
  GEOGRAPHIC_WGS84,
  utmCrsFromEpsg,
  crsFromGeoKeys,
  projectLonLat,
  unprojectToLonLat,
  selectOverview,
  getCogCrs,
  nativePixelSizeAtLevel,
  selectOverviewByNativePixelSize,
  getCogLonLatBounds,
  getCogBounds,
  cogExtentToPixels,
  RECTANGLE_EDGE_EPSILON_DEGREES,
  insetBoundsDegrees,
  readCogMetadata,
  decodeCogTileFloat32,
  decodeCogTile,
  prepareRasterSource,
  computeTileNativeCoords,
  CogTileSampleCache,
  overlappingTileCoords,
  loadSourceTiles,
  composeRasterTile,
  sampleBilinearHeightGrid,
  COG_IDB_DB_NAME,
  COG_IDB_STORE_NAME,
  COG_IDB_DEFAULT_TTL_MS,
  COG_IDB_DEFAULT_MAX_ENTRIES,
  cogIdbMetadataKey,
  cogIdbTileKey,
  createMemoryCogIdbStore,
  createIndexedDbCogIdbStore,
  CogIdbCache,
  resolveCogIdbCache,
  runCogWorkerJob,
  CogWorkerDecoder,
  createCogWorkerDecoder,
  NativeCoordsCache,
  CogWorkerPool,
  createCogWorkerPool,
  createCogWorkerDecoderForUrl
};
//# sourceMappingURL=chunk-66DJRC3M.js.map