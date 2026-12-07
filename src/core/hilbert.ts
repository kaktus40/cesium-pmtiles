/**
 * Convert `(z, x, y)` tile coordinates to a PMTiles v3 Hilbert curve `tile_id` using 64-bit `BigInt`.
 * Safe for zoom levels z >= 16 where `tile_id` exceeds 2^32.
 */
export function zxyToTileId(z: number, x: number, y: number): bigint {
  if (z < 0 || !Number.isInteger(z)) {
    throw new RangeError(`Invalid zoom level: ${z}`);
  }
  if (z === 0) return 0n;

  const zb = BigInt(z);
  const acc = ((1n << (2n * zb)) - 1n) / 3n;
  const n = 1n << zb;
  let tx = BigInt(x);
  let ty = BigInt(y);

  let d = 0n;
  let s = n >> 1n;

  while (s > 0n) {
    const rx = (tx & s) > 0n ? 1n : 0n;
    const ry = (ty & s) > 0n ? 1n : 0n;
    d += s * s * ((3n * rx) ^ ry);
    if (ry === 0n) {
      if (rx === 1n) {
        tx = n - 1n - tx;
        ty = n - 1n - ty;
      }
      const tmp = tx;
      tx = ty;
      ty = tmp;
    }
    s >>= 1n;
  }

  return acc + d;
}

/**
 * Flip Y coordinate between TMS (bottom-left origin) and XYZ (top-left origin).
 */
export function flipY(z: number, y: number): number {
  const ny = 1 << z;
  return ny - 1 - y;
}
