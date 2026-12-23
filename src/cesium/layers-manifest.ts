/**
 * @module cesium/layers-manifest
 *
 * Purpose:
 *   Unified loader for `layers.json` scene manifests produced by
 *   `cesiumjs-gdal-gpu-tiler` (`cesium-export` / `viewer/index.html`).
 *
 * Data flow:
 *   `layers.json` URL or object
 *     -> creates `ShardedPMTilesSource` (with optional `OpfsRangeCache`)
 *        and `RangeFetcher`
 *     -> mounts `terrain` (`PMTilesTerrainProvider` or `CogTerrainProvider`),
 *        `imagery` (`PMTilesImageryProvider`, `PMTilesVectorImageryProvider`,
 *        or `CogImageryProvider`), and `tiles3d` (`installPMTilesResourceHook` +
 *        `Cesium3DTileset.fromUrl('pmtiles://<id>/tileset.json')`)
 *     -> returns `{ sources, imageryLayers, tilesets, terrainProvider, destroy }`
 *
 * Design invariants:
 *   - Dependency-injects `cesium` so tests and custom Cesium builds work cleanly.
 *   - Propagates `geoidOffsetMeters` from `layers.json` entries to both
 *     `PMTilesTerrainProvider` and `CogTerrainProvider`.
 */
import type { Cesium3DTileset, ImageryLayer, Viewer } from 'cesium';
import type { BandMathOptions, DemRenderOptions } from '../core/cog-types';
import { RangeFetcher } from '../core/range-fetcher';
import { ShardedPMTilesSource } from '../core/sharded-source';
import type { TerrainRgbEncoding } from '../core/terrain-rgb';
import type { TileFormat, YScheme } from '../core/types';
import { CogImageryProvider } from './cog-imagery-provider';
import { CogTerrainProvider } from './cog-terrain-provider';
import { PMTilesImageryProvider } from './imagery-provider';
import {
  installPMTilesResourceHook,
  PMTilesRegistry,
} from './resource-hook';
import { PMTilesTerrainProvider } from './terrain-provider';
import { PMTilesVectorImageryProvider } from './vector-imagery-provider';

/** Terrain entry in a `layers.json` manifest. */
export interface LayersManifestTerrain {
  url: string;
  type?: 'pmtiles' | 'cog';
  encoding?: 'quantized-mesh' | TerrainRgbEncoding;
  yScheme?: YScheme;
  geoidOffsetMeters?: number;
  requestVertexNormals?: boolean;
  requestWaterMask?: boolean;
}

/** Imagery or vector overlay entry in a `layers.json` manifest. */
export interface LayersManifestImagery {
  id?: string;
  url: string;
  type?: 'pmtiles' | 'mvt' | 'cog';
  yScheme?: YScheme;
  tileFormat?: TileFormat;
  alpha?: number;
  demRender?: DemRenderOptions;
  bandAUrl?: string;
  bandBUrl?: string;
  bandMath?: BandMathOptions;
}

/** 3D Tiles entry in a `layers.json` manifest (buildings, mesh, lidar, splats). */
export interface LayersManifest3dTiles {
  id: string;
  url: string;
  maximumScreenSpaceError?: number;
}

/** Root `layers.json` manifest emitted by `cesium-gpuTiler` / `cesium-export`. */
export interface LayersManifest {
  terrain?: LayersManifestTerrain;
  imagery?: LayersManifestImagery[];
  tiles3d?: LayersManifest3dTiles[];
}

/** Options for {@link loadLayersManifest}. */
export interface LoadLayersManifestOptions {
  /** Cesium namespace (`import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** Target Cesium `Viewer`. */
  viewer: Viewer;
  /** Optional shared `RangeFetcher` instance. */
  rangeFetcher?: RangeFetcher;
  /** Enable persistent OPFS byte-range caching on created sources (default: `false`). */
  persistentCache?: boolean;
  /** Custom `fetch` implementation for fetching a `layers.json` URL. */
  fetchImpl?: typeof fetch;
}

/** Loaded scene handles returned by {@link loadLayersManifest}. */
export interface LoadedLayersManifest {
  manifest: LayersManifest;
  sources: PMTilesRegistry;
  terrainProvider?: PMTilesTerrainProvider | CogTerrainProvider;
  imageryLayers: ImageryLayer[];
  tilesets: Cesium3DTileset[];
  destroy: () => void;
}

function isCogUrl(url: string, explicitType?: string): boolean {
  if (explicitType === 'cog') return true;
  const clean = url.split('?')[0]?.toLowerCase() ?? '';
  return clean.endsWith('.tif') || clean.endsWith('.tiff');
}

function resolveManifestUrl(url: string, baseUrl?: string): string {
  if (!baseUrl) return url;
  try {
    return new URL(url, baseUrl).toString();
  } catch {
    return url;
  }
}

/**
 * Fetch (or accept in-memory) a `cesium-gpuTiler` `layers.json` manifest and
 * mount its terrain, imagery/MVT/COG, and 3D Tiles layers onto `viewer`.
 */
export async function loadLayersManifest(
  urlOrManifest: string | LayersManifest,
  options: LoadLayersManifestOptions,
): Promise<LoadedLayersManifest> {
  const { cesium: Cesium, viewer } = options;
  let manifest: LayersManifest;
  let baseUrl: string | undefined;

  if (typeof urlOrManifest === 'string') {
    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn(urlOrManifest);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching layers manifest ${urlOrManifest}`);
    }
    manifest = (await res.json()) as LayersManifest;
    baseUrl = urlOrManifest;
  } else {
    manifest = urlOrManifest;
  }

  const rangeFetcher = options.rangeFetcher ?? new RangeFetcher();
  const sources: PMTilesRegistry = new Map();
  const imageryLayers: ImageryLayer[] = [];
  const tilesets: Cesium3DTileset[] = [];
  let terrainProvider: PMTilesTerrainProvider | CogTerrainProvider | undefined;

  if (manifest.terrain?.url) {
    const tUrl = resolveManifestUrl(manifest.terrain.url, baseUrl);
    if (isCogUrl(tUrl, manifest.terrain.type)) {
      terrainProvider = new CogTerrainProvider({
        url: tUrl,
        cesium: Cesium,
        rangeFetcher,
        geoidOffsetMeters: manifest.terrain.geoidOffsetMeters,
      });
    } else {
      const terrainYScheme: YScheme =
        manifest.terrain.yScheme ??
        (manifest.terrain.encoding && manifest.terrain.encoding !== 'quantized-mesh'
          ? 'xyz'
          : 'tms');
      const source = new ShardedPMTilesSource(
        {
          url: tUrl,
          yScheme: terrainYScheme,
          persistentCache: options.persistentCache,
        },
        { fetcher: rangeFetcher },
      );
      sources.set('terrain', source);
      terrainProvider = new PMTilesTerrainProvider({
        source,
        cesium: Cesium,
        encoding: manifest.terrain.encoding,
        geoidOffsetMeters: manifest.terrain.geoidOffsetMeters,
        requestVertexNormals: manifest.terrain.requestVertexNormals,
        requestWaterMask: manifest.terrain.requestWaterMask,
      });
    }
    await terrainProvider.readyPromise;
    (viewer as unknown as { terrainProvider: unknown }).terrainProvider = terrainProvider;
  }

  for (let i = 0; i < (manifest.imagery?.length ?? 0); i++) {
    const entry = manifest.imagery![i]!;
    const imgUrl = resolveManifestUrl(entry.url, baseUrl);
    let provider:
      | CogImageryProvider
      | PMTilesImageryProvider
      | PMTilesVectorImageryProvider;

    if (isCogUrl(imgUrl, entry.type) || entry.bandMath) {
      provider = new CogImageryProvider({
        ...(entry.bandAUrl && entry.bandBUrl
          ? {
              bandAUrl: resolveManifestUrl(entry.bandAUrl, baseUrl),
              bandBUrl: resolveManifestUrl(entry.bandBUrl, baseUrl),
            }
          : { url: imgUrl }),
        cesium: Cesium,
        rangeFetcher,
        demRender: entry.demRender,
        bandMath: entry.bandMath,
      });
    } else {
      const source = new ShardedPMTilesSource(
        {
          url: imgUrl,
          persistentCache: options.persistentCache,
          ...(entry.yScheme ? { yScheme: entry.yScheme } : {}),
          ...(entry.tileFormat ? { tileFormat: entry.tileFormat } : {}),
        },
        { fetcher: rangeFetcher },
      );
      sources.set(entry.id ?? `imagery-${i}`, source);
      await source.init();
      const meta = (await source.getMetadata().catch(() => undefined)) as
        | {
            minzoom?: number | string;
            maxzoom?: number | string;
            bounds?: number[] | string;
            scheme?: string;
          }
        | undefined;
      const autoFlipToTms =
        !entry.yScheme &&
        typeof meta?.scheme === 'string' &&
        meta.scheme.toLowerCase() === 'tms';
      const parsedMin = Number(meta?.minzoom);
      const parsedMax = Number(meta?.maxzoom);
      const minLevel =
        meta?.minzoom !== undefined && Number.isFinite(parsedMin) && parsedMin >= 0
          ? parsedMin
          : undefined;
      const maxLevel =
        meta?.maxzoom !== undefined && Number.isFinite(parsedMax) && parsedMax >= 0
          ? parsedMax
          : undefined;
      const rawBounds = meta?.bounds;
      const b =
        typeof rawBounds === 'string'
          ? rawBounds.split(',').map(Number)
          : Array.isArray(rawBounds)
            ? rawBounds.map(Number)
            : null;
      const rectangle =
        b && b.length >= 4 && b.slice(0, 4).every(Number.isFinite) && typeof Cesium.Rectangle?.fromDegrees === 'function'
          ? Cesium.Rectangle.fromDegrees(b[0]!, b[1]!, b[2]!, b[3]!)
          : undefined;
      provider =
        entry.type === 'mvt'
          ? new PMTilesVectorImageryProvider({
              source,
              cesium: Cesium,
              ...(autoFlipToTms ? { requestYScheme: 'tms' } : {}),
              ...(minLevel !== undefined ? { minimumLevel: minLevel } : {}),
              ...(maxLevel !== undefined ? { maximumLevel: maxLevel } : {}),
              ...(rectangle ? { rectangle } : {}),
            })
          : new PMTilesImageryProvider({
              source,
              cesium: Cesium,
              ...(autoFlipToTms ? { requestYScheme: 'tms' } : {}),
              ...(minLevel !== undefined ? { minimumLevel: minLevel } : {}),
              ...(maxLevel !== undefined ? { maximumLevel: maxLevel } : {}),
              ...(rectangle ? { rectangle } : {}),
            });
    }
    await provider.readyPromise;
    const layer = viewer.imageryLayers.addImageryProvider(
      provider as unknown as Parameters<typeof viewer.imageryLayers.addImageryProvider>[0],
    );
    if (typeof entry.alpha === 'number') {
      layer.alpha = entry.alpha;
    }
    imageryLayers.push(layer);
  }

  const tiles3dEntries = manifest.tiles3d ?? [];
  let uninstallHook: (() => void) | undefined;
  if (tiles3dEntries.length > 0) {
    for (const entry of tiles3dEntries) {
      const source = new ShardedPMTilesSource(
        {
          url: resolveManifestUrl(entry.url, baseUrl),
          persistentCache: options.persistentCache,
        },
        { fetcher: rangeFetcher },
      );
      sources.set(entry.id, source);
    }
    uninstallHook = installPMTilesResourceHook(
      Cesium.Resource as unknown as Parameters<typeof installPMTilesResourceHook>[0],
      sources,
    );
    for (const entry of tiles3dEntries) {
      const ts = await Cesium.Cesium3DTileset.fromUrl(`pmtiles://${entry.id}/tileset.json`, {
        ...(entry.maximumScreenSpaceError !== undefined
          ? { maximumScreenSpaceError: entry.maximumScreenSpaceError }
          : {}),
      });
      viewer.scene.primitives.add(ts);
      tilesets.push(ts);
    }
  }

  return {
    manifest,
    sources,
    terrainProvider,
    imageryLayers,
    tilesets,
    destroy: () => {
      uninstallHook?.();
    },
  };
}
