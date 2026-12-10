/**
 * @module core/cog-predictor
 *
 * Purpose:
 *   Undo TIFF predictors (tag 317) on decompressed COG tile bytes, before
 *   pixel/sample conversion in `cog-decoder.ts`.
 *
 * Background (zero-prerequisite summary):
 *   Elevation and imagery tiles are smooth, so encoders often store
 *   *differences* between neighbouring pixels instead of raw values — small
 *   numbers compress much better with Deflate. Predictor 2 does this for
 *   integer samples; predictor 3 does the equivalent for Float32 by first
 *   splitting each float into 4 byte planes (all the most-significant bytes,
 *   then the next, ...), which makes the smooth mantissa/exponent bytes
 *   difference efficiently.
 *
 * Data flow:
 *   decompressed bytes (`cog-decompress.ts`)
 *     -> `undoPredictor2` or `undoPredictor3` (this module)
 *     -> raw samples (RGBA bytes, or Float32 heights).
 *
 * Key design decisions / invariants:
 *   - Predictor 1 (none) is handled by callers (no transform needed).
 *   - Differencing restarts at every row (TIFF spec) — verified byte-for-byte
 *     against GDAL-generated COGs in `tests/cog-decoder.test.ts`.
 *   - Predictor 3 is implemented for single-band Float32 (samplesPerPixel=1),
 *     the DEM COG case. Multi-band Float32 with predictor 3 throws a clear
 *     error instead of silently producing wrong heights.
 *   - All functions are pure TypeScript (no DOM / CesiumJS dependency).
 */

/**
 * Undo TIFF Predictor 2 (horizontal differencing) for integer samples.
 *
 * Each row is processed independently: sample `i` (for `i >= samplesPerPixel`)
 * stores `value[i] - value[i - samplesPerPixel]`, so decoding is a cumulative
 * sum with stride `samplesPerPixel`, wrapping modulo the sample width. The
 * signedness of the samples is irrelevant because wrapping (mod 2^n)
 * arithmetic is identical for signed and unsigned types.
 *
 * @param data — decompressed tile bytes (not mutated).
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — samples per pixel (stride of the differencing).
 * @param bytesPerSample — 1, 2 or 4.
 * @returns a new Uint8Array with differencing undone (same byte layout).
 */
export function undoPredictor2(
  data: Uint8Array,
  width: number,
  height: number,
  samplesPerPixel: number,
  bytesPerSample: number,
): Uint8Array {
  const rowSamples = width * samplesPerPixel;
  if (data.length < rowSamples * height * bytesPerSample) {
    throw new Error(
      `Predictor 2: tile data too short (${data.length} bytes, expected >= ${rowSamples * height * bytesPerSample}).`,
    );
  }
  const result = new Uint8Array(data.length);
  result.set(data);

  const view: Uint8Array | Uint16Array | Uint32Array =
    bytesPerSample === 1
      ? new Uint8Array(result.buffer, result.byteOffset, result.length)
      : bytesPerSample === 2
        ? new Uint16Array(result.buffer, result.byteOffset, rowSamples * height)
        : new Uint32Array(result.buffer, result.byteOffset, rowSamples * height);

  for (let row = 0; row < height; row++) {
    const rowStart = row * rowSamples;
    for (let i = samplesPerPixel; i < rowSamples; i++) {
      const index = rowStart + i;
      // Typed-array stores wrap modulo 2^n automatically.
      (view as any)[index] += (view as any)[index - samplesPerPixel];
    }
  }
  return result;
}

/**
 * Undo TIFF Predictor 3 (floating-point predictor) for single-band Float32.
 *
 * Encoding (TIFF Technical Note 3 / libtiff): for each row, the 4 bytes of
 * every float are split into 4 planes — plane 0 holds the most-significant
 * byte (byte 3 in little-endian memory order) of every pixel, plane 1 the
 * next byte, and so on — the planes are concatenated, and finally the whole
 * row byte stream is differenced with stride 1.
 *
 * Decoding is the exact inverse: per row, cumulative-sum the concatenated
 * planes, then scatter the planes back into little-endian floats.
 * (Verified byte-for-byte against GDAL COGs with `-co PREDICTOR=3`.)
 *
 * @param data — decompressed tile bytes (not mutated), length `width*height*4`.
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — must be 1 for this implementation.
 * @returns Float32 heights, row-major, length `width*height`.
 * @throws if `samplesPerPixel !== 1` or the data length is truncated.
 */
export function undoPredictor3(
  data: Uint8Array,
  width: number,
  height: number,
  samplesPerPixel: number,
): Float32Array {
  if (samplesPerPixel !== 1) {
    throw new Error(
      `Floating-point predictor (3) with ${samplesPerPixel} samples per pixel is not supported yet ` +
        '(only single-band Float32 DEMs — the common elevation COG case).',
    );
  }
  const expected = width * height * 4;
  if (data.length < expected) {
    throw new Error(
      `Floating-point predictor: tile data too short (${data.length} bytes, expected >= ${expected}).`,
    );
  }

  const heights = new Float32Array(width * height);
  const rowBytes = width * 4;
  // Scratch 4-byte buffer used to reinterpret assembled bytes as a float.
  const scratchBytes = new Uint8Array(4);
  const scratchFloats = new Float32Array(scratchBytes.buffer);

  for (let row = 0; row < height; row++) {
    const rowStart = row * rowBytes;
    // 1) Undo the single-stream differencing across the concatenated planes.
    const accumulated = new Uint8Array(rowBytes);
    let running = 0;
    for (let i = 0; i < rowBytes; i++) {
      running = (running + (data[rowStart + i] ?? 0)) & 0xff;
      accumulated[i] = running;
    }
    // 2) De-plane: plane p holds byte (3 - p) of each little-endian float.
    for (let x = 0; x < width; x++) {
      scratchBytes[0] = accumulated[3 * width + x] ?? 0; // least-significant byte
      scratchBytes[1] = accumulated[2 * width + x] ?? 0;
      scratchBytes[2] = accumulated[1 * width + x] ?? 0;
      scratchBytes[3] = accumulated[0 * width + x] ?? 0; // most-significant byte
      heights[row * width + x] = scratchFloats[0] ?? 0;
    }
  }
  return heights;
}
