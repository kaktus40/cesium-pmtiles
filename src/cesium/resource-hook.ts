/**
 * `pmtiles://` resource interceptor for CesiumJS (integration Mode B).
 *
 * Cesium's own `Cesium3DTileset`/`CesiumTerrainProvider` loaders fetch by
 * URL, so this hook patches `Cesium.Resource` to resolve
 * `pmtiles://<alias>/...` URLs (tileset JSON, subtilesets, `.glb`,
 * `.terrain`) against registered `ShardedPMTilesSource`s — the same data
 * as the Service Worker mode, without registering a Service Worker.
 *
 * Performance invariants: raw tile bytes come from the archive tile
 * cache and subtileset/metadata resolutions are cached by the source;
 * additionally this hook caches *decompressed* terrain/GLB bodies
 * (128-entry promise LRU per installation) so Cesium revisits do not
 * repeat the gunzip. Returned buffers are still copies: Cesium loaders
 * may transfer/detach the `ArrayBuffer` they receive (e.g. Draco decode
 * workers), so the cached/shared bytes must never be handed out directly.
 */
// Specific-module imports (not the `../core` barrel): keeps the
// `pmtiles` bundle entry's import graph free of the COG decoder, so
// PMTiles-only consumers never ship it (see `src/entries/pmtiles.ts`).
import { toStandaloneArrayBuffer } from '../core/array-buffer';
import { decompressGzip, isGzipBytes } from '../core/gzip';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { YScheme } from '../core/types';

/**
 * One `pmtiles://` registry entry: the dataset source plus the Y-axis
 * convention (`'xyz'` or `'tms'`) used by incoming Cesium requests.
 */
export interface PMTilesRegistryEntry {
  source: ShardedPMTilesSource;
  requestYScheme?: YScheme;
}

/**
 * Registry mapping a `pmtiles://<alias>` alias to either a bare
 * `ShardedPMTilesSource` or a `PMTilesRegistryEntry` with request options.
 */
export type PMTilesRegistry = Map<string, PMTilesRegistryEntry | ShardedPMTilesSource>;

const TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|gltf|ktx2|spz|bin|pbf|mvt)$/i;

/** Maximum decompressed tile bodies cached per hook installation. */
const DECOMPRESSED_CACHE_SIZE = 128;



function parsePMTilesUrl(url: string): { alias: string; path: string } | null {
  if (!url.startsWith('pmtiles://')) return null;
  const cleanUrl = url.split(/[?#]/)[0]!;
  const rest = cleanUrl.slice('pmtiles://'.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) {
    return { alias: decodeURIComponent(rest), path: 'tileset.json' };
  }
  return {
    alias: decodeURIComponent(rest.slice(0, slashIdx)),
    path: rest.slice(slashIdx + 1) || 'tileset.json',
  };
}

/**
 * Resolve a `pmtiles://<datasetAlias>/...` resource directly to a standalone
 * `ArrayBuffer` (decompressing gzipped `.glb`/`.gltf`/`.bin`/`.terrain` payloads).
 *
 * Useful for passing cached PMTiles 3D Tiles payloads straight into external
 * decoders (such as `cesiumjs-open-sensor` `Tiles3dWorkerPool`) without
 * triggering duplicate network fetches. Returns `null` when the URL is not a
 * registered `pmtiles://` resource or when the tile/resource is absent.
 */
export async function fetchPMTilesResourceBytes(
  url: string,
  registry: PMTilesRegistry,
): Promise<ArrayBuffer | null> {
  const parsed = parsePMTilesUrl(url);
  if (!parsed) return null;
  const regEntry = registry.get(parsed.alias);
  if (!regEntry) return null;

  const source = regEntry instanceof ShardedPMTilesSource ? regEntry : regEntry.source;
  const requestYScheme =
    regEntry instanceof ShardedPMTilesSource ? undefined : regEntry.requestYScheme;

  try {
    const res = await resolveResource(
      source,
      parsed.alias,
      parsed.path,
      requestYScheme,
      { responseType: 'arraybuffer' },
    );
    return res instanceof ArrayBuffer ? res : null;
  } catch {
    return null;
  }
}

/**
 * Install a `pmtiles://<datasetAlias>/...` interceptor on `Cesium.Resource.prototype._makeRequest`
 * (or `Cesium.Resource.fetch`) so `Cesium3DTileset` and `CesiumTerrainProvider` can load
 * `tileset.json`, `sub/*.json`, and `{z}/{x}/{y}.glb|.terrain` directly without a Service Worker.
 *
 * Returns an uninstall function.
 */
export function installPMTilesResourceHook(
  cesiumResource: typeof import('cesium').Resource,
  registry: PMTilesRegistry,
): () => void {
  const proto = cesiumResource.prototype;
  const originalFetch = proto.fetch;
  /** Decompressed tile bodies for this installation, keyed `${alias}:${path}`. */
  const decompressedCache = new PromiseLruCache<ArrayBuffer>(DECOMPRESSED_CACHE_SIZE);

  proto.fetch = function patchedFetch(this: { url: string }, options?: unknown) {
    const parsed = parsePMTilesUrl(this.url);
    if (!parsed) {
      return originalFetch.call(this, options as Parameters<typeof originalFetch>[0]);
    }

    const regEntry = registry.get(parsed.alias);
    if (!regEntry) {
      return Promise.reject(new Error(`Unknown pmtiles:// dataset alias: ${parsed.alias}`));
    }

    const source = regEntry instanceof ShardedPMTilesSource ? regEntry : regEntry.source;
    const requestYScheme =
      regEntry instanceof ShardedPMTilesSource ? undefined : regEntry.requestYScheme;

    return resolveResource(source, parsed.alias, parsed.path, requestYScheme, options, decompressedCache);
  };

  return () => {
    proto.fetch = originalFetch;
  };
}

async function resolveResource(
  source: ShardedPMTilesSource,
  alias: string,
  resourcePath: string,
  requestYScheme?: YScheme,
  options?: unknown,
  decompressedCache?: PromiseLruCache<ArrayBuffer>,
): Promise<unknown> {
  const responseType = (options as { responseType?: string } | undefined)?.responseType;

  const tileMatch = TILE_REGEX.exec(resourcePath);
  if (tileMatch) {
    const z = Number(tileMatch[1]);
    const x = Number(tileMatch[2]);
    const y = Number(tileMatch[3]);
    const ext = tileMatch[4]!.toLowerCase();
    const scheme: YScheme = requestYScheme ?? (ext === 'terrain' ? 'tms' : 'xyz');

    const tile = await source.getTile(z, x, y, scheme);
    if (!tile) {
      throw new Error(`PMTiles tile not found: ${resourcePath}`);
    }

    let bytes: Uint8Array = new Uint8Array(tile.data);
    if (
      (ext === 'terrain' || ext === 'glb' || ext === 'gltf' || ext === 'bin') &&
      (tile.isGzipped || isGzipBytes(bytes))
    ) {
      if (decompressedCache) {
        const decompressed = await decompressedCache.getOrLoad(
          `${alias}:${resourcePath}`,
          async () =>
            toStandaloneArrayBuffer(
              await decompressGzip(bytes, source.config.decompressGzip),
            ),
        );
        // Defensive copy: the cached buffer is shared, and Cesium loaders
        // may transfer/detach the ArrayBuffer they receive.
        return decompressed.slice(0);
      }
      bytes = await decompressGzip(bytes, source.config.decompressGzip);
    }

    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  if (
    (resourcePath.startsWith('sub/') && resourcePath.endsWith('.json')) ||
    resourcePath.endsWith('.subtree')
  ) {
    const sub = await source.getSubtileset(resourcePath);
    if (!sub) {
      throw new Error(`PMTiles subtileset not found: ${resourcePath}`);
    }
    if (responseType === 'arraybuffer' || resourcePath.endsWith('.subtree')) {
      return sub.data.buffer.slice(sub.data.byteOffset, sub.data.byteOffset + sub.data.byteLength);
    }
    const text = new TextDecoder().decode(sub.data);
    return responseType === 'json' ? JSON.parse(text) : text;
  }

  const meta = await source.getMetadataResource(resourcePath);
  if (meta === undefined || meta === null) {
    throw new Error(`PMTiles metadata resource not found: ${resourcePath}`);
  }
  if (responseType === 'arraybuffer') {
    const text = typeof meta === 'string' ? meta : JSON.stringify(meta);
    return new TextEncoder().encode(text).buffer;
  }
  if (responseType === 'json') {
    return typeof meta === 'string' ? JSON.parse(meta) : meta;
  }
  return typeof meta === 'string' ? meta : JSON.stringify(meta);
}
