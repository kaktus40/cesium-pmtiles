import { n as RangeFetcher } from './range-fetcher-DmUYYOkR.js';

/**
 * Zero-dependency FlatGeobuf (`.fgb`) HTTP Range reader with packed Hilbert
 * R-tree spatial index traversal.
 *
 * Role in the data flow: fetches the `.fgb` magic bytes + FlatBuffer header
 * via `RangeFetcher` (automatically benefiting from `OpfsRangeCache` and
 * `RangeAuthOptions`), walks only the intersecting 40-byte R-tree nodes for
 * a `(west, south, east, north)` bounding box, and decodes the matching
 * FlatBuffer feature records into GeoJSON-like objects.
 *
 * Design invariants:
 * - Pure TypeScript, zero external dependencies, zero CesiumJS imports.
 * - Supports FlatGeobuf v3 (`fgb\x03fgb\x00` / `fgb\x03fgb\x01`) Point,
 *   LineString, Polygon, MultiPoint, MultiLineString, and MultiPolygon.
 */

/** FlatGeobuf geometry type codes (per FlatGeobuf spec). */
declare const enum FgbGeometryType {
    Unknown = 0,
    Point = 1,
    LineString = 2,
    Polygon = 3,
    MultiPoint = 4,
    MultiLineString = 5,
    MultiPolygon = 6
}
/** Column metadata from a FlatGeobuf header. */
interface FgbColumn {
    name: string;
    type: number;
}
/** Decoded FlatGeobuf file header + byte offsets for R-tree and features. */
interface FgbHeader {
    name?: string;
    geometryType: FgbGeometryType;
    featuresCount: number;
    indexNodeSize: number;
    columns: FgbColumn[];
    indexOffset: bigint;
    featuresOffset: bigint;
}
/** GeoJSON-compatible feature decoded from a FlatGeobuf record. */
interface FgbFeature {
    type: 'Feature';
    geometry: {
        type: 'Point' | 'LineString' | 'Polygon' | 'MultiPoint' | 'MultiLineString' | 'MultiPolygon';
        coordinates: unknown;
    };
    properties: Record<string, string | number | boolean | null>;
}
/** Options for {@link queryFgbBounds}. */
interface QueryFgbOptions {
    url: string;
    fetcher: RangeFetcher;
    west: number;
    south: number;
    east: number;
    north: number;
    /** Optional pre-parsed header to skip the initial Range read. */
    header?: FgbHeader;
    /** Maximum number of features to return (default: `Infinity`). */
    maxFeatures?: number;
}
/**
 * Fetch and parse a FlatGeobuf file header via `RangeFetcher`.
 */
declare function readFgbHeader(url: string, fetcher: RangeFetcher): Promise<FgbHeader>;
/**
 * Query features intersecting `[west, south, east, north]` from a FlatGeobuf
 * file using HTTP `Range` requests against its packed Hilbert R-tree.
 */
declare function queryFgbBounds(options: QueryFgbOptions): Promise<FgbFeature[]>;

export { FgbGeometryType as b, queryFgbBounds as q, readFgbHeader as r };
export type { FgbColumn as F, QueryFgbOptions as Q, FgbFeature as a, FgbHeader as c };
