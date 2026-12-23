/**
 * @module core/terrain-rgb
 *
 * Purpose:
 *   Pure-TypeScript decoders for RGB-encoded elevation tiles (`Mapbox Terrain-RGB`
 *   and `Mapzen / AWS Terrarium`) into `Float32Array` height grids.
 *
 * Data flow:
 *   Encoded PNG/WebP tile bytes
 *     -> caller-supplied image decoder (browser `createImageBitmap` + `OffscreenCanvas`
 *        or custom `decodeRgba` callback)
 *     -> `decodeTerrainRgbPixels(rgba, width, height, options)`
 *     -> row-major `Float32Array` heights (metres, WGS84 when `geoidOffsetMeters` is set)
 *
 * Design invariants:
 *   - Outputs regular height grids (`HeightmapTerrainData` in CesiumJS) — never
 *     generates `quantized-mesh-1.0` geometry on the fly.
 *   - Zero DOM/CesiumJS hard dependencies; `createImageBitmap` + `OffscreenCanvas`
 *     is used only when no `decodeRgba` callback is provided.
 */

/** Supported RGB-encoded elevation schemes. */
export type TerrainRgbEncoding = 'terrain-rgb' | 'terrarium';

/** Decoded RGBA image buffer returned by an image decoder callback. */
export interface DecodedRgbaImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Options for {@link decodeTerrainRgbPixels}. */
export interface TerrainRgbDecodeOptions {
  /** RGB elevation encoding scheme. */
  encoding: TerrainRgbEncoding;
  /** Optional constant geoid offset in metres added to every finite height. */
  geoidOffsetMeters?: number;
}

/** Result of {@link decodeTerrainRgbPixels}. */
export interface DecodedHeightGrid {
  heights: Float32Array;
  width: number;
  height: number;
  minHeight: number;
  maxHeight: number;
}

/**
 * Decode an RGBA pixel buffer (`Terrain-RGB` or `Terrarium`) into a row-major
 * `Float32Array` of elevations in metres.
 *
 * - `terrain-rgb`: `height = -10000 + (R * 65536 + G * 256 + B) * 0.1`
 * - `terrarium`: `height = (R * 256 + G + B / 256) - 32768`
 */
export function decodeTerrainRgbPixels(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: TerrainRgbDecodeOptions,
): DecodedHeightGrid {
  const count = width * height;
  const heights = new Float32Array(count);
  const offset = options.geoidOffsetMeters ?? 0;
  const isTerrarium = options.encoding === 'terrarium';

  let minHeight = Infinity;
  let maxHeight = -Infinity;

  for (let i = 0; i < count; i++) {
    const p = i * 4;
    const a = rgba[p + 3] ?? 255;
    if (a === 0) {
      heights[i] = Number.NaN;
      continue;
    }
    const r = rgba[p] ?? 0;
    const g = rgba[p + 1] ?? 0;
    const b = rgba[p + 2] ?? 0;
    const h =
      (isTerrarium
        ? r * 256 + g + b / 256 - 32768
        : -10000 + (r * 65536 + g * 256 + b) * 0.1) + offset;

    heights[i] = h;
    if (h < minHeight) minHeight = h;
    if (h > maxHeight) maxHeight = h;
  }

  if (!Number.isFinite(minHeight)) {
    minHeight = 0;
    maxHeight = 0;
  }
  return { heights, width, height, minHeight, maxHeight };
}

/**
 * Default browser/worker RGBA decoder using `createImageBitmap` + `OffscreenCanvas`.
 */
export async function decodeImageBytesToRgba(bytes: Uint8Array): Promise<DecodedRgbaImage> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    throw new Error(
      'TerrainRGB/Terrarium decoding requires createImageBitmap + OffscreenCanvas or a custom decodeRgba option',
    );
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const bitmap = await createImageBitmap(new Blob([copy]), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Failed to acquire 2D context on OffscreenCanvas');
    }
    ctx.drawImage(bitmap, 0, 0);
    const imgData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    return { data: imgData.data, width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

/**
 * Bilinearly resample a row-major height grid to `targetWidth × targetHeight`.
 */
export function resampleHeightGrid(
  grid: DecodedHeightGrid,
  targetWidth: number,
  targetHeight: number,
): DecodedHeightGrid {
  if (grid.width === targetWidth && grid.height === targetHeight) {
    return grid;
  }
  const out = new Float32Array(targetWidth * targetHeight);
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  const scaleX = grid.width > 1 ? (grid.width - 1) / Math.max(1, targetWidth - 1) : 0;
  const scaleY = grid.height > 1 ? (grid.height - 1) / Math.max(1, targetHeight - 1) : 0;

  for (let y = 0; y < targetHeight; y++) {
    const gy = y * scaleY;
    const y0 = Math.floor(gy);
    const y1 = Math.min(grid.height - 1, y0 + 1);
    const fy = gy - y0;
    for (let x = 0; x < targetWidth; x++) {
      const gx = x * scaleX;
      const x0 = Math.floor(gx);
      const x1 = Math.min(grid.width - 1, x0 + 1);
      const fx = gx - x0;

      const h00 = grid.heights[y0 * grid.width + x0] ?? 0;
      const h10 = grid.heights[y0 * grid.width + x1] ?? 0;
      const h01 = grid.heights[y1 * grid.width + x0] ?? 0;
      const h11 = grid.heights[y1 * grid.width + x1] ?? 0;
      const h =
        h00 * (1 - fx) * (1 - fy) +
        h10 * fx * (1 - fy) +
        h01 * (1 - fx) * fy +
        h11 * fx * fy;
      out[y * targetWidth + x] = h;
      if (Number.isFinite(h)) {
        if (h < minHeight) minHeight = h;
        if (h > maxHeight) maxHeight = h;
      }
    }
  }
  if (!Number.isFinite(minHeight)) {
    minHeight = 0;
    maxHeight = 0;
  }
  return { heights: out, width: targetWidth, height: targetHeight, minHeight, maxHeight };
}
