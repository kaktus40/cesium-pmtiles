/**
 * @module core/cog-projection
 *
 * Purpose:
 *   Coordinate reference system (CRS) support for COG streaming: parsing the
 *   GeoTIFF GeoKey directory (tag 34735) written by GDAL, and the math to
 *   convert between longitude/latitude (degrees, WGS84) and the COG's native
 *   projected coordinates (usually metres).
 *
 * Data flow:
 *   `readCogMetadata` (cog-decoder.ts) reads tags 34735/34736
 *     -> `crsFromGeoKeys` builds a `CogCrs`
 *     -> `projectLonLat` / `unprojectToLonLat` let Cesium providers map
 *        WebMercator tile pixels onto COG pixels for projected COGs such as
 *        Sentinel-2 L2A tiles (EPSG:32631 = UTM zone 31N).
 *
 * Key design decisions / invariants:
 *   - Supported projected CRS: UTM (EPSG:32601-32660 north, 32701-32760
 *     south), WebMercator (EPSG:3857) and transverse Mercator described by
 *     explicit GeoKeys (projection code 1). Anything else yields
 *     kind 'unsupported' so providers fail with a clear error instead of
 *     silently misplacing imagery.
 *   - Transverse Mercator uses the EPSG Guidance Note 7-2 series expansions
 *     (Snyder formulations), accurate to millimetres within a UTM zone
 *     (within ~3 degrees of the central meridian).
 *   - The ellipsoid defaults to WGS84; GeoKeys 2056 (semi-major axis) and
 *     2058 (inverse flattening) override it when present.
 *   - Pure TypeScript math — no DOM, no CesiumJS, no network.
 */

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** WGS84 ellipsoid semi-major axis in metres. */
const WGS84_A = 6378137;
/** WGS84 inverse flattening. */
const WGS84_INV_F = 298.257223563;

const EPSG_WEB_MERCATOR = 3857;

/** How a COG's native coordinates relate to longitude/latitude. */
export type CogCrsKind =
  | 'geographic' // native units are degrees (EPSG:4326 & friends)
  | 'transverse-mercator' // projected metres via a TM projection (UTM etc.)
  | 'web-mercator' // EPSG:3857 spherical Mercator metres
  | 'unsupported'; // projected CRS we cannot convert — providers must reject

/**
 * Coordinate reference system of a COG, resolved from its GeoKey directory.
 * For transverse Mercator the natural-origin parameters follow EPSG method
 * 9807: `x = falseEasting + k0 * ...`, `y = falseNorthing + k0 * ...`.
 */
export interface CogCrs {
  /** Conversion family used by `projectLonLat` / `unprojectToLonLat`. */
  kind: CogCrsKind;
  /** EPSG code when the GeoKeys name a registered CRS (e.g. 32631). */
  epsg?: number;
  /** Ellipsoid semi-major axis in metres (WGS84 by default). */
  semiMajorAxis: number;
  /** Ellipsoid inverse flattening (WGS84 by default). */
  inverseFlattening: number;
  /** Central meridian in degrees (transverse Mercator), 0 otherwise. */
  centralMeridianDeg: number;
  /** Latitude of natural origin in degrees (transverse Mercator). */
  latitudeOfOriginDeg: number;
  /** Scale factor at the natural origin, k0 (transverse Mercator). */
  scaleFactor: number;
  /** False easting in metres (transverse Mercator / WebMercator cone). */
  falseEasting: number;
  /** False northing in metres (transverse Mercator). */
  falseNorthing: number;
}

/** Plain WGS84 geographic CRS — the default when a COG has no GeoKeys. */
export const GEOGRAPHIC_WGS84: CogCrs = {
  kind: 'geographic',
  epsg: 4326,
  semiMajorAxis: WGS84_A,
  inverseFlattening: WGS84_INV_F,
  centralMeridianDeg: 0,
  latitudeOfOriginDeg: 0,
  scaleFactor: 1,
  falseEasting: 0,
  falseNorthing: 0,
};

/**
 * Build the transverse Mercator CRS for a UTM zone.
 *
 * @param epsg — 32601..32660 (north) or 32701..32760 (south).
 * @returns the UTM CRS, or `undefined` when `epsg` is not a UTM code.
 */
export function utmCrsFromEpsg(epsg: number): CogCrs | undefined {
  let zone: number;
  let south: boolean;
  if (epsg >= 32601 && epsg <= 32660) {
    zone = epsg - 32600;
    south = false;
  } else if (epsg >= 32701 && epsg <= 32760) {
    zone = epsg - 32700;
    south = true;
  } else {
    return undefined;
  }
  return {
    kind: 'transverse-mercator',
    epsg,
    semiMajorAxis: WGS84_A,
    inverseFlattening: WGS84_INV_F,
    centralMeridianDeg: zone * 6 - 183,
    latitudeOfOriginDeg: 0,
    scaleFactor: 0.9996,
    falseEasting: 500000,
    falseNorthing: south ? 10000000 : 0,
  };
}

/**
 * Parse a GeoTIFF GeoKey directory into a `CogCrs`.
 *
 * The directory (tag 34735, SHORT values) starts with a 4-value header
 * `[keyDirectoryVersion, revision, minor, numberOfKeys]`, followed by one
 * 4-value quadruple per key: `[keyId, location, count, valueOffset]`.
 * Location 0 means the value is the offset field itself; location 34736
 * means values (doubles) live in `doubles` at index `valueOffset`;
 * location 34737 references ASCII parameters (ignored here).
 *
 * @param directory — tag 34735 SHORT values.
 * @param doubles — tag 34736 DOUBLE values (may be empty when absent).
 * @returns the CRS, or `undefined` when the directory is empty/truncated.
 */
export function crsFromGeoKeys(directory: number[], doubles: number[]): CogCrs | undefined {
  if (directory.length < 4) return undefined;
  const numberOfKeys = directory[3] ?? 0;
  const values = new Map<number, number>();
  for (let i = 0; i < numberOfKeys; i++) {
    const base = 4 + i * 4;
    if (base + 3 >= directory.length) break;
    const keyId = directory[base] ?? 0;
    const location = directory[base + 1] ?? 0;
    const valueOffset = directory[base + 3] ?? 0;
    if (location === 0) {
      values.set(keyId, valueOffset);
    } else if (location === 34736) {
      const v = doubles[valueOffset];
      if (v !== undefined) values.set(keyId, v);
    }
    // location 34737 (ASCII citation strings) carries no numeric CRS data.
  }
  if (values.size === 0) return undefined;

  const semiMajorAxis = values.get(2056) ?? WGS84_A;
  const inverseFlattening = values.get(2058) ?? WGS84_INV_F;
  const modelType = values.get(1024); // 1 = projected, 2 = geographic
  const geographicEpsg = values.get(2048);
  const projectedEpsg = values.get(3072);

  // Geographic CRS (degrees). Angular units key 2054 = 9102 means degrees.
  if (modelType === 2 || (modelType === undefined && geographicEpsg !== undefined)) {
    return {
      ...GEOGRAPHIC_WGS84,
      ...(geographicEpsg !== undefined ? { epsg: geographicEpsg } : {}),
      semiMajorAxis,
      inverseFlattening,
    };
  }

  if (projectedEpsg !== undefined) {
    const utm = utmCrsFromEpsg(projectedEpsg);
    if (utm) return { ...utm, semiMajorAxis, inverseFlattening };
    if (projectedEpsg === EPSG_WEB_MERCATOR) {
      return {
        kind: 'web-mercator',
        epsg: projectedEpsg,
        semiMajorAxis,
        inverseFlattening: 0,
        centralMeridianDeg: 0,
        latitudeOfOriginDeg: 0,
        scaleFactor: 1,
        falseEasting: 0,
        falseNorthing: 0,
      };
    }
  }

  // Explicit transverse Mercator parameters (projection GeoKey 3074 = 1,
  // CT_TransverseMercator): natural origin longitude (3079), latitude (3080),
  // false easting (3081), false northing (3082), scale at origin (3091).
  if (values.get(3074) === 1 || projectedEpsg === 32767) {
    return {
      kind: 'transverse-mercator',
      ...(projectedEpsg !== undefined && projectedEpsg !== 32767
        ? { epsg: projectedEpsg }
        : {}),
      semiMajorAxis,
      inverseFlattening,
      centralMeridianDeg: values.get(3079) ?? 0,
      latitudeOfOriginDeg: values.get(3080) ?? 0,
      scaleFactor: values.get(3091) ?? 1,
      falseEasting: values.get(3081) ?? 0,
      falseNorthing: values.get(3082) ?? 0,
    };
  }

  // A projected CRS we cannot express: report it honestly so callers throw a
  // clear "unsupported CRS" error instead of treating metres as degrees.
  return {
    kind: 'unsupported',
    ...(projectedEpsg !== undefined ? { epsg: projectedEpsg } : {}),
    semiMajorAxis,
    inverseFlattening,
    centralMeridianDeg: 0,
    latitudeOfOriginDeg: 0,
    scaleFactor: 1,
    falseEasting: 0,
    falseNorthing: 0,
  };
}

/** Meridian arc length (metres) from the equator to latitude `phiRad`. */
function meridianArc(a: number, e2: number, phiRad: number): number {
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  return (
    a *
    ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phiRad -
      ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phiRad) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phiRad) -
      ((35 * e6) / 3072) * Math.sin(6 * phiRad))
  );
}

/**
 * Forward transverse Mercator: longitude/latitude (degrees) -> projected
 * metres, using the EPSG Guidance Note 7-2 series (accurate within a zone).
 */
function transverseMercatorForward(
  crs: CogCrs,
  lonDeg: number,
  latDeg: number,
): { x: number; y: number } {
  const a = crs.semiMajorAxis;
  const f = 1 / crs.inverseFlattening;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const phi = latDeg * DEG2RAD;
  const dLambda = (lonDeg - crs.centralMeridianDeg) * DEG2RAD;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const tanPhi = Math.tan(phi);
  const n = a / Math.sqrt(1 - e2 * sinPhi * sinPhi);
  const t = tanPhi * tanPhi;
  const c = ep2 * cosPhi * cosPhi;
  const bigA = dLambda * cosPhi;
  const m = meridianArc(a, e2, phi);
  const m0 = meridianArc(a, e2, crs.latitudeOfOriginDeg * DEG2RAD);
  const a2 = bigA * bigA;
  const x =
    crs.falseEasting +
    crs.scaleFactor *
      n *
      (bigA +
        ((1 - t + c) * bigA * a2) / 6 +
        ((5 - 18 * t + t * t + 72 * c - 58 * ep2) * bigA * a2 * a2) / 120);
  const y =
    crs.falseNorthing +
    crs.scaleFactor *
      (m -
        m0 +
        n *
          tanPhi *
          (a2 / 2 +
            ((5 - t + 9 * c + 4 * c * c) * a2 * a2) / 24 +
            ((61 - 58 * t + t * t + 600 * c - 330 * ep2) * a2 * a2 * a2) / 720));
  return { x, y };
}

/**
 * Inverse transverse Mercator: projected metres -> longitude/latitude
 * (degrees), via the footpoint latitude series (EPSG Guidance Note 7-2).
 */
function transverseMercatorInverse(
  crs: CogCrs,
  x: number,
  y: number,
): { lon: number; lat: number } {
  const a = crs.semiMajorAxis;
  const f = 1 / crs.inverseFlattening;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const m0 = meridianArc(a, e2, crs.latitudeOfOriginDeg * DEG2RAD);
  const m = m0 + (y - crs.falseNorthing) / crs.scaleFactor;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  const mu = m / (a * (1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const sin1 = Math.sin(phi1);
  const cos1 = Math.cos(phi1);
  const tan1 = Math.tan(phi1);
  const c1 = ep2 * cos1 * cos1;
  const t1 = tan1 * tan1;
  const n1 = a / Math.sqrt(1 - e2 * sin1 * sin1);
  const r1 = (a * (1 - e2)) / ((1 - e2 * sin1 * sin1) ** 1.5);
  const d = (x - crs.falseEasting) / (n1 * crs.scaleFactor);
  const d2 = d * d;
  const phi =
    phi1 -
    ((n1 * tan1) / r1) *
      (d2 / 2 -
        ((5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * ep2) * d2 * d2) / 24 +
        ((61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * ep2 - 3 * c1 * c1) *
          d2 *
          d2 *
          d2) /
          720);
  const lambda =
    crs.centralMeridianDeg * DEG2RAD +
    (d -
      ((1 + 2 * t1 + c1) * d * d2) / 6 +
      ((5 - 2 * c1 + 28 * t1 - 8 * c1 * c1 + 8 * ep2 + 24 * t1 * t1) *
        d *
        d2 *
        d2) /
        120) /
      cos1;
  return { lon: lambda * RAD2DEG, lat: phi * RAD2DEG };
}

/**
 * Convert longitude/latitude (degrees) to the COG's native coordinates:
 * degrees for a geographic CRS, metres for a projected one.
 *
 * @throws when the CRS kind is 'unsupported'.
 */
export function projectLonLat(
  crs: CogCrs,
  lonDeg: number,
  latDeg: number,
): { x: number; y: number } {
  switch (crs.kind) {
    case 'geographic':
      return { x: lonDeg, y: latDeg };
    case 'transverse-mercator':
      return transverseMercatorForward(crs, lonDeg, latDeg);
    case 'web-mercator': {
      const phi = Math.max(-85.05112878, Math.min(85.05112878, latDeg)) * DEG2RAD;
      return {
        x: crs.semiMajorAxis * lonDeg * DEG2RAD,
        y: crs.semiMajorAxis * Math.log(Math.tan(Math.PI / 4 + phi / 2)),
      };
    }
    default:
      throw new Error(
        `Unsupported COG coordinate reference system` +
          (crs.epsg !== undefined ? ` (EPSG:${crs.epsg})` : '') +
          ': only EPSG:4326, UTM (EPSG:326xx/327xx), EPSG:3857 and explicit ' +
          'transverse Mercator GeoKeys are supported.',
      );
  }
}

/**
 * Convert the COG's native coordinates back to longitude/latitude (degrees).
 *
 * @throws when the CRS kind is 'unsupported'.
 */
export function unprojectToLonLat(
  crs: CogCrs,
  x: number,
  y: number,
): { lon: number; lat: number } {
  switch (crs.kind) {
    case 'geographic':
      return { lon: x, lat: y };
    case 'transverse-mercator':
      return transverseMercatorInverse(crs, x, y);
    case 'web-mercator':
      return {
        lon: (x / crs.semiMajorAxis) * RAD2DEG,
        lat: (2 * Math.atan(Math.exp(y / crs.semiMajorAxis)) - Math.PI / 2) * RAD2DEG,
      };
    default:
      throw new Error(
        `Unsupported COG coordinate reference system` +
          (crs.epsg !== undefined ? ` (EPSG:${crs.epsg})` : '') +
          ': only EPSG:4326, UTM (EPSG:326xx/327xx), EPSG:3857 and explicit ' +
          'transverse Mercator GeoKeys are supported.',
      );
  }
}
