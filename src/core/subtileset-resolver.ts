/**
 * 3D Tiles 1.1 subtileset metadata resolver.
 *
 * CesiumJS requests `sub/<name>.json` files that a single PMTiles archive
 * may store inline in its JSON metadata, as a Range-addressable
 * `_meta.sqlite`, or as pre-extracted static JSON files. This resolver
 * tries those sources in a configurable order so static hosting needs no
 * server-side SQLite.
 */
import { decompressGzip, isGzipBytes } from './gzip';
import { DecompressFn, SqliteRangeAdapter } from './types';

/**
 * A resolved subtileset payload (raw bytes, already UTF-8/gzip-decoded by
 * the resolver) tagged with its provenance: `inline`, `static`, or
 * `sqlite`.
 */
export interface SubtilesetResolution {
  data: Uint8Array;
  source: 'inline' | 'static' | 'sqlite';
}

/**
 * Options for `SubtilesetResolver`. Field-level docs are on each member;
 * `strategyOrder` defaults to `['sqlite', 'static']` after inline lookup.
 */
export interface SubtilesetResolverOptions {
  /** Base URL for pre-extracted static `sub/*.json` files. */
  staticBaseUrl?: string;
  /** URL to the `meta_sqlite` file for HTTP Range SQLite queries. */
  sqliteUrl?: string;
  /** Adapter implementing HTTP Range queries against `meta_sqlite` (e.g. sql.js-httpvfs). */
  sqliteAdapter?: SqliteRangeAdapter;
  /** Lookup order between 'static' and 'sqlite' after 'inline' metadata (default: ['sqlite', 'static']). */
  strategyOrder?: Array<'sqlite' | 'static'>;
  /** Custom fetch implementation for static files. */
  fetchImpl?: typeof fetch;
  /** Optional custom gzip decompressor fallback. */
  decompressGzip?: DecompressFn;
}

function normalizeSubUri(uri: string): string {
  return uri.replace(/^\/+/, '');
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  return new TextEncoder().encode(JSON.stringify(value));
}

/**
 * Dual 3D Tiles 1.1 subtileset resolver supporting:
 * 1. Inline `subtilesets` map inside PMTiles `json_metadata`
 * 2. HTTP Range SQLite (`meta_sqlite` via `SqliteRangeAdapter`, e.g. `sql.js-httpvfs`)
 * 3. Pre-extracted static `sub/*.json` files served alongside the archive
 */
export class SubtilesetResolver {
  private readonly fetchImpl: typeof fetch;
  private readonly strategyOrder: Array<'sqlite' | 'static'>;

  constructor(private readonly options: SubtilesetResolverOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.strategyOrder = options.strategyOrder ?? ['sqlite', 'static'];
  }

  async resolve(
    uri: string,
    inlineSubtilesets?: Record<string, unknown>,
  ): Promise<SubtilesetResolution | null> {
    const cleanUri = normalizeSubUri(uri);

    // 1. Inline metadata lookup
    if (inlineSubtilesets) {
      const hit = inlineSubtilesets[cleanUri] ?? inlineSubtilesets[uri];
      if (hit !== undefined) {
        return { data: toUint8Array(hit), source: 'inline' };
      }
    }

    // 2. Configured external strategies (SQLite Range and/or static sub/*.json)
    for (const strategy of this.strategyOrder) {
      if (strategy === 'sqlite' && this.options.sqliteUrl && this.options.sqliteAdapter) {
        const res = await this.options.sqliteAdapter.querySubtileset(
          this.options.sqliteUrl,
          cleanUri,
        );
        if (res !== null) {
          let bytes = toUint8Array(res);
          if (isGzipBytes(bytes)) {
            bytes = await decompressGzip(bytes, this.options.decompressGzip);
          }
          return { data: bytes, source: 'sqlite' };
        }
      }

      if (strategy === 'static' && this.options.staticBaseUrl) {
        const res = await this.fetchStatic(cleanUri);
        if (res !== null) {
          return { data: res, source: 'static' };
        }
      }
    }

    return null;
  }

  private async fetchStatic(cleanUri: string): Promise<Uint8Array | null> {
    const base = this.options.staticBaseUrl!;
    const targetUrl = new URL(cleanUri, base.endsWith('/') ? base : `${base}/`).toString();
    const response = await this.fetchImpl(targetUrl);
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching static subtileset ${targetUrl}`);
    }
    const ab = await response.arrayBuffer();
    return new Uint8Array(ab);
  }
}

/**
 * Minimal structural type of a sql.js-httpvfs database worker: only the
 * `db.query(sql, params)` surface used by `createSqlJsHttpvfsAdapter` is
 * required. Rows are plain objects keyed by column name.
 */
export interface SqlJsHttpvfsWorkerLike {
  db: {
    query(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>>;
  };
}

/**
 * Options for `createSqlJsHttpvfsAdapter`: a `createWorker(sqliteUrl)`
 * factory plus an optional parameterized SQL query whose `?` placeholder
 * receives the subtileset URI.
 */
export interface SqlJsHttpvfsAdapterOptions {
  /**
   * Factory creating a `sql.js-httpvfs` worker for a given `meta_sqlite` URL.
   * Example:
   * ```ts
   * createWorker: (url) => createDbWorker([{ from: 'inline', config: { serverMode: 'full', url, requestChunkSize: 4096 } }], workerUrl, wasmUrl)
   * ```
   */
  createWorker: (sqliteUrl: string) => Promise<SqlJsHttpvfsWorkerLike>;
  /** SQL query returning a row with a `data` column (default: `SELECT data FROM subtilesets WHERE uri = ? LIMIT 1`). */
  sql?: string;
}

/**
 * Helper adapter connecting `sql.js-httpvfs` (HTTP Range SQLite in the browser)
 * to `SubtilesetResolver` for large `meta_sqlite` 3D Tiles 1.1 datasets.
 */
export function createSqlJsHttpvfsAdapter(
  options: SqlJsHttpvfsAdapterOptions,
): SqliteRangeAdapter {
  const workers = new Map<string, Promise<SqlJsHttpvfsWorkerLike>>();
  const sql = options.sql ?? 'SELECT data FROM subtilesets WHERE uri = ? LIMIT 1';

  return {
    async querySubtileset(sqliteUrl: string, uri: string): Promise<Uint8Array | string | null> {
      let workerPromise = workers.get(sqliteUrl);
      if (!workerPromise) {
        workerPromise = options.createWorker(sqliteUrl);
        workers.set(sqliteUrl, workerPromise);
      }

      const worker = await workerPromise;
      const rows = await worker.db.query(sql, [uri]);
      if (!rows || rows.length === 0) {
        return null;
      }

      const row = rows[0]!;
      const value = row.data ?? Object.values(row)[0];
      if (value === undefined || value === null) {
        return null;
      }
      if (value instanceof Uint8Array || typeof value === 'string') {
        return value;
      }
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      return String(value);
    },
  };
}
