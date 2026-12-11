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
 *   integer samples; predictor 3 does the equivalent for floating-point
 *   samples by first splitting each sample into byte planes (all the
 *   most-significant bytes, then the next, ...), which makes the smooth
 *   mantissa/exponent bytes difference efficiently.
 *
 * Data flow:
 *   decompressed bytes (`cog-decompress.ts`)
 *     -> `undoPredictor2` or `undoPredictor3Bytes` (this module)
 *     -> raw samples (RGBA bytes, or numeric heights).
 *
 * Key design decisions / invariants:
 *   - Predictor 1 (none) is handled by callers (no transform needed).
 *   - Differencing restarts at every row (TIFF spec) — verified byte-for-byte
 *     against GDAL-generated COGs in `tests/cog-decoder.test.ts` and
 *     `tests/cog-all-tiffs.test.ts`.
 *   - Predictor 2 is undone on typed samples in the caller's byte order:
 *     callers byte-swap big-endian data to little-endian first (differencing
 *     modulo 2^n commutes with byte swapping of the stored differences).
 *   - Predictor 3 follows libtiff's `fpAcc`/`fpDiff` exactly, generalised
 *     to any sample count and both planar configurations:
 *       * chunky: accumulation stride = samplesPerPixel (samples of one
 *         pixel plane together), de-planing over `width * samplesPerPixel`
 *         sample values per row;
 *       * planar-separate: accumulation stride = 1 within one plane row.
 *     The output is normalised to little-endian sample bytes regardless of
 *     the file byte order (plane 0 always holds the most-significant byte),
 *     so callers can reinterpret it directly. Verified against GDAL
 *     fixtures: single/multi-band, chunky/planar, LE/BE, Float32/Float64/
 *     half-float.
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
 * The input bytes are interpreted as little-endian samples (native typed
 * arrays); big-endian files must be byte-swapped by the caller first.
 *
 * @param data — decompressed tile bytes (not mutated).
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — samples per pixel (stride of the differencing).
 * @param bytesPerSample — 1, 2, 4 or 8.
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

  if (bytesPerSample === 8) {
    // 64-bit samples: BigUint64Array stores wrap modulo 2^64 automatically.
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

  const view: Uint8Array | Uint16Array | Uint32Array =
    bytesPerSample === 1
      ? new Uint8Array(result.buffer, result.byteOffset, result.length)
      : bytesPerSample === 2
        ? new Uint16Array(result.buffer, result.byteOffset, rowSamples * height)
        : new Uint32Array(result.buffer, result.byteOffset, rowSamples * height);

  // Typed-array stores wrap modulo 2^n automatically. The three
  // views share uniform indexed access, so view them through a plain
  // numeric index signature (values stay within each view's own
  // element width/semantics).
  const viewByIndex = view as unknown as Record<number, number>;
  for (let row = 0; row < height; row++) {
    const rowStart = row * rowSamples;
    for (let i = samplesPerPixel; i < rowSamples; i++) {
      const index = rowStart + i;
      viewByIndex[index] = (viewByIndex[index] ?? 0) + (viewByIndex[index - samplesPerPixel] ?? 0);
    }
  }
  return result;
}

/**
 * Undo TIFF Predictor 3 (floating-point predictor) into little-endian
 * sample bytes. Generalisation of libtiff's `fpAcc` to `samplesPerPixel`
 * samples per pixel and to planar-separate planes.
 *
 * Encoding (TIFF Technical Note 3 / libtiff `fpDiff`): per row, the bytes
 * of every sample are split into planes (plane 0 = most-significant byte),
 * the planes are concatenated, and the concatenated stream is differenced
 * with stride `samplesPerPixel` (chunky) or 1 (one plane at a time).
 * Decoding is the exact inverse: per row, cumulative-sum the concatenated
 * planes with the same stride, then scatter plane `p` into byte
 * `bytesPerSample - 1 - p` of each little-endian sample — valid for both
 * file byte orders because plane 0 is always the most-significant byte.
 *
 * @param data — decompressed tile bytes (not mutated).
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — samples in one row group (1 for a separate plane).
 * @param bytesPerSample — 2 (half), 4 (float32) or 8 (float64).
 * @returns little-endian sample bytes, length `width*height*samplesPerPixel*bytesPerSample`.
 * @throws if the data length is truncated.
 */
export function undoPredictor3Bytes(
  data: Uint8Array,
  width: number,
  height: number,
  samplesPerPixel: number,
  bytesPerSample: number,
): Uint8Array {
  const rowSamples = width * samplesPerPixel;
  const rowBytes = rowSamples * bytesPerSample;
  const expected = rowBytes * height;
  if (data.length < expected) {
    throw new Error(
      `Floating-point predictor: tile data too short (${data.length} bytes, expected >= ${expected}).`,
    );
  }
  const out = new Uint8Array(expected);
  const stride = samplesPerPixel; // chunky stride; 1 when called per-plane
  for (let row = 0; row < height; row++) {
    const rowStart = row * rowBytes;
    // 1) Undo the strided differencing across the concatenated planes.
    const accumulated = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const prev = i >= stride ? (accumulated[i - stride] ?? 0) : 0;
      accumulated[i] = ((data[rowStart + i] ?? 0) + prev) & 0xff;
    }
    // 2) De-plane: plane p holds the byte that is `bytesPerSample-1-p`
    //    in little-endian sample order (plane 0 = most-significant byte).
    for (let s = 0; s < rowSamples; s++) {
      const dest = rowStart + s * bytesPerSample;
      for (let p = 0; p < bytesPerSample; p++) {
        out[dest + (bytesPerSample - 1 - p)] = accumulated[p * rowSamples + s] ?? 0;
      }
    }
  }
  return out;
}

/**
 * Undo TIFF Predictor 3 for single-band Float32 into a Float32Array.
 * Kept for backward compatibility; prefer `undoPredictor3Bytes` for
 * multi-sample or non-Float32 data.
 *
 * @param data — decompressed tile bytes (not mutated), length `width*height*4`.
 * @param width — tile width in pixels.
 * @param height — tile length in pixels (rows).
 * @param samplesPerPixel — must be 1.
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
      `undoPredictor3 (single-band helper) requires samplesPerPixel=1, got ${samplesPerPixel}. ` +
        'Use undoPredictor3Bytes for multi-sample tiles.',
    );
  }
  const bytes = undoPredictor3Bytes(data, width, height, 1, 4);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}
