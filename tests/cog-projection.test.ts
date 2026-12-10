/**
 * Unit tests for COG projection math (cog-projection.ts) and resampling
 * helpers (cog-resample.ts). Reference values were produced by GDAL/PROJ
 * (osr CoordinateTransformation EPSG:4326 -> EPSG:32631) so the transverse
 * Mercator series is checked against an independent implementation, not
 * against itself. No network or GDAL required at test time.
 */
import { describe, expect, it } from 'vitest';
import {
  CogCrs,
  crsFromGeoKeys,
  projectLonLat,
  unprojectToLonLat,
  utmCrsFromEpsg,
} from '../src/core/cog-projection';
import { bilinearSample, sampleToByte } from '../src/core/cog-resample';

const utm31n = utmCrsFromEpsg(32631) as CogCrs;

describe('transverse Mercator (UTM 31N) against GDAL/PROJ references', () => {
  it('projects (2.35E, 48.85N) to the PROJ easting/northing', () => {
    const { x, y } = projectLonLat(utm31n, 2.35, 48.85);
    expect(x).toBeCloseTo(452314.89, 0); // within 0.5 m of PROJ
    expect(y).toBeCloseTo(5410984.89, 0);
  });

  it('projects a point on the central meridian to false easting 500000', () => {
    const { x, y } = projectLonLat(utm31n, 3.0, 48.0);
    expect(x).toBeCloseTo(500000, 3);
    expect(y).toBeCloseTo(5316300.22, 0);
  });

  it('round-trips lon/lat -> UTM -> lon/lat to sub-millimetre precision', () => {
    for (const [lon, lat] of [
      [2.35, 48.85],
      [0.5, 45.0],
      [5.9, 43.5],
      [3.0, 0.0],
    ] as const) {
      const projected = projectLonLat(utm31n, lon, lat);
      const back = unprojectToLonLat(utm31n, projected.x, projected.y);
      expect(back.lon).toBeCloseTo(lon, 7);
      expect(back.lat).toBeCloseTo(lat, 7);
    }
  });

  it('handles the southern hemisphere false northing', () => {
    const utm33s = utmCrsFromEpsg(32733) as CogCrs;
    expect(utm33s.centralMeridianDeg).toBe(15);
    expect(utm33s.falseNorthing).toBe(10000000);
    const projected = projectLonLat(utm33s, 15, -30);
    const back = unprojectToLonLat(utm33s, projected.x, projected.y);
    expect(back.lon).toBeCloseTo(15, 7);
    expect(back.lat).toBeCloseTo(-30, 7);
    expect(utmCrsFromEpsg(4326)).toBeUndefined();
  });
});

describe('GeoKey directory parsing', () => {
  it('resolves a projected EPSG code (3072) to the UTM preset', () => {
    const directory = [
      1, 1, 0, 3,
      1024, 0, 1, 1, // GTModelType = projected
      2054, 0, 1, 9102, // angular units = degree
      3072, 0, 1, 32631, // ProjectedCSType = UTM 31N
    ];
    const crs = crsFromGeoKeys(directory, []);
    expect(crs?.kind).toBe('transverse-mercator');
    expect(crs?.epsg).toBe(32631);
    expect(crs?.centralMeridianDeg).toBe(3);
  });

  it('resolves a geographic EPSG code (2048)', () => {
    const directory = [
      1, 1, 0, 2,
      1024, 0, 1, 2, // geographic
      2048, 0, 1, 4326,
    ];
    const crs = crsFromGeoKeys(directory, []);
    expect(crs?.kind).toBe('geographic');
    expect(crs?.epsg).toBe(4326);
  });

  it('builds transverse Mercator from explicit double parameters (location 34736)', () => {
    const directory = [
      1, 1, 0, 4,
      3072, 0, 1, 32767, // user-defined projected CRS
      3074, 0, 1, 1, // CT_TransverseMercator
      3079, 34736, 1, 0, // natural origin longitude = doubles[0]
      3091, 34736, 1, 1, // scale factor = doubles[1]
    ];
    const crs = crsFromGeoKeys(directory, [7.5, 0.9999]);
    expect(crs?.kind).toBe('transverse-mercator');
    expect(crs?.centralMeridianDeg).toBe(7.5);
    expect(crs?.scaleFactor).toBe(0.9999);
  });

  it('reports unknown projected CRS (e.g. Lambert EPSG:2154) as unsupported', () => {
    const directory = [
      1, 1, 0, 2,
      1024, 0, 1, 1,
      3072, 0, 1, 2154,
    ];
    const crs = crsFromGeoKeys(directory, []);
    expect(crs?.kind).toBe('unsupported');
    expect(crs?.epsg).toBe(2154);
    expect(() => projectLonLat(crs as CogCrs, 2, 48)).toThrow(/unsupported/i);
  });

  it('returns undefined for an empty directory', () => {
    expect(crsFromGeoKeys([], [])).toBeUndefined();
    expect(crsFromGeoKeys([1, 1, 0, 0], [])).toBeUndefined();
  });
});

describe('WebMercator conversion', () => {
  it('round-trips lon/lat through EPSG:3857 metres', () => {
    const directory = [
      1, 1, 0, 2,
      1024, 0, 1, 1,
      3072, 0, 1, 3857,
    ];
    const crs = crsFromGeoKeys(directory, []) as CogCrs;
    expect(crs.kind).toBe('web-mercator');
    const p = projectLonLat(crs, 2.35, 48.85);
    const back = unprojectToLonLat(crs, p.x, p.y);
    expect(back.lon).toBeCloseTo(2.35, 9);
    expect(back.lat).toBeCloseTo(48.85, 9);
  });
});

describe('resampling helpers', () => {
  it('bilinearSample interpolates the centre of a 2x2 grid', () => {
    const grid = [0, 100, 200, 300];
    expect(bilinearSample(grid, 2, 2, 0.5, 0.5)).toBe(150);
    expect(bilinearSample(grid, 2, 2, 0, 0)).toBe(0);
    expect(bilinearSample(grid, 2, 2, 1, 1)).toBe(300);
    expect(bilinearSample(grid, 2, 2, 0.25, 0)).toBe(25);
  });

  it('bilinearSample clamps coordinates to the grid edge', () => {
    const grid = [0, 100, 200, 300];
    expect(bilinearSample(grid, 2, 2, -5, 99)).toBe(200);
    expect(bilinearSample(grid, 2, 2, 99, -5)).toBe(100);
  });

  it('sampleToByte passes 8-bit through and stretches 16-bit with clamping', () => {
    expect(sampleToByte(77, 8, 65535)).toBe(77);
    expect(sampleToByte(1500, 16, 3000)).toBe(128); // 1500/3000*255 = 127.5
    expect(sampleToByte(9999, 16, 3000)).toBe(255); // clamped
    expect(sampleToByte(32768, 16, 65535)).toBe(128); // full range
    expect(sampleToByte(0, 16, 3000)).toBe(0);
  });
});
