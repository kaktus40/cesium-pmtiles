export const enum Compression {
  Unknown = 0,
  None = 1,
  Gzip = 2,
  Brotli = 3,
  Zstd = 4,
}

export const enum TileType {
  Custom = 0,
  Mvt = 1,
  Png = 2,
  Jpeg = 3,
  Webp = 4,
}

export interface PMTilesHeader {
  specVersion: number;
  rootDirOffset: bigint;
  rootDirBytes: bigint;
  jsonMetadataOffset: bigint;
  jsonMetadataBytes: bigint;
  leafDirsOffset: bigint;
  leafDirsBytes: bigint;
  tileDataOffset: bigint;
  tileDataBytes: bigint;
  numAddressedTiles: bigint;
  numTileEntries: bigint;
  numTileContents: bigint;
  clustered: boolean;
  internalCompression: Compression;
  tileCompression: Compression;
  tileType: TileType;
  minZoom: number;
  maxZoom: number;
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
  centerZoom: number;
  centerLon: number;
  centerLat: number;
  etag?: string;
}

export interface DirEntry {
  tileId: bigint;
  offset: bigint;
  length: number;
  runLength: number;
}

export interface ShardEntry {
  index: number;
  id: string;
  file: string;
  tiles?: number;
}

export interface ShardsManifest {
  version: number;
  dataset: string;
  format: string;
  strategy: string;
  shard_count: number;
  metadata_shard: number;
  meta_sqlite?: string;
  meta_dir?: string;
  tileset_json?: string;
  shards: ShardEntry[];
}

export interface TileResponse {
  data: ArrayBuffer;
  tileType: TileType;
  tileCompression: Compression;
  isGzipped: boolean;
  etag?: string;
}

export interface SourceStats {
  rangeRequests: number;
  bytesTransferred: number;
  tileRequests: number;
  leafCacheHits: number;
  leafCacheMisses: number;
}

export type YScheme = 'tms' | 'xyz';

export type TileFormat = 'terrain' | 'webp' | 'png' | 'jpeg' | 'glb' | 'mvt';

export type DecompressFn = (data: Uint8Array) => Promise<Uint8Array>;

export interface RangeFetchOptions {
  etag?: string;
  signal?: AbortSignal;
}

export interface RangeFetchResult {
  data: ArrayBuffer;
  etag?: string;
  totalSize?: number;
  status: number;
}

export interface SqliteRangeAdapter {
  /**
   * Resolve a 3D Tiles subtileset URI (e.g. "sub/tile_123.json") from an
   * HTTP-Range-accessible SQLite database (`meta_sqlite`).
   */
  querySubtileset(sqliteUrl: string, uri: string): Promise<Uint8Array | string | null>;
}

export interface DatasetConfig {
  /** URL to a `.pmtiles` archive or `.shards.json` manifest. */
  url: string;
  /** Coordinate Y-axis convention: 'tms' (default for quantized-mesh) or 'xyz' (default for imagery). */
  yScheme?: YScheme;
  /** Expected tile format for content-type / defaults. */
  tileFormat?: TileFormat;
  /** Maximum decoded leaf directories cached in memory per archive (default: 256). */
  leafCacheSize?: number;
  /** Optional static base URL for pre-extracted `sub/*.json` 3D Tiles subtilesets. */
  subtilesetBaseUrl?: string;
  /** Optional SQLite HTTP-Range adapter (e.g. sql.js-httpvfs) for `meta_sqlite`. */
  sqliteAdapter?: SqliteRangeAdapter;
  /** Custom gzip decompressor fallback if `DecompressionStream` is unavailable. */
  decompressGzip?: DecompressFn;
}
