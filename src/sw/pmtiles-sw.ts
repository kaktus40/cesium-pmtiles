import {
  DatasetConfig,
  decompressGzip,
  isGzipBytes,
  ShardedPMTilesSource,
  TileFormat,
  YScheme,
} from '../core';

export interface SwDatasetConfig extends DatasetConfig {
  /** Y-axis convention of incoming CesiumJS requests (defaults to 'tms' for terrain, 'xyz' otherwise). */
  requestYScheme?: YScheme;
}

export interface PMTilesSwOptions {
  prefix?: string;
  datasets?: Record<string, SwDatasetConfig>;
  fetchImpl?: typeof fetch;
}

const TILE_REGEX = /^(\d+)\/(\d+)\/(\d+)\.(terrain|webp|png|jpe?g|glb|pbf|mvt)$/i;

const CONTENT_TYPES: Record<string, string> = {
  terrain: 'application/vnd.quantized-mesh',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  glb: 'model/gltf-binary',
  pbf: 'application/vnd.mapbox-vector-tile',
  mvt: 'application/vnd.mapbox-vector-tile',
};

function normalizeFormat(ext: string): TileFormat {
  const lower = ext.toLowerCase();
  if (lower === 'jpg') return 'jpeg';
  if (lower === 'pbf') return 'mvt';
  return lower as TileFormat;
}

export class PMTilesSwRouter {
  private prefix: string;
  private readonly sources = new Map<string, { source: ShardedPMTilesSource; requestYScheme?: YScheme }>();
  private readonly fetchImpl?: typeof fetch;

  constructor(options: PMTilesSwOptions = {}) {
    this.prefix = options.prefix ?? '/__pmtiles__/';
    this.fetchImpl = options.fetchImpl;
    if (options.datasets) {
      this.registerDatasets(options.datasets);
    }
  }

  setPrefix(prefix: string): void {
    this.prefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  }

  registerDatasets(datasets: Record<string, SwDatasetConfig>): void {
    for (const [alias, config] of Object.entries(datasets)) {
      this.sources.set(alias, {
        source: new ShardedPMTilesSource(config, { fetchImpl: this.fetchImpl }),
        requestYScheme: config.requestYScheme,
      });
    }
  }

  matches(url: string): boolean {
    try {
      const parsed = new URL(url, 'http://localhost');
      return parsed.pathname.startsWith(this.prefix);
    } catch {
      return false;
    }
  }

  async handleRequest(request: Request): Promise<Response> {
    const parsed = new URL(request.url, 'http://localhost');
    const rel = parsed.pathname.slice(this.prefix.length);
    const slashIdx = rel.indexOf('/');
    if (slashIdx <= 0) {
      return new Response('Missing dataset alias', { status: 400 });
    }

    const alias = decodeURIComponent(rel.slice(0, slashIdx));
    const resourcePath = rel.slice(slashIdx + 1) || 'layer.json';

    const entry = this.sources.get(alias);
    if (!entry) {
      return new Response(`Unknown PMTiles dataset alias: ${alias}`, { status: 404 });
    }

    const { source, requestYScheme } = entry;

    try {
      // 1. Tile request: {z}/{x}/{y}.{ext}
      const tileMatch = TILE_REGEX.exec(resourcePath);
      if (tileMatch) {
        const z = Number(tileMatch[1]);
        const x = Number(tileMatch[2]);
        const y = Number(tileMatch[3]);
        const ext = tileMatch[4]!.toLowerCase();
        const format = normalizeFormat(ext);

        const incomingScheme: YScheme =
          requestYScheme ?? (format === 'terrain' ? 'tms' : 'xyz');

        const tile = await source.getTile(z, x, y, incomingScheme);
        if (!tile) {
          return new Response(null, { status: 404, statusText: 'Tile Not Found' });
        }

        let bodyData: ArrayBuffer = tile.data;
        if ((ext === 'terrain' || ext === 'glb') && (tile.isGzipped || isGzipBytes(bodyData))) {
          const decompressed = await decompressGzip(
            new Uint8Array(bodyData),
            source.config.decompressGzip,
          );
          bodyData = decompressed.buffer.slice(
            decompressed.byteOffset,
            decompressed.byteOffset + decompressed.byteLength,
          ) as ArrayBuffer;
        }

        const headers: Record<string, string> = {
          'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
        };
        if (tile.etag) {
          headers['ETag'] = tile.etag;
        }

        return new Response(bodyData, { status: 200, headers });
      }

      // 2. Subtileset request: sub/*.json
      if (resourcePath.startsWith('sub/') && resourcePath.endsWith('.json')) {
        const sub = await source.getSubtileset(resourcePath);
        if (!sub) {
          return new Response(null, { status: 404, statusText: 'Subtileset Not Found' });
        }
        return new Response(sub.data as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // 3. Root metadata resources: layer.json, tileset.json, tilemapresource.xml
      const meta = await source.getMetadataResource(resourcePath);
      if (meta === undefined || meta === null) {
        return new Response(null, { status: 404 });
      }

      if (resourcePath.endsWith('.xml')) {
        const xmlBody = typeof meta === 'string' ? meta : JSON.stringify(meta);
        return new Response(xmlBody, {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        });
      }

      const jsonBody = typeof meta === 'string' ? meta : JSON.stringify(meta);
      return new Response(jsonBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`PMTiles SW Error: ${message}`, { status: 500 });
    }
  }
}

// Service Worker global bootstrap when executed inside a ServiceWorkerGlobalScope
declare const self: ServiceWorkerGlobalScope | undefined;

if (typeof self !== 'undefined' && 'clients' in self) {
  const router = new PMTilesSwRouter();

  self.addEventListener('install', () => {
    void self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener('message', (event) => {
    const data = event.data as
      | { type: 'PMTILES_CONFIGURE'; prefix?: string; datasets?: Record<string, SwDatasetConfig> }
      | undefined;
    if (!data || data.type !== 'PMTILES_CONFIGURE') return;
    if (data.prefix) router.setPrefix(data.prefix);
    if (data.datasets) router.registerDatasets(data.datasets);
    event.ports?.[0]?.postMessage({ ok: true });
  });

  self.addEventListener('fetch', (event) => {
    if (router.matches(event.request.url)) {
      event.respondWith(router.handleRequest(event.request));
    }
  });
}
