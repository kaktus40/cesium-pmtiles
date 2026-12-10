/**
 * @module core/cog-resample
 *
 * Purpose:
 *   Pure resampling helpers used to render Cesium imagery tiles from decoded
 *   COG sample tiles: bilinear interpolation in pixel-index space and
 *   conversion of raw sample values (8-bit, uint16 reflectance, float) to
 *   8-bit colour bytes with an optional linear stretch.
 *
 * Data flow:
 *   decoded COG tiles (`decodeCogTileSamples` in cog-decoder.ts)
 *     -> `bilinearSample` per output pixel (in `cog-rasterizer.ts`)
 *     -> `sampleToByte` per colour channel
 *     -> RGBA bytes for the Cesium tile ImageBitmap.
 *
 * Key design decisions / invariants:
 *   - Pixel coordinates are in "pixel-index space": the centre of pixel
 *     `(x, y)` is at `(x, y)`, so continuous coordinates `px = nativeX /
 *     pixelSize - 0.5` address pixel centres naturally (see cog-geo.ts).
 *   - Coordinates outside the tile are clamped to the edge (callers decide
 *     transparency via their own bounds/no-data checks beforehand).
 *   - No DOM / CesiumJS dependency — unit-testable in Node.
 */

/**
 * Bilinearly sample a single-channel grid at continuous coordinates.
 *
 * @param values — row-major sample grid of length `width * height`.
 * @param width — grid width in pixels.
 * @param height — grid height in pixels.
 * @param px — continuous X in pixel-index space (clamped to `[0, width-1]`).
 * @param py — continuous Y in pixel-index space (clamped to `[0, height-1]`).
 * @returns the interpolated sample value.
 */
export function bilinearSample(
  values: ArrayLike<number>,
  width: number,
  height: number,
  px: number,
  py: number,
): number {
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

/**
 * Convert one raw sample value to an 8-bit colour byte, with linear stretch.
 *
 * @param value — raw sample (0–255 for 8-bit, 0–65535 for uint16, any float).
 * @param bitsPerSample — stored depth of the source COG.
 * @param stretchMax — sample value that maps to 255 (the stretch ceiling).
 *        For full-range uint16 data use 65535; for Sentinel-2 reflectance
 *        bands (values = reflectance × 10000) a ceiling around 2000–3000
 *        (reflectance 0.2–0.3) gives the usual vivid natural-colour look.
 *        Ignored for 8-bit samples, which pass through unchanged.
 * @returns integer byte in `[0, 255]`.
 */
export function sampleToByte(
  value: number,
  bitsPerSample: number,
  stretchMax: number,
): number {
  if (bitsPerSample === 8) {
    return Math.max(0, Math.min(255, Math.round(value)));
  }
  if (!(stretchMax > 0)) return 0;
  const scaled = (value / stretchMax) * 255;
  return Math.max(0, Math.min(255, Math.round(scaled)));
}
