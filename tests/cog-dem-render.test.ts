/**
 * Unit tests for on-the-fly single-band DEM visualization (`colormap` and
 * `hillshade` modes in `composeRasterTile` / `CogImageryProvider`).
 */
import { describe, expect, it } from 'vitest';
import {
  composeRasterTile,
  PhotometricInterpretation,
  PreparedRasterSource,
  SampleFormat,
  TiffMetadata,
} from '../src/core';

function makeDemSource(heights: Float32Array, width: number, height: number): PreparedRasterSource {
  const metadata: TiffMetadata = {
    width,
    height,
    bitsPerSample: [32],
    samplesPerPixel: 1,
    compression: 1,
    photometric: PhotometricInterpretation.BlackIsZero,
    planarConfiguration: 1,
    sampleFormat: [SampleFormat.Float],
    predictor: 1,
    noDataValue: -9999,
    statisticsMin: 0,
    statisticsMax: 1000,
    tileWidth: width,
    tileLength: height,
    tileOffsets: [0],
    tileByteCounts: [heights.byteLength],
    layout: 'tiled',
    littleEndian: true,
    isBigTiff: false,
    pixelScale: { x: 10, y: 10, z: 0 },
    origin: { lon: 0, lat: height * 10 },
  };

  const tiles = new Map();
  tiles.set(0, {
    width,
    height,
    samplesPerPixel: 1,
    bitsPerSample: 32,
    sampleFormat: SampleFormat.Float,
    data: heights,
  });

  return {
    url: 'https://cdn.example/dem.cog.tif',
    metadata,
    effWidth: width,
    effHeight: height,
    effTileW: width,
    effTileL: height,
    originX: 0,
    originY: height * 10,
    pixelSizeX: 10,
    pixelSizeY: 10,
    tiles,
  };
}

describe('DEM colormap and hillshade rendering', () => {
  it('renders colormap using GDAL_METADATA statisticsMin/Max and leaves nodata transparent', () => {
    // 4x1 strip: [0m, 500m, 1000m, -9999(nodata)]
    const source = makeDemSource(new Float32Array([0, 500, 1000, -9999]), 4, 1);
    const nativeCoords = new Float32Array([
      5, 5,
      15, 5,
      25, 5,
      35, 5,
    ]);

    const gray = composeRasterTile({
      sources: [source],
      mode: 'single',
      nativeCoords,
      outputWidth: 4,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'colormap', palette: 'grayscale' },
    });

    expect(gray[0]).toBe(0);
    expect(gray[3]).toBe(255);
    expect(gray[4]).toBe(128);
    expect(gray[8]).toBe(255);
    expect(gray[15]).toBe(0); // nodata pixel is transparent

    const terrain = composeRasterTile({
      sources: [source],
      mode: 'single',
      nativeCoords,
      outputWidth: 4,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'colormap', palette: 'terrain' },
    });
    // Low elevation is greenish (G > R), peak is near white.
    expect(terrain[1]!).toBeGreaterThan(terrain[0]!);
    expect(terrain[8]!).toBeGreaterThan(240);
    expect(terrain[15]).toBe(0);
  });

  it('computes directional Lambertian hillshade on sloped terrain', () => {
    // 3x3 slope rising from west (x=0) to east (x=2):
    // NW sun (azimuth 315, altitude 45) illuminates west-facing slopes brighter than east-facing slopes.
    const risingEast = new Float32Array([
      0, 50, 100,
      0, 50, 100,
      0, 50, 100,
    ]);
    const risingWest = new Float32Array([
      100, 50, 0,
      100, 50, 0,
      100, 50, 0,
    ]);
    const centerCoord = new Float32Array([15, 15]);

    const shadeFacingWest = composeRasterTile({
      sources: [makeDemSource(risingEast, 3, 3)],
      mode: 'single',
      nativeCoords: centerCoord,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'hillshade', azimuthDeg: 315, altitudeDeg: 45 },
    });

    const shadeFacingEast = composeRasterTile({
      sources: [makeDemSource(risingWest, 3, 3)],
      mode: 'single',
      nativeCoords: centerCoord,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'hillshade', azimuthDeg: 315, altitudeDeg: 45 },
    });

    expect(shadeFacingWest[3]).toBe(255);
    expect(shadeFacingEast[3]).toBe(255);
    expect(shadeFacingWest[0]!).toBeGreaterThan(shadeFacingEast[0]!);
  });

  it('computes two-band normalized spectral index (NDVI) in bandMath mode', () => {
    // High NIR (0.8) + low Red (0.1) -> NDVI = 0.7 / 0.9 = +0.777 (green)
    // Low NIR (0.1) + high Red (0.8) -> NDVI = -0.7 / 0.9 = -0.777 (brown/red)
    const nir = new Float32Array([0.8, 0.1, 0.8, 0.1]);
    const red = new Float32Array([0.1, 0.8, 0.1, 0.8]);
    const coords = new Float32Array([5, 15, 15, 15]);

    const rgba = composeRasterTile({
      sources: [makeDemSource(nir, 2, 2), makeDemSource(red, 2, 2)],
      mode: 'bands',
      nativeCoords: coords,
      outputWidth: 2,
      outputHeight: 1,
      uint16StretchMax: 65535,
      bandMath: { preset: 'ndvi', palette: 'ndvi' },
    });

    // Pixel 0 (high NDVI -> green dominant: G > R)
    expect(rgba[3]).toBe(255);
    expect(rgba[1]!).toBeGreaterThan(rgba[0]!);
    // Pixel 1 (negative NDVI -> red/brown dominant: R > G)
    expect(rgba[7]).toBe(255);
    expect(rgba[4]!).toBeGreaterThan(rgba[5]!);
  });

  it('renders slope, aspect, and transparent contour lines from DEM gradients', () => {
    // 3x3 ramp rising sharply eastward: [0, 50, 100] per 10m pixel
    const ramp = new Float32Array([
      0, 50, 100,
      0, 50, 100,
      0, 50, 100,
    ]);
    const flat = new Float32Array(9).fill(100);
    const center = new Float32Array([15, 15]);

    const slopeSteep = composeRasterTile({
      sources: [makeDemSource(ramp, 3, 3)],
      mode: 'single',
      nativeCoords: center,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'slope', palette: 'grayscale', minSlopeDeg: 0, maxSlopeDeg: 90 },
    });
    const slopeFlat = composeRasterTile({
      sources: [makeDemSource(flat, 3, 3)],
      mode: 'single',
      nativeCoords: center,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'slope', palette: 'grayscale', minSlopeDeg: 0, maxSlopeDeg: 90 },
    });
    expect(slopeFlat[0]).toBe(0);
    expect(slopeSteep[0]!).toBeGreaterThan(150);

    const aspectFlat = composeRasterTile({
      sources: [makeDemSource(flat, 3, 3)],
      mode: 'single',
      nativeCoords: center,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'aspect' },
    });
    expect(aspectFlat[0]).toBe(128);
    expect(aspectFlat[3]).toBe(255);

    const contourHit = composeRasterTile({
      sources: [makeDemSource(ramp, 3, 3)],
      mode: 'single',
      nativeCoords: center,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'contour', intervalMeters: 50, majorEvery: 1 },
    });
    const contourMiss = composeRasterTile({
      sources: [makeDemSource(flat, 3, 3)],
      mode: 'single',
      nativeCoords: center,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 65535,
      demRender: { mode: 'contour', intervalMeters: 50 },
    });
    expect(contourHit[3]).toBe(255);
    expect(contourMiss[3]).toBe(0);
  });
});
