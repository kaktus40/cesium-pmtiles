/**
 * Gzip detection and decompression helpers.
 *
 * PMTiles directories/metadata may be gzip-compressed internally; this
 * module sniffs the `0x1f 0x8b` magic bytes (so callers never need to trust
 * a declared flag alone) and decompresses with the platform
 * `DecompressionStream('gzip')` when available, falling back to a
 * caller-supplied decompressor otherwise.
 */
import { Compression, DecompressFn } from './types';

/**
 * Check if a byte buffer starts with the Gzip magic bytes (`0x1f 0x8b`).
 */
export function isGzipBytes(data: Uint8Array | ArrayBuffer): boolean {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  return view.byteLength >= 2 && view[0] === 0x1f && view[1] === 0x8b;
}

/**
 * Decompress a Gzip-compressed buffer using native `DecompressionStream('gzip')`
 * or an optional fallback decompressor.
 */
export async function decompressGzip(
  data: Uint8Array,
  fallback?: DecompressFn,
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([data as unknown as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'));
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  if (fallback) {
    return fallback(data);
  }

  throw new Error(
    'DecompressionStream("gzip") is not supported in this environment and no fallback decompressor was provided',
  );
}

/**
 * Decompress an internal PMTiles block (directory or metadata) according to `internalCompression`.
 */
export async function decompressBlock(
  data: Uint8Array,
  compression: Compression,
  fallback?: DecompressFn,
): Promise<Uint8Array> {
  if (compression === Compression.None || compression === Compression.Unknown) {
    return data;
  }
  if (compression === Compression.Gzip) {
    return decompressGzip(data, fallback);
  }
  throw new Error(`Unsupported PMTiles compression algorithm: ${compression}`);
}
