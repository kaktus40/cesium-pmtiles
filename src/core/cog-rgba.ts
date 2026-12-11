/**
 * @module core/cog-rgba
 *
 * Purpose:
 *   Convert decoded typed TIFF samples (`DecodedSamplesTile` from
 *   `cog-samples.ts`) into RGBA bytes for imagery rendering.
 *
 * Data flow:
 *   `fetchTypedTileSamples` (cog-samples.ts) -> `convertTileToRgba` (here)
 *     -> `decodeCogTile` RGBA output (cog-decoder.ts).
 *
 * Key design decisions / invariants:
 *   - Samples are assumed chunky (already de-interleaved).
 *   - Photometrics: palette (ColorMap), grayscale (+alpha), RGB(A), CMYK
 *     (Separated), YCbCr (BT.601) and CIELAB (D65 -> sRGB).
 *   - Value scaling follows the samples' effective typing: sub-byte ranges,
 *     signed ranges, normalised floats and stretched unsigned integers.
 */

import { DecodedSamplesTile, PhotometricInterpretation, SampleFormat } from './cog-types';
import { sampleToByte } from './cog-resample';

/**
 * Map one raw sample to a colour byte for the tile's effective typing:
 * sub-byte unsigned scales by its range, signed integers map their full
 * signed range to [0,255], floats are assumed normalised to [0,1], and
 * unsigned integers use `sampleToByte` (8-bit passthrough, otherwise a
 * linear stretch to `stretchMax`).
 */
function tileValueToByte(
  value: number,
  bits: number,
  format: SampleFormat,
  stretchMax: number,
): number {
  if (format === SampleFormat.Float) {
    return Math.max(0, Math.min(255, Math.round(value * 255)));
  }
  if (format === SampleFormat.Signed) {
    if (bits >= 64) return Math.max(0, Math.min(255, Math.round(((value + 2 ** 63) / 2 ** 64) * 255)));
    const max = 2 ** (bits - 1);
    return Math.max(0, Math.min(255, Math.round(((value + max) / (2 * max - 1)) * 255)));
  }
  if (bits < 8) {
    return Math.round((value / (2 ** bits - 1)) * 255);
  }
  return sampleToByte(value, bits, stretchMax);
}

/** Convert CIELAB samples to sRGB bytes (D65), clamped. */
function labToRgb(
  lRaw: number, aRaw: number, bRaw: number, bits: number, format: SampleFormat,
): [number, number, number] {
  let L: number, a: number, b: number;
  if (format === SampleFormat.Float) {
    [L, a, b] = [lRaw, aRaw, bRaw];
  } else if (bits === 8) {
    L = (lRaw * 100) / 255; a = aRaw - 128; b = bRaw - 128;
  } else {
    L = (lRaw * 100) / 65535; a = (aRaw / 257) - 128; b = (bRaw / 257) - 128;
  }
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  // D65 reference white, scaled so Y=100 -> 1.
  const X = inv(fx) * 0.95047;
  const Y = L > 7.9996 ? fy ** 3 : L / 903.3;
  const Z = inv(fz) * 1.08883;
  const lin = (c: number) => {
    const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(s * 255)));
  };
  return [
    lin(3.2406 * X - 1.5372 * Y - 0.4986 * Z),
    lin(-0.9689 * X + 1.8758 * Y + 0.0415 * Z),
    lin(0.0557 * X - 0.2040 * Y + 1.0570 * Z),
  ];
}

/**
 * Convert typed tile samples into a Uint8ClampedArray RGBA array.
 * Handles: palette (ColorMap, any index depth), grayscale (BlackIsZero /
 * WhiteIsZero), gray+alpha, RGB, RGB+alpha (ExtraSamples = 1/2), CMYK
 * (photometric Separated), YCbCr (BT.601) and CIELAB — at sub-byte, 8-bit,
 * 16-bit (stretched), 32/64-bit integer and float depths.
 * Assumes samples are already de-interleaved to chunky order.
 *
 * @param samples — decoded tile samples from `fetchTypedTileSamples`.
 * @param photometric — TIFF PhotometricInterpretation of the COG.
 * @param colorMap — optional TIFF ColorMap (tag 320): `3 * 2^bits` uint16
 *        values (0–65535) in R, G, B plane order, used when photometric is Palette.
 * @param uint16StretchMax — sample value mapped to 255 for >8-bit unsigned
 *        integer samples (name kept for backward compatibility).
 * @param extraSamples — optional ExtraSamples: pass when the caller knows
 *        the fourth sample is alpha; defaults to the tile's own record,
 *        or "sample 4 is alpha" for RGB(A) tiles.
 */
export function convertTileToRgba(
  samples: DecodedSamplesTile,
  photometric: PhotometricInterpretation,
  colorMap?: number[],
  uint16StretchMax = 65535,
  extraSamples?: number[],
): Uint8ClampedArray {
  const { width: tileWidth, height: tileLength, samplesPerPixel: spp, bitsPerSample: bits, data } = samples;
  const format = samples.sampleFormat ?? SampleFormat.Unsigned;
  const extras = extraSamples ?? samples.extraSamples;
  const rgba = new Uint8ClampedArray(tileWidth * tileLength * 4);
  const byte = (v: number): number => tileValueToByte(v, bits, format, uint16StretchMax);
  const hasAlphaSample = (count: number): boolean =>
    extras !== undefined
      ? extras.some((e) => e === 1 || e === 2)
      : count >= 4;

  for (let y = 0; y < tileLength; y++) {
    for (let x = 0; x < tileWidth; x++) {
      const pixelIndex = (y * tileWidth + x) * 4;
      const off = (y * tileWidth + x) * spp;
      const at = (c: number): number => data[off + c] ?? 0;
      // eslint-disable-next-line no-useless-assignment
      let r = 0, g = 0, b = 0, a = 255;

      if (photometric === PhotometricInterpretation.Palette && colorMap && spp === 1) {
        const idx = Math.round(at(0));
        const entries = Math.max(1, Math.floor(colorMap.length / 3));
        const i = Math.min(Math.max(idx, 0), entries - 1);
        r = (colorMap[i] ?? 0) >> 8;
        g = (colorMap[entries + i] ?? 0) >> 8;
        b = (colorMap[2 * entries + i] ?? 0) >> 8;
      } else if (photometric === PhotometricInterpretation.Separated && spp >= 4) {
        // CMYK: 0 = no ink. R = (1-C)(1-K), etc. (additive complement).
        const c = byte(at(0)), m = byte(at(1)), yy = byte(at(2)), k = byte(at(3));
        r = Math.round(((255 - c) * (255 - k)) / 255);
        g = Math.round(((255 - m) * (255 - k)) / 255);
        b = Math.round(((255 - yy) * (255 - k)) / 255);
      } else if (photometric === PhotometricInterpretation.YCbCr && spp >= 3) {
        const Y = byte(at(0));
        const cb = byte(at(1)) - 128;
        const cr = byte(at(2)) - 128;
        r = Math.max(0, Math.min(255, Math.round(Y + 1.402 * cr)));
        g = Math.max(0, Math.min(255, Math.round(Y - 0.344136 * cb - 0.714136 * cr)));
        b = Math.max(0, Math.min(255, Math.round(Y + 1.772 * cb)));
      } else if (
        photometric === PhotometricInterpretation.Cielab && spp >= 3
      ) {
        [r, g, b] = labToRgb(at(0), at(1), at(2), bits, format);
      } else if (spp >= 3) {
        r = byte(at(0)); g = byte(at(1)); b = byte(at(2));
        if (spp >= 4 && hasAlphaSample(spp)) a = byte(at(3));
      } else if (spp === 2) {
        // Gray + alpha (second sample is alpha when ExtraSamples says so,
        // which is the only sane reading of a 2-sample grayscale tile).
        let v = byte(at(0));
        if (photometric === PhotometricInterpretation.WhiteIsZero) v = 255 - v;
        r = g = b = v;
        a = byte(at(1));
      } else {
        let v = byte(at(0));
        if (photometric === PhotometricInterpretation.WhiteIsZero) v = 255 - v;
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
