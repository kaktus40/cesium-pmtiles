import { gzipSync } from 'node:zlib';
import { Compression, TileType } from '../../src/core/types';

export interface TestTileInput {
  tileId: bigint;
  data: Uint8Array;
}

function encodeVarint(val: bigint): number[] {
  const out: number[] = [];
  let v = val;
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

export function encodeDirectory(
  entries: Array<{ tileId: bigint; offset: bigint; length: number; runLength: number }>,
): Uint8Array {
  const bytes: number[] = [];
  bytes.push(...encodeVarint(BigInt(entries.length)));

  let lastId = 0n;
  for (const e of entries) {
    bytes.push(...encodeVarint(e.tileId - lastId));
    lastId = e.tileId;
  }
  for (const e of entries) {
    bytes.push(...encodeVarint(BigInt(e.runLength)));
  }
  for (const e of entries) {
    bytes.push(...encodeVarint(BigInt(e.length)));
  }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (i > 0 && e.offset === entries[i - 1]!.offset + BigInt(entries[i - 1]!.length)) {
      bytes.push(...encodeVarint(0n));
    } else {
      bytes.push(...encodeVarint(e.offset + 1n));
    }
  }
  return new Uint8Array(bytes);
}

export interface BuildPMTilesOptions {
  tiles: TestTileInput[];
  metadata?: Record<string, unknown>;
  tileType?: TileType;
  tileCompression?: Compression;
  internalCompression?: Compression;
  useLeafDir?: boolean;
}

export function buildPMTilesBuffer(options: BuildPMTilesOptions): Uint8Array {
  const internalCompression = options.internalCompression ?? Compression.Gzip;
  const tileCompression = options.tileCompression ?? Compression.None;
  const tileType = options.tileType ?? TileType.Webp;

  const sorted = [...options.tiles].sort((a, b) => (a.tileId < b.tileId ? -1 : a.tileId > b.tileId ? 1 : 0));

  let offset = 0n;
  const tileChunks: Uint8Array[] = [];
  const leafEntries: Array<{ tileId: bigint; offset: bigint; length: number; runLength: number }> = [];

  for (const t of sorted) {
    leafEntries.push({
      tileId: t.tileId,
      offset,
      length: t.data.byteLength,
      runLength: 1,
    });
    tileChunks.push(t.data);
    offset += BigInt(t.data.byteLength);
  }

  const compressInternal = (raw: Uint8Array): Uint8Array =>
    internalCompression === Compression.Gzip ? new Uint8Array(gzipSync(raw)) : raw;

  let rootDirBytes: Uint8Array;
  let leafDirsBytes: Uint8Array;

  if (options.useLeafDir && leafEntries.length > 0) {
    const leafRaw = encodeDirectory(leafEntries);
    leafDirsBytes = compressInternal(leafRaw);
    const rootRaw = encodeDirectory([
      {
        tileId: leafEntries[0]!.tileId,
        offset: 0n,
        length: leafDirsBytes.byteLength,
        runLength: 0,
      },
    ]);
    rootDirBytes = compressInternal(rootRaw);
  } else {
    rootDirBytes = compressInternal(encodeDirectory(leafEntries));
    leafDirsBytes = new Uint8Array(0);
  }

  const metaRaw = new TextEncoder().encode(JSON.stringify(options.metadata ?? {}));
  const metaBytes = compressInternal(metaRaw);

  const rootDirOffset = 127n;
  const jsonMetadataOffset = rootDirOffset + BigInt(rootDirBytes.byteLength);
  const leafDirsOffset = jsonMetadataOffset + BigInt(metaBytes.byteLength);
  const tileDataOffset = leafDirsOffset + BigInt(leafDirsBytes.byteLength);
  const totalTileBytes = offset;

  const totalSize = Number(tileDataOffset + totalTileBytes);
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // Magic "PMTiles" + version 3
  const magic = 'PMTiles';
  for (let i = 0; i < 7; i++) {
    out[i] = magic.charCodeAt(i);
  }
  out[7] = 3;

  view.setBigUint64(8, rootDirOffset, true);
  view.setBigUint64(16, BigInt(rootDirBytes.byteLength), true);
  view.setBigUint64(24, jsonMetadataOffset, true);
  view.setBigUint64(32, BigInt(metaBytes.byteLength), true);
  view.setBigUint64(40, leafDirsOffset, true);
  view.setBigUint64(48, BigInt(leafDirsBytes.byteLength), true);
  view.setBigUint64(56, tileDataOffset, true);
  view.setBigUint64(64, totalTileBytes, true);
  view.setBigUint64(72, BigInt(sorted.length), true);
  view.setBigUint64(80, BigInt(sorted.length), true);
  view.setBigUint64(88, BigInt(sorted.length), true);

  out[96] = 1; // clustered
  out[97] = internalCompression;
  out[98] = tileCompression;
  out[99] = tileType;
  out[100] = 0;
  out[101] = 18;

  out.set(rootDirBytes, Number(rootDirOffset));
  out.set(metaBytes, Number(jsonMetadataOffset));
  out.set(leafDirsBytes, Number(leafDirsOffset));

  let cursor = Number(tileDataOffset);
  for (const chunk of tileChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return out;
}
