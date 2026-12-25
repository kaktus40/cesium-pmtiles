import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  Compression,
  createSqlJsHttpvfsAdapter,
  createStaticSqlJsHttpvfsAdapter,
  decodeQuantizedMesh,
  flipY,
  installPMTilesResourceHook,
  parseHeader,
  PMTilesArchive,
  PMTilesSwRouter,
  RangeFetcher,
  RangeNotSupportedError,
  ShardedPMTilesSource,
  SubtilesetResolver,
  TileType,
  VarintReader,
  zxyToTileId,
} from '../src';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';
import { PMTilesTerrainProvider } from '../src/cesium/terrain-provider';

/** Typed view over host globals stubbed by these tests (absent in Node). */
const stubbedGlobals = globalThis as unknown as {
  DecompressionStream?: unknown;
};

describe('VarintReader (LEB128 64-bit BigInt)', () => {
  it('decodes values exceeding 32-bit and 53-bit boundaries', () => {
    // Encode 2^40 + 12345 manually
    const expected = (1n << 40n) + 12345n;
    const bytes: number[] = [];
    let v = expected;
    while (v >= 0x80n) {
      bytes.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    bytes.push(Number(v));

    const reader = new VarintReader(new Uint8Array(bytes));
    expect(reader.readBigInt()).toBe(expected);
  });
});

describe('Hilbert Curve (zxyToTileId)', () => {
  it('computes z=0..22 tile IDs in BigInt without 32-bit overflow', () => {
    expect(zxyToTileId(0, 0, 0)).toBe(0n);
    expect(zxyToTileId(1, 0, 0)).toBe(1n);
    expect(zxyToTileId(1, 0, 1)).toBe(2n);
    expect(zxyToTileId(1, 1, 1)).toBe(3n);
    expect(zxyToTileId(1, 1, 0)).toBe(4n);

    // z = 22 exceeds 2^32 (4_294_967_296)
    const z22 = zxyToTileId(22, 2_500_000, 1_800_000);
    expect(z22).toBeGreaterThan(1n << 32n);
  });

  it('flips Y between TMS and XYZ', () => {
    expect(flipY(2, 0)).toBe(3);
    expect(flipY(2, 3)).toBe(0);
  });
});

describe('Header & RangeFetcher', () => {
  it('parses 127-byte PMTiles v3 header with 64-bit offsets', () => {
    const buf = new ArrayBuffer(127);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    'PMTiles'.split('').forEach((c, i) => (bytes[i] = c.charCodeAt(0)));
    bytes[7] = 3;
    const bigOffset = 45_000_000_000n; // ~45 GB
    view.setBigUint64(56, bigOffset, true);
    bytes[97] = Compression.Gzip;
    bytes[98] = Compression.Gzip;
    bytes[99] = TileType.Custom;

    const header = parseHeader(buf);
    expect(header.specVersion).toBe(3);
    expect(header.tileDataOffset).toBe(bigOffset);
    expect(header.internalCompression).toBe(Compression.Gzip);
    expect(header.tileType).toBe(TileType.Custom);
  });

  it('aborts immediately when server returns 200 OK on >10 MiB file', async () => {
    let aborted = false;
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: { 'Content-Length': String(20 * 1024 * 1024) },
      });
    });

    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);
    await expect(fetcher.fetchRange('https://cdn.example/huge.pmtiles', 0n, 16383n)).rejects.toThrow(
      RangeNotSupportedError,
    );
    expect(aborted).toBe(true);
  });

  it('coalesces concurrent in-flight Range requests for the same range', async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const mockFetch = vi.fn(async () => {
      return new Response(payload, {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-3/100', ETag: '"v1"' },
      });
    });

    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);
    const [a, b, c] = await Promise.all([
      fetcher.fetchRange('https://cdn.example/a.pmtiles', 0n, 3n),
      fetcher.fetchRange('https://cdn.example/a.pmtiles', 0n, 3n),
      fetcher.fetchRange('https://cdn.example/a.pmtiles', 0n, 3n),
    ]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(a!.data)).toEqual(payload);
    expect(new Uint8Array(b!.data)).toEqual(payload);
    expect(new Uint8Array(c!.data)).toEqual(payload);
  });
});

describe('PMTilesArchive & ShardedPMTilesSource', () => {
  it('reads header+root_dir in 1 Range and traverses leaf_dir', async () => {
    const tileId = zxyToTileId(2, 1, 2);
    const tileBytes = new Uint8Array([10, 20, 30, 40]);
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId, data: tileBytes }],
      metadata: { name: 'test-archive' },
      useLeafDir: true,
    });

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, startStr, endStr] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(startStr);
      const end = Math.min(Number(endStr), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}`,
          ETag: '"etag-1"',
        },
      });
    });

    const archive = new PMTilesArchive('https://cdn.example/test.pmtiles', {
      fetcher: new RangeFetcher(mockFetch as unknown as typeof fetch),
    });

    const meta = await archive.getMetadata<{ name: string }>();
    expect(meta.name).toBe('test-archive');

    const tile = await archive.getTile(tileId);
    expect(tile).not.toBeNull();
    expect(new Uint8Array(tile!.data)).toEqual(tileBytes);

    // Second read of same tile is served from the raw tile cache:
    // no new Range request at all (leaf cache would also have hit).
    const callsBefore = mockFetch.mock.calls.length;
    await archive.getTile(tileId);
    expect(mockFetch.mock.calls.length).toBe(callsBefore);
  });

  it('coalesces concurrent leaf fetches and tile fetches into one each', async () => {
    const tileId = zxyToTileId(2, 1, 2);
    const tileBytes = new Uint8Array([10, 20, 30, 40]);
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId, data: tileBytes }],
      useLeafDir: true,
    });
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, startStr, endStr] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(startStr);
      const end = Math.min(Number(endStr), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}`,
          ETag: '"etag-1"',
        },
      });
    });
    const archive = new PMTilesArchive('https://cdn.example/test.pmtiles', {
      fetcher: new RangeFetcher(mockFetch as unknown as typeof fetch),
    });

    const [a, b, c] = await Promise.all([
      archive.getTile(tileId),
      archive.getTile(tileId),
      archive.getTile(tileId),
    ]);
    for (const t of [a, b, c]) {
      expect(t).not.toBeNull();
      expect(new Uint8Array(t!.data)).toEqual(tileBytes);
    }
    const stats = archive.getStats();
    // 1 initial (header+root) + 1 leaf + 1 tile — concurrent duplicates coalesced.
    expect(stats.rangeRequests).toBe(3);
    expect(stats.leafCacheMisses).toBe(1);
    expect(stats.tileRequests).toBe(3);
  });

  it('tileCacheSize: 0 disables the raw tile cache', async () => {
    const tileId = zxyToTileId(2, 1, 2);
    const tileBytes = new Uint8Array([10, 20, 30, 40]);
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId, data: tileBytes }],
      useLeafDir: true,
    });
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, startStr, endStr] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(startStr);
      const end = Math.min(Number(endStr), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}`,
          ETag: '"etag-1"',
        },
      });
    });
    const archive = new PMTilesArchive('https://cdn.example/test.pmtiles', {
      fetcher: new RangeFetcher(mockFetch as unknown as typeof fetch),
      tileCacheSize: 0,
    });

    await archive.getTile(tileId);
    const callsBefore = mockFetch.mock.calls.length;
    await archive.getTile(tileId);
    // Leaf cache still hits, but the tile payload is re-fetched.
    expect(mockFetch.mock.calls.length).toBe(callsBefore + 1);
  });

  it('routes shards by x % shard_count and respects yScheme', async () => {
    const shard0 = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(1, 0, 1), data: new Uint8Array([0xaa]) }],
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
      tileType: TileType.Custom,
    });
    const shard1 = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(1, 1, 1), data: new Uint8Array([0xbb]) }],
      tileType: TileType.Custom,
    });

    const manifest = {
      version: 1,
      dataset: 'terrain_test',
      format: 'pmtiles_v3',
      strategy: 'tile_column_modulo',
      shard_count: 2,
      metadata_shard: 0,
      shards: [
        { index: 0, id: 'p0', file: 'terrain_p0.pmtiles' },
        { index: 1, id: 'p1', file: 'terrain_p1.pmtiles' },
      ],
    };

    const files: Record<string, Uint8Array> = {
      'https://cdn.example/data/terrain_p0.pmtiles': shard0,
      'https://cdn.example/data/terrain_p1.pmtiles': shard1,
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cdn.example/data/terrain.shards.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      const buf = files[url];
      if (!buf) return new Response(null, { status: 404 });
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), buf.byteLength - 1);
      return new Response(buf.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${buf.byteLength}` },
      });
    });

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/data/terrain.shards.json', tileFormat: 'terrain', yScheme: 'tms' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    // Incoming XYZ y=0 flips to TMS y=1 at z=1
    const t0 = await source.getTile(1, 0, 0, 'xyz');
    const t1 = await source.getTile(1, 1, 0, 'xyz');
    expect(new Uint8Array(t0!.data)).toEqual(new Uint8Array([0xaa]));
    expect(new Uint8Array(t1!.data)).toEqual(new Uint8Array([0xbb]));
  });

  it('resolves tileset_json and sub/*.json from static meta_dir without sqlite adapter (air-gapped/static hosting)', async () => {
    const shard0 = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: new Uint8Array([0x01]) }],
      metadata: { name: 'buildings-static', format: '3dtiles-1.1-glb' },
      tileType: TileType.Custom,
    });

    const manifest = {
      version: 1,
      dataset: 'buildings_static',
      format: 'pmtiles_v3',
      strategy: 'tile_column_modulo',
      shard_count: 1,
      metadata_shard: 0,
      meta_dir: 'meta',
      tileset_json: 'meta/tileset.json',
      shards: [{ index: 0, id: 'p0', file: 'buildings_p0.pmtiles' }],
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cdn.example/data/buildings.shards.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url === 'https://cdn.example/data/meta/tileset.json') {
        return new Response('{"asset":{"version":"1.1"},"geometricError":500,"root":{}}', { status: 200 });
      }
      if (url === 'https://cdn.example/data/meta/sub/0_0_0.json') {
        return new Response('{"asset":{"version":"1.1"},"root":{"geometricError":10}}', { status: 200 });
      }
      if (url === 'https://cdn.example/data/buildings_p0.pmtiles') {
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
        const start = Number(s);
        const end = Math.min(Number(e), shard0.byteLength - 1);
        return new Response(shard0.slice(start, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${shard0.byteLength}` },
        });
      }
      return new Response(null, { status: 404 });
    });

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/data/buildings.shards.json', tileFormat: 'glb' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    const rootTileset = await source.getMetadataResource('tileset.json');
    expect(typeof rootTileset).toBe('string');
    expect(rootTileset as string).toContain('"geometricError":500');

    const sub = await source.getSubtileset('sub/0_0_0.json');
    expect(sub?.source).toBe('static');
    expect(new TextDecoder().decode(sub!.data)).toContain('"geometricError":10');

    // Repeat metadata/subtileset requests are served from cache: exactly
    // one HTTP fetch each for tileset.json and sub/0_0_0.json overall.
    const countFetches = (suffix: string) =>
      mockFetch.mock.calls.filter(([u]) => String(u).endsWith(suffix)).length;
    expect(countFetches('meta/tileset.json')).toBe(1);
    expect(countFetches('meta/sub/0_0_0.json')).toBe(1);
    await source.getMetadataResource('tileset.json');
    await source.getMetadataResource('tileset.json');
    await source.getSubtileset('sub/0_0_0.json');
    expect(countFetches('meta/tileset.json')).toBe(1);
    expect(countFetches('meta/sub/0_0_0.json')).toBe(1);

    // Ensure no sqlite/meta.sqlite was requested.
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes('.sqlite'))).toBe(false);
  });

  it('resolves subtilesets via manifest.meta_dir and falls back to manifest.tileset_json', async () => {
    const shard0 = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: new Uint8Array([0x01]) }],
      metadata: { name: 'buildings-fine', format: '3dtiles-1.1-glb' },
      tileType: TileType.Custom,
    });

    const manifest = {
      version: 1,
      dataset: 'buildings_fine',
      format: 'pmtiles_v3',
      strategy: 'tile_column_modulo',
      shard_count: 1,
      metadata_shard: 0,
      meta_dir: 'buildings_meta',
      tileset_json: 'buildings_meta/tileset.json',
      shards: [{ index: 0, id: 'p0', file: 'buildings_p0.pmtiles' }],
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cdn.example/data/buildings_fine.shards.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url === 'https://cdn.example/data/buildings_meta/sub/14_1_2.json') {
        return new Response('{"asset":{"version":"1.1"},"root":{"geometricError":12}}', {
          status: 200,
        });
      }
      if (url === 'https://cdn.example/data/buildings_meta/tileset.json') {
        return new Response('{"asset":{"version":"1.1"},"geometricError":500}', {
          status: 200,
        });
      }
      if (url === 'https://cdn.example/data/buildings_p0.pmtiles') {
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
        const start = Number(s);
        const end = Math.min(Number(e), shard0.byteLength - 1);
        return new Response(shard0.slice(start, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${shard0.byteLength}` },
        });
      }
      return new Response(null, { status: 404 });
    });

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/data/buildings_fine.shards.json', tileFormat: 'glb' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    const sub = await source.getSubtileset('sub/14_1_2.json');
    expect(sub?.source).toBe('static');
    expect(new TextDecoder().decode(sub!.data)).toContain('"geometricError":12');

    const rootTileset = await source.getMetadataResource('tileset.json');
    expect(typeof rootTileset).toBe('string');
    expect(rootTileset as string).toContain('"geometricError":500');
  });
});

describe('3D Tiles Dual SubtilesetResolver (SQLite Range + Static sub/*.json)', () => {
  it('resolves from inline, meta_sqlite (sql.js-httpvfs), and static sub/*.json', async () => {
    const sqliteAdapter = createSqlJsHttpvfsAdapter({
      createWorker: async () => ({
        db: {
          query: async (_sql, params) => {
            if (params?.[0] === 'sub/from_sqlite.json') {
              return [{ data: new Uint8Array(gzipSync(Buffer.from('{"root":{"geometricError":10}}'))) }];
            }
            return [];
          },
        },
      }),
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'https://cdn.example/3dtiles/sub/from_static.json') {
        return new Response('{"root":{"geometricError":5}}', { status: 200 });
      }
      return new Response(null, { status: 404 });
    });

    const resolver = new SubtilesetResolver({
      staticBaseUrl: 'https://cdn.example/3dtiles/',
      sqliteUrl: 'https://cdn.example/3dtiles/meta.sqlite',
      sqliteAdapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const inlineRes = await resolver.resolve('sub/inline.json', {
      'sub/inline.json': { root: { geometricError: 1 } },
    });
    expect(inlineRes?.source).toBe('inline');

    const staticAdapter = createStaticSqlJsHttpvfsAdapter({
      workerUrl: 'https://cdn.example/sqlite.worker.js',
      wasmUrl: 'https://cdn.example/sql-wasm.wasm',
      requestChunkSize: 8192,
      createDbWorker: async (fs, workerUrl, wasmUrl) => {
        expect(workerUrl).toBe('https://cdn.example/sqlite.worker.js');
        expect(wasmUrl).toBe('https://cdn.example/sql-wasm.wasm');
        expect(fs[0]?.config).toEqual({
          serverMode: 'full',
          url: 'https://cdn.example/3dtiles/meta.sqlite',
          requestChunkSize: 8192,
        });
        return {
          db: {
            query: async () => [{ data: '{"root":{"geometricError":42}}' }],
          },
        };
      },
    });
    const staticSqlRes = await staticAdapter.querySubtileset(
      'https://cdn.example/3dtiles/meta.sqlite',
      'sub/test.json',
    );
    expect(staticSqlRes).toBe('{"root":{"geometricError":42}}');

    const sqliteRes = await resolver.resolve('sub/from_sqlite.json');
    expect(sqliteRes?.source).toBe('sqlite');
    expect(new TextDecoder().decode(sqliteRes!.data)).toContain('"geometricError":10');

    const staticRes = await resolver.resolve('sub/from_static.json');
    expect(staticRes?.source).toBe('static');
    expect(new TextDecoder().decode(staticRes!.data)).toContain('"geometricError":5');

    const missing = await resolver.resolve('sub/missing.json');
    expect(missing).toBeNull();
  });

  it('caches external resolutions (concurrent + repeat) and honours cacheSize: 0 / clearCache()', async () => {
    let sqliteQueries = 0;
    const sqliteAdapter = {
      querySubtileset: async (_url: string, uri: string) => {
        sqliteQueries++;
        if (uri === 'sub/from_sqlite.json') {
          return new Uint8Array(gzipSync(Buffer.from('{"root":{"geometricError":10}}')));
        }
        return null;
      },
    };
    let staticFetches = 0;
    const mockFetch = vi.fn(async () => {
      staticFetches++;
      return new Response(null, { status: 404 });
    });

    const resolver = new SubtilesetResolver({
      staticBaseUrl: 'https://cdn.example/3dtiles/',
      sqliteUrl: 'https://cdn.example/3dtiles/meta.sqlite',
      sqliteAdapter,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    // Concurrent duplicates coalesce onto one sqlite query + gunzip.
    const [a, b] = await Promise.all([
      resolver.resolve('sub/from_sqlite.json'),
      resolver.resolve('sub/from_sqlite.json'),
    ]);
    const c = await resolver.resolve('sub/from_sqlite.json');
    expect(sqliteQueries).toBe(1);
    for (const r of [a, b, c]) {
      expect(r?.source).toBe('sqlite');
      expect(new TextDecoder().decode(r!.data)).toContain('"geometricError":10');
    }

    // Absent everywhere: the null resolution is cached too (1 query + 1 static fetch total).
    expect(await resolver.resolve('sub/missing.json')).toBeNull();
    expect(await resolver.resolve('sub/missing.json')).toBeNull();
    expect(sqliteQueries).toBe(2);
    expect(staticFetches).toBe(1);

    // clearCache() forces a fresh resolution.
    resolver.clearCache();
    await resolver.resolve('sub/from_sqlite.json');
    expect(sqliteQueries).toBe(3);

    // cacheSize: 0 disables caching entirely.
    const uncached = new SubtilesetResolver({
      staticBaseUrl: 'https://cdn.example/3dtiles/',
      sqliteUrl: 'https://cdn.example/3dtiles/meta.sqlite',
      sqliteAdapter,
      cacheSize: 0,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    await uncached.resolve('sub/from_sqlite.json');
    await uncached.resolve('sub/from_sqlite.json');
    expect(sqliteQueries).toBe(5);
  });
});

describe('PMTilesSwRouter', () => {
  it('decompresses gzipped 0x1f 0x8b .terrain tiles in SW response and returns 404 on missing', async () => {
    const gzTerrain = new Uint8Array(gzipSync(new Uint8Array([1, 2, 3, 4])));
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: gzTerrain }],
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0' } },
      tileType: TileType.Custom,
      tileCompression: Compression.Gzip,
    });

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });

    const router = new PMTilesSwRouter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      datasets: {
        rgealti: { url: 'https://cdn.example/rgealti.pmtiles', tileFormat: 'terrain' },
      },
    });

    const metaResp = await router.handleRequest(new Request('http://localhost/__pmtiles__/rgealti/layer.json'));
    expect(metaResp.status).toBe(200);
    expect(await metaResp.json()).toEqual({ format: 'quantized-mesh-1.0' });

    const tileResp = await router.handleRequest(new Request('http://localhost/__pmtiles__/rgealti/0/0/0.terrain'));
    expect(tileResp.status).toBe(200);
    expect(tileResp.headers.get('Content-Type')).toBe('application/vnd.quantized-mesh');
    expect(tileResp.headers.get('Content-Encoding')).toBeNull();
    expect(new Uint8Array(await tileResp.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    const missResp = await router.handleRequest(new Request('http://localhost/__pmtiles__/rgealti/2/0/0.terrain'));
    expect(missResp.status).toBe(404);
  });

  it('caches decompressed tile bodies (gunzip once, even with the archive tile cache off)', async () => {
    const gzTerrain = new Uint8Array(gzipSync(new Uint8Array([1, 2, 3, 4])));
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: gzTerrain }],
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0' } },
      tileType: TileType.Custom,
      tileCompression: Compression.Gzip,
    });
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });

    // Count gunzips via the fallback decompressor (disable the native
    // stream so the fallback is the path taken), and disable the archive
    // tile cache so a repeat request must refetch the tile bytes — only
    // the router's decompressed-body cache can then avoid the gunzip.
    let gunzips = 0;
    const countingFallback = async (data: Uint8Array) => {
      gunzips++;
      return new Uint8Array(gunzipSync(data));
    };
    const router = new PMTilesSwRouter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      fullResponseCacheSize: 0,
      datasets: {
        rgealti: {
          url: 'https://cdn.example/rgealti.pmtiles',
          tileFormat: 'terrain',
          tileCacheSize: 0,
          decompressGzip: countingFallback,
        },
      },
    });

    const savedStream = stubbedGlobals.DecompressionStream;
    delete stubbedGlobals.DecompressionStream;
    try {
      const first = await router.handleRequest(
        new Request('http://localhost/__pmtiles__/rgealti/0/0/0.terrain'),
      );
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
      const gunzipsAfterFirst = gunzips;
      expect(gunzipsAfterFirst).toBeGreaterThan(0);

      const fetchesAfterFirst = mockFetch.mock.calls.length;
      const second = await router.handleRequest(
        new Request('http://localhost/__pmtiles__/rgealti/0/0/0.terrain'),
      );
      expect(new Uint8Array(await second.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
      // Tile bytes were refetched (archive cache off) …
      expect(mockFetch.mock.calls.length).toBeGreaterThan(fetchesAfterFirst);
      // … but not gunzipped again.
      expect(gunzips).toBe(gunzipsAfterFirst);
    } finally {
      stubbedGlobals.DecompressionStream = savedStream;
    }
  });
});

describe('installPMTilesResourceHook (Mode B)', () => {
  it('strips query strings like ?v=1.0.0 and returns ArrayBuffer when responseType is arraybuffer', async () => {
    const archiveBytes = buildPMTilesBuffer({
      tiles: [],
      metadata: {
        subtilesets: {
          'sub/10_1037_789.json': JSON.stringify({ root: { geometricError: 12 } }),
        },
      },
      tileType: TileType.Custom,
    });

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/buildings.pmtiles', tileFormat: 'glb' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    class FakeResource {
      constructor(public url: string) {}
      fetch(_options?: unknown) {
        return Promise.resolve('fallback');
      }
    }

    const uninstall = installPMTilesResourceHook(
      FakeResource as unknown as typeof import('cesium').Resource,
      new Map([['buildings', source]]),
    );

    try {
      const res = new FakeResource('pmtiles://buildings/sub/10_1037_789.json?v=1.0.0');
      const ab = (await res.fetch({ responseType: 'arraybuffer' })) as unknown as ArrayBuffer;
      expect(ab).toBeInstanceOf(ArrayBuffer);
      const parsed = JSON.parse(new TextDecoder().decode(ab));
      expect(parsed).toEqual({ root: { geometricError: 12 } });
    } finally {
      uninstall();
    }
  });

  it('caches decompressed GLB bodies but hands Cesium a defensive copy each time', async () => {
    const gzGlb = new Uint8Array(gzipSync(new Uint8Array([9, 8, 7, 6])));
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: gzGlb }],
      // PMTiles tile type 7 (glTF model); the library TileType enum only
      // covers the raster/vector kinds it decodes, so write the raw byte.
      tileType: 7 as TileType,
      tileCompression: Compression.Gzip,
    });
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });

    let gunzips = 0;
    const countingFallback = async (data: Uint8Array) => {
      gunzips++;
      return new Uint8Array(gunzipSync(data));
    };
    // tileCacheSize: 0 isolates the hook's decompressed-body cache.
    const source = new ShardedPMTilesSource(
      {
        url: 'https://cdn.example/buildings.pmtiles',
        tileFormat: 'glb',
        tileCacheSize: 0,
        decompressGzip: countingFallback,
      },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    class FakeResource {
      constructor(public url: string) {}
      fetch(_options?: unknown) {
        return Promise.resolve('fallback');
      }
    }
    const uninstall = installPMTilesResourceHook(
      FakeResource as unknown as typeof import('cesium').Resource,
      new Map([['buildings', source]]),
    );

    const savedStream = stubbedGlobals.DecompressionStream;
    delete stubbedGlobals.DecompressionStream;
    try {
      const req = () =>
        new FakeResource('pmtiles://buildings/0/0/0.glb').fetch({
          responseType: 'arraybuffer',
        }) as unknown as Promise<ArrayBuffer>;

      const first = await req();
      expect(new Uint8Array(first)).toEqual(new Uint8Array([9, 8, 7, 6]));
      const gunzipsAfterFirst = gunzips;
      expect(gunzipsAfterFirst).toBeGreaterThan(0);

      // Simulate a Cesium-side transfer/mutation of the handed-out buffer:
      // the cached copy must stay intact for the next request.
      new Uint8Array(first).fill(0);

      const second = await req();
      expect(new Uint8Array(second)).toEqual(new Uint8Array([9, 8, 7, 6]));
      expect(second).not.toBe(first);
      expect(gunzips).toBe(gunzipsAfterFirst);
    } finally {
      stubbedGlobals.DecompressionStream = savedStream;
      uninstall();
    }
  });
});

function zigZagEncode(n: number): number {
  return (n << 1) ^ (n >> 31);
}

describe('QuantizedMesh Decoder, MVT, warmup() & getStats()', () => {
  it('decodes quantized-mesh-1.0 binary with zig-zag vertices, high-water indices, and normals extension', () => {
    // 3 vertices forming 1 triangle + 6-byte oct-normals extension (id=1)
    const buf = new ArrayBuffer(88 + 4 + 3 * 3 * 2 + 4 + 3 * 2 + 4 * 4 + 5 + 6);
    const view = new DataView(buf);
    view.setFloat64(0, 100, true);
    view.setFloat32(24, -10.5, true);
    view.setFloat32(28, 250.25, true);
    view.setFloat64(56, 500, true);
    view.setUint32(88, 3, true); // vertexCount = 3

    let cursor = 92;
    const us = [0, 32767, 0];
    const vs = [0, 0, 32767];
    const hs = [100, 200, 150];
    for (const arr of [us, vs, hs]) {
      let prev = 0;
      for (const val of arr) {
        view.setUint16(cursor, zigZagEncode(val - prev) & 0xffff, true);
        prev = val;
        cursor += 2;
      }
    }

    view.setUint32(cursor, 1, true); // triangleCount = 1
    cursor += 4;
    // high-water encoded indices [0, 1, 2] -> codes [0, 0, 0]
    view.setUint16(cursor, 0, true);
    view.setUint16(cursor + 2, 0, true);
    view.setUint16(cursor + 4, 0, true);
    cursor += 6;

    // 4 empty edge index lists (west, south, east, north)
    for (let i = 0; i < 4; i++) {
      view.setUint32(cursor, 0, true);
      cursor += 4;
    }

    // Extension id=1 (oct-encoded normals), length=6
    view.setUint8(cursor, 1);
    view.setUint32(cursor + 1, 6, true);
    cursor += 5;
    new Uint8Array(buf, cursor, 6).set([1, 2, 3, 4, 5, 6]);

    const mesh = decodeQuantizedMesh(buf);
    expect(mesh.minimumHeight).toBeCloseTo(-10.5);
    expect(mesh.maximumHeight).toBeCloseTo(250.25);
    expect(Array.from(mesh.quantizedVertices)).toEqual([0, 32767, 0, 0, 0, 32767, 100, 200, 150]);
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2]);
    expect(Array.from(mesh.encodedNormals!)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('caches decoded quantized meshes in PMTilesTerrainProvider', async () => {
    // Minimal quantized-mesh-1.0 payload: 3 vertices, 1 triangle, no extensions.
    const meshBuf = new ArrayBuffer(88 + 4 + 3 * 3 * 2 + 4 + 3 * 2 + 4 * 4);
    const view = new DataView(meshBuf);
    view.setFloat32(24, -10.5, true);
    view.setFloat32(28, 250.25, true);
    view.setUint32(88, 3, true);
    let cursor = 92;
    for (const arr of [[0, 32767, 0], [0, 0, 32767], [100, 200, 150]] as const) {
      let prev = 0;
      for (const val of arr) {
        view.setUint16(cursor, zigZagEncode(val - prev) & 0xffff, true);
        prev = val;
        cursor += 2;
      }
    }
    view.setUint32(cursor, 1, true); cursor += 4;
    view.setUint16(cursor, 0, true); view.setUint16(cursor + 2, 0, true); view.setUint16(cursor + 4, 0, true);
    cursor += 6;
    for (let i = 0; i < 4; i++) { view.setUint32(cursor, 0, true); cursor += 4; }

    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: new Uint8Array(gzipSync(new Uint8Array(meshBuf))) }],
      tileCompression: Compression.Gzip,
      metadata: { 'layer.json': { format: 'quantized-mesh-1.0', scheme: 'tms' } },
    });
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });

    class FakeQuantizedMeshTerrainData {
      constructor(public readonly options: Record<string, unknown>) {}
    }
    const fakeCesium = {
      GeographicTilingScheme: class { readonly ellipsoid = {}; },
      Event: class { addEventListener(): void {} },
      Credit: class { constructor(public readonly text: string) {} },
      TileAvailability: class {
        addAvailableTileRange(): void {}
        isTileAvailable(): boolean { return true; }
      },
      TerrainProvider: { getEstimatedLevelZeroGeometricErrorForAHeightmap: () => 1000 },
      Cartesian3: class {
        constructor(public readonly x: number, public readonly y: number, public readonly z: number) {}
      },
      BoundingSphere: class {
        constructor(public readonly center: unknown, public readonly radius: number) {}
      },
      QuantizedMeshTerrainData: FakeQuantizedMeshTerrainData,
    };

    // tileCacheSize: 0 on the archive isolates the provider's mesh cache:
    // a second requestTileGeometry can only avoid the fetch via the mesh LRU.
    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/terrain.pmtiles', tileFormat: 'terrain', tileCacheSize: 0 },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );
    const provider = new PMTilesTerrainProvider({ source, cesium: fakeCesium as unknown as typeof import('cesium') });
    await provider.readyPromise;

    mockFetch.mockClear();
    const first = (await provider.requestTileGeometry(0, 0, 0)) as unknown as {
      options: {
        minimumHeight: number;
        maximumHeight: number;
        quantizedVertices: ArrayLike<number>;
      };
    };
    expect(first).toBeInstanceOf(FakeQuantizedMeshTerrainData);
    expect(first.options.minimumHeight).toBeCloseTo(-10.5);
    expect(first.options.maximumHeight).toBeCloseTo(250.25);
    expect(Array.from(first.options.quantizedVertices)).toEqual([0, 32767, 0, 0, 0, 32767, 100, 200, 150]);
    expect(mockFetch.mock.calls.length).toBe(1); // the single tile Range fetch

    const second = (await provider.requestTileGeometry(0, 0, 0)) as unknown as {
      options: { minimumHeight: number };
    };
    expect(second.options.minimumHeight).toBeCloseTo(-10.5);
    expect(mockFetch.mock.calls.length).toBe(1); // unchanged: mesh cache hit
  });

  it('serves MVT vector tiles via PMTilesSwRouter and tracks stats/warmup', async () => {
    const mvtPayload = new Uint8Array([0x1a, 0x05, 0x76, 0x65, 0x63, 0x74, 0x31]);
    const archiveBytes = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(1, 0, 1), data: mvtPayload }],
      tileType: TileType.Mvt,
      useLeafDir: true,
    });

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archiveBytes.byteLength - 1);
      return new Response(archiveBytes.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
      });
    });

    const source = new ShardedPMTilesSource(
      { url: 'https://cdn.example/vectors.pmtiles', tileFormat: 'mvt', yScheme: 'xyz' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    await source.warmup();
    expect(source.getStats().rangeRequests).toBe(1);

    await source.getTile(1, 0, 1, 'xyz');
    const callsAfterFirst = mockFetch.mock.calls.length;
    await source.getTile(1, 0, 1, 'xyz');
    const stats = source.getStats();
    expect(stats.tileRequests).toBe(2);
    expect(stats.leafCacheMisses).toBe(1);
    // Second read is served by the raw tile cache, so the leaf directory
    // is not even consulted (no extra hit) and no Range request is made.
    expect(stats.leafCacheHits).toBe(0);
    expect(mockFetch.mock.calls.length).toBe(callsAfterFirst);

    const router = new PMTilesSwRouter({
      fetchImpl: mockFetch as unknown as typeof fetch,
      datasets: { vectors: { url: 'https://cdn.example/vectors.pmtiles', tileFormat: 'mvt' } },
    });
    const resp = await router.handleRequest(new Request('http://localhost/__pmtiles__/vectors/1/0/1.mvt'));
    expect(resp.status).toBe(200);
    expect(resp.headers.get('Content-Type')).toBe('application/vnd.mapbox-vector-tile');
    expect(new Uint8Array(await resp.arrayBuffer())).toEqual(mvtPayload);
  });
});
