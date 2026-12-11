/**
 * @module core/cog-geo
 *
 * Purpose:
 *   Georeferencing and resolution-selection helpers for COG streaming:
 *   COG bounds in degrees, geographic-extent -> COG-pixel mapping (exact via
 *   ModelPixelScale/ModelTiepoint tags, with a linear fallback), and
 *   overview (pyramid level) selection per requested resolution.
 *
 * Data flow:
 *   `TiffMetadata` (from `cog-decoder.ts: readCogMetadata`)
 *     -> `getCogBounds` / `cogExtentToPixels` / `selectOverview`
 *     -> Cesium providers decide which internal tiles + Range requests to make.
 *
 * Key design decisions / invariants:
 *   - Georeferencing comes from tags 33550 + 33922, interpreted in the COG's
 *     CRS (`metadata.crs`, defaulting to EPSG:4326 degrees): projected COGs
 *     such as Sentinel-2 (UTM metres) work through `getCogLonLatBounds` and
 *     `projectLonLat`. Pixel coordinates follow the TIFF convention: (0, 0)
 *     is the top-left corner, X grows east, Y grows south.
 *   - `selectOverview` picks the coarsest resolution that still meets the
 *     desired width (full resolution = `undefined`).
 *   - Pure math on metadata — no DOM, no CesiumJS, no network.
 */

import { CogOverview, TiffMetadata } from './cog-types';
import { CogCrs, GEOGRAPHIC_WGS84, unprojectToLonLat } from './cog-projection';

/**
 * Choose the COG resolution level best suited for a desired pixel width
 * across the full image extent. Returns `undefined` for full resolution.
 *
 * Rule: consider the candidate resolutions [full width, ...overview widths].
 * Pick the *smallest* candidate that is still >= `desiredWidthPixels`
 * (the coarsest resolution that does not under-sample the request). If no
 * overview qualifies — i.e. the desired width is larger than every
 * overview — full resolution is returned (`undefined`), since it is the
 * only candidate meeting the request.
 *
 * Example (full=1024, overviews=[512, 256]):
 *   desired 1024 -> full (undefined); 800 -> full (undefined);
 *   300 -> 512-wide overview; 100 -> 256-wide overview.
 */
export function selectOverview(
  metadata: TiffMetadata,
  desiredWidthPixels: number,
): CogOverview | undefined {
  const overviews = metadata.overviews;
  if (!overviews || overviews.length === 0) return undefined;
  // `overviews` is ordered largest -> smallest; scan from the smallest
  // upwards and return the first that still meets the desired width.
  for (let i = overviews.length - 1; i >= 0; i--) {
    const overview = overviews[i];
    if (overview && overview.width >= desiredWidthPixels) return overview;
  }
  return undefined;
}

/**
 * Effective CRS of a COG: the GeoKey-derived CRS when present, EPSG:4326
 * otherwise (older/minimal COGs often omit the GeoKey directory).
 */
export function getCogCrs(metadata: TiffMetadata): CogCrs {
  return metadata.crs ?? GEOGRAPHIC_WGS84;
}

/**
 * Native pixel size (native units per pixel, e.g. metres for UTM, degrees
 * for EPSG:4326) of a resolution level: full resolution when `overview` is
 * `undefined`, otherwise scaled by the width ratio between levels.
 * Returns `undefined` without usable georeferencing (tag 33550).
 */
export function nativePixelSizeAtLevel(
  metadata: TiffMetadata,
  overview?: CogOverview,
): { x: number; y: number } | undefined {
  if (!metadata.pixelScale || metadata.pixelScale.x <= 0) return undefined;
  const effWidth = overview?.width ?? metadata.width;
  const effHeight = overview?.height ?? metadata.height;
  if (effWidth <= 0 || effHeight <= 0) return undefined;
  return {
    x: (metadata.pixelScale.x * metadata.width) / effWidth,
    y: (metadata.pixelScale.y * metadata.height) / effHeight,
  };
}

/**
 * Choose the coarsest overview whose native pixel size is still <= the
 * requested native pixel size (e.g. the Cesium tile's ground resolution in
 * metres), or full resolution (`undefined`) when even the full-resolution
 * pixel is coarser than requested. Units-agnostic: native units per pixel.
 */
export function selectOverviewByNativePixelSize(
  metadata: TiffMetadata,
  targetPixelSize: number,
): CogOverview | undefined {
  const overviews = metadata.overviews;
  if (!overviews || overviews.length === 0 || !(targetPixelSize > 0)) return undefined;
  // Overviews are ordered largest -> smallest (finest -> coarsest pixel).
  // Scan from the coarsest and keep the first that meets the target.
  for (let i = overviews.length - 1; i >= 0; i--) {
    const overview = overviews[i];
    if (!overview) continue;
    const size = nativePixelSizeAtLevel(metadata, overview);
    if (size && size.x <= targetPixelSize) return overview;
  }
  return undefined;
}

/**
 * Longitude/latitude bounds (degrees) of a COG, for any supported CRS.
 * Geographic COGs return `getCogBounds` directly; projected COGs are
 * unprojected by sampling points along the native edges (the coverage is a
 * rotated rectangle in lon/lat, so corners alone would under-estimate it).
 * Returns `undefined` without georeferencing.
 */
export function getCogLonLatBounds(
  metadata: TiffMetadata,
): { west: number; south: number; east: number; north: number } | undefined {
  const native = getCogBounds(metadata);
  if (!native) return undefined;
  const crs = getCogCrs(metadata);
  if (crs.kind === 'geographic') return native;
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const top = unprojectToLonLat(crs, native.west + (native.east - native.west) * t, native.north);
    const bottom = unprojectToLonLat(crs, native.west + (native.east - native.west) * t, native.south);
    const left = unprojectToLonLat(crs, native.west, native.north - (native.north - native.south) * t);
    const right = unprojectToLonLat(crs, native.east, native.north - (native.north - native.south) * t);
    for (const p of [top, bottom, left, right]) {
      west = Math.min(west, p.lon);
      east = Math.max(east, p.lon);
      south = Math.min(south, p.lat);
      north = Math.max(north, p.lat);
    }
  }
  return { west, south, east, north };
}

/**
 * Bounds of a georeferenced COG in its **native** CRS units (degrees for
 * EPSG:4326, metres for UTM): derived from `origin` (top-left corner) and
 * `pixelScale`. For longitude/latitude bounds of projected COGs use
 * `getCogLonLatBounds` instead. Returns `undefined` when the COG has no
 * usable georeferencing tags (33550/33922).
 */
export function getCogBounds(
  metadata: TiffMetadata,
): { west: number; south: number; east: number; north: number } | undefined {
  if (!metadata.origin || !metadata.pixelScale) return undefined;
  return {
    west: metadata.origin.lon,
    north: metadata.origin.lat,
    east: metadata.origin.lon + metadata.pixelScale.x * metadata.width,
    south: metadata.origin.lat - metadata.pixelScale.y * metadata.height,
  };
}

/**
 * Convert a geographic extent (degrees) into COG pixel coordinates for the
 * resolution level of size `imgWidth` × `imgHeight` (full image or an
 * overview). Pixel coordinates follow the TIFF convention: (0, 0) is the
 * top-left corner, X grows east, Y grows south; fractional values address
 * pixel corners, so pixel centres are at integer + 0.5.
 *
 * Preferred path uses the exact georeferencing (ModelPixelScale 33550 +
 * ModelTiepoint 33922). Fallback linearly maps over `fallbackRectangle`
 * (or the COG bounds / whole world when georeferencing is absent).
 */
export function cogExtentToPixels(
  metadata: TiffMetadata,
  extent: { west: number; south: number; east: number; north: number },
  imgWidth: number,
  imgHeight: number,
  fallbackRectangle?: { west: number; south: number; east: number; north: number },
): { minX: number; minY: number; maxX: number; maxY: number } {
  if (metadata.origin && metadata.pixelScale && metadata.pixelScale.x > 0) {
    const scaleX = metadata.width / imgWidth;
    const scaleY = metadata.height / imgHeight;
    const px = metadata.pixelScale.x * scaleX; // degrees per pixel at this level
    const py = metadata.pixelScale.y * scaleY;
    return {
      minX: (extent.west - metadata.origin.lon) / px,
      maxX: (extent.east - metadata.origin.lon) / px,
      minY: (metadata.origin.lat - extent.north) / py,
      maxY: (metadata.origin.lat - extent.south) / py,
    };
  }

  const rect = fallbackRectangle ?? getCogBounds(metadata) ?? {
    west: -180,
    south: -90,
    east: 180,
    north: 90,
  };
  const clampedWest = Math.max(extent.west, rect.west);
  const clampedSouth = Math.max(extent.south, rect.south);
  const clampedEast = Math.min(extent.east, rect.east);
  const clampedNorth = Math.min(extent.north, rect.north);
  return {
    minX: ((clampedWest - rect.west) / (rect.east - rect.west)) * imgWidth,
    maxX: ((clampedEast - rect.west) / (rect.east - rect.west)) * imgWidth,
    minY: ((rect.north - clampedNorth) / (rect.north - rect.south)) * imgHeight,
    maxY: ((rect.north - clampedSouth) / (rect.north - rect.south)) * imgHeight,
  };
}

/**
 * Inward epsilon (degrees, ~1.1 cm) applied to every edge of a Cesium
 * coverage rectangle. CesiumJS crashes in
 * `ImageryLayer._createTileImagerySkeletons` when a provider edge lies
 * *exactly* on a terrain tile boundary (classic case: an EPSG:4326 COG
 * starting at latitude 0 — the equator is always a GeographicTilingScheme
 * tile boundary): for the terrain tile on the other side, Cesium clamps
 * the imagery rectangle to a degenerate line, the subsequent
 * `Rectangle.intersection` returns `undefined`, and
 * `WebMercatorTilingScheme.rectangleToNativeRectangle(undefined)` throws
 * `Cannot read properties of undefined (reading 'west')`, halting
 * rendering. Counterexample: `test_webp.tif` spans lon 0..64 / lat 0..64
 * and crashed the demo viewer exactly this way. Insetting each edge by
 * a negligible epsilon keeps every clamped intersection one tile-row /
 * one tile-column inside the provider extent, so intersections stay
 * non-degenerate. Pixel mapping uses the exact COG bounds, so no
 * imagery is lost beyond this ~1 cm rim.
 */
export const RECTANGLE_EDGE_EPSILON_DEGREES = 1e-7;

/**
 * Return `bounds` shrunk inward by {@link RECTANGLE_EDGE_EPSILON_DEGREES}
 * on each side (less for tiny extents, capped at a quarter of the smaller
 * dimension so the rectangle never inverts).
 *
 * @param bounds — west/south/east/north in degrees.
 * @returns the inset bounds, same units.
 */
export function insetBoundsDegrees(bounds: {
  west: number;
  south: number;
  east: number;
  north: number;
}): { west: number; south: number; east: number; north: number } {
  const width = bounds.east - bounds.west;
  const height = bounds.north - bounds.south;
  const epsX = width > 0 ? Math.min(RECTANGLE_EDGE_EPSILON_DEGREES, width / 4) : 0;
  const epsY = height > 0 ? Math.min(RECTANGLE_EDGE_EPSILON_DEGREES, height / 4) : 0;
  return {
    west: bounds.west + epsX,
    south: bounds.south + epsY,
    east: bounds.east - epsX,
    north: bounds.north - epsY,
  };
}
