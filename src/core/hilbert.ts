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
 * Convert a PMTiles v3 Hilbert curve `tile_id` (`BigInt`) back to `(z, x, y)`
 * tile coordinates. Safe for zoom levels z >= 16 where `tile_id` exceeds 2^32.
 */
export function tileIdToZxy(tileId: bigint): { z: number; x: number; y: number } {
  if (tileId < 0n) {
    throw new RangeError(`Invalid tileId: ${tileId}`);
  }
  let acc = 0n;
  for (let z = 0; z <= 31; z++) {
    const numTiles = 1n << (2n * BigInt(z));
    if (tileId < acc + numTiles) {
      const d = tileId - acc;
      const n = 1n << BigInt(z);
      let tx = 0n;
      let ty = 0n;
      let t = d;
      for (let s = 1n; s < n; s <<= 1n) {
        const rx = 1n & (t >> 1n);
        const ry = 1n & (t ^ rx);
        if (ry === 0n) {
          if (rx === 1n) {
            tx = s - 1n - tx;
            ty = s - 1n - ty;
          }
          const tmp = tx;
          tx = ty;
          ty = tmp;
        }
        tx += s * rx;
        ty += s * ry;
        t >>= 2n;
      }
      return { z, x: Number(tx), y: Number(ty) };
    }
    acc += numTiles;
  }
  throw new RangeError(`tileId exceeds maximum zoom level 31: ${tileId}`);
}

/**
 * Flip Y coordinate between TMS (bottom-left origin) and XYZ (top-left origin).
 */
export function flipY(z: number, y: number): number {
  const ny = 2 ** z;
  return ny - 1 - y;
}
