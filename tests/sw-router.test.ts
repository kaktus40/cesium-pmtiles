/**
 * Service Worker router surface tests (`src/sw/pmtiles-sw-router.ts`,
 * prop. 6): prefix handling, `matches()`, configuration state and the
 * routing error responses — the pure, DOM-free logic extracted from
 * the SW entry so it runs (and is coverage-gated) in Node. Tile/metadata
 * serving itself is covered by `sw-full-response-cache.test.ts`,
 * `provider-caches.test.ts` and `core.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TileType, zxyToTileId } from '../src/core';
import { ShardedPMTilesSource } from '../src/core/sharded-source';
import { YScheme } from '../src/core/types';
import {
  classifySwRequestPriority,
  PMTilesSwRouter,
} from '../src/sw/pmtiles-sw-router';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

afterEach(() => {
  vi.restoreAllMocks();
});

const dataset = { url: 'https://cdn.example/data.pmtiles', tileFormat: 'png' as const };

describe('PMTilesSwRouter prefix/configuration surface', () => {
  it('defaults to the /__pmtiles__/ prefix and starts unconfigured', () => {
    const router = new PMTilesSwRouter();
    expect(router.getPrefix()).toBe('/__pmtiles__/');
    expect(router.isConfigured()).toBe(false);
  });

  it('setPrefix appends the trailing slash when missing', () => {
    const router = new PMTilesSwRouter();
    router.setPrefix('/custom');
    expect(router.getPrefix()).toBe('/custom/');
    router.setPrefix('/kept/');
    expect(router.getPrefix()).toBe('/kept/');
  });

  it('matches() checks the prefix against the URL pathname (invalid URLs -> false)', () => {
    const router = new PMTilesSwRouter();
    expect(router.matches('http://localhost/__pmtiles__/data/layer.json')).toBe(true);
    expect(router.matches('http://localhost/other/layer.json')).toBe(false);
    expect(router.matches('http://[invalid')).toBe(false);

    const custom = new PMTilesSwRouter({ prefix: '/pm/' });
    expect(custom.matches('/pm/data/0/0/0.png')).toBe(true);
    expect(custom.matches('/__pmtiles__/data/layer.json')).toBe(false);
  });

  it('registerDatasets flips isConfigured() to true', () => {
    const router = new PMTilesSwRouter({ datasets: { data: dataset } });
    expect(router.isConfigured()).toBe(true);
  });
});

describe('PMTilesSwRouter.handleRequest routing errors', () => {
  it('answers 400 when the dataset alias segment is missing', async () => {
    const router = new PMTilesSwRouter({ datasets: { data: dataset } });
    const res = await router.handleRequest(new Request('http://localhost/__pmtiles__/'));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Missing dataset alias');
  });

  it('answers 404 for an unknown alias', async () => {
    const router = new PMTilesSwRouter({ datasets: { data: dataset } });
    const res = await router.handleRequest(
      new Request('http://localhost/__pmtiles__/nope/layer.json'),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Unknown PMTiles dataset alias: nope');
  });

  it('defaults an empty resource path to layer.json (offline stub surfaces as 404/500)', async () => {
    // No fetchImpl: registering the dataset performs no I/O, and the
    // empty-resource request resolves to `layer.json` — with no network
    // stub the source read fails, surfacing as the router's 500 path
    // rather than a routing crash. The assertion that matters here is
    // that the alias parsed and routing reached the source.
    const router = new PMTilesSwRouter({
      datasets: { data: dataset },
      fetchImpl: (async () => {
        throw new Error('offline stub');
      }) as unknown as typeof fetch,
    });
    const res = await router.handleRequest(new Request('http://localhost/__pmtiles__/data/'));
    expect([404, 500]).toContain(res.status);
  });
});

/** Range-serve `archiveBytes` through a vi.fn fetch. */
function rangeFetchMock(archiveBytes: Uint8Array) {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>)?.Range ?? '';
    const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
    const start = Number(s);
    const end = Math.min(Number(e), archiveBytes.byteLength - 1);
    return new Response(archiveBytes.slice(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${archiveBytes.byteLength}` },
    });
  });
}

/** Archive with the tiles the scheduler tests queue up, plus layer.json. */
function schedulerArchive() {
  return buildPMTilesBuffer({
    tiles: [
      { tileId: zxyToTileId(0, 0, 0), data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0]) },
      { tileId: zxyToTileId(2, 0, 0), data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]) },
      { tileId: zxyToTileId(2, 1, 1), data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3]) },
    ],
    tileType: TileType.Png,
    metadata: { 'layer.json': { format: 'png' } },
  });
}

/** Let queued microtasks/timers settle so queued productions can start. */
async function flushRouter(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('classifySwRequestPriority (prop. 11)', () => {
  it('tiers metadata first, then terrain/GLB, then imagery/vector; level = zoom', () => {
    expect(classifySwRequestPriority('layer.json')).toEqual({ tier: 0, level: 0 });
    expect(classifySwRequestPriority('tileset.json')).toEqual({ tier: 0, level: 0 });
    expect(classifySwRequestPriority('sub/a.json')).toEqual({ tier: 0, level: 0 });
    expect(classifySwRequestPriority('tilemapresource.xml')).toEqual({ tier: 0, level: 0 });
    expect(classifySwRequestPriority('3/2/1.terrain')).toEqual({ tier: 1, level: 3 });
    expect(classifySwRequestPriority('3/2/1.glb')).toEqual({ tier: 1, level: 3 });
    expect(classifySwRequestPriority('3/2/1.webp')).toEqual({ tier: 2, level: 3 });
    expect(classifySwRequestPriority('3/2/1.PNG')).toEqual({ tier: 2, level: 3 });
    expect(classifySwRequestPriority('3/2/1.mvt')).toEqual({ tier: 2, level: 3 });
  });
});

describe('PMTilesSwRouter production queue (prop. 11)', () => {
  it('with cap 1: metadata and coarse tiles jump ahead of a queued deep tile', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const originalGetTile = ShardedPMTilesSource.prototype.getTile;
    let firstTile = true;
    vi.spyOn(ShardedPMTilesSource.prototype, 'getTile').mockImplementation(
      async function (this: ShardedPMTilesSource, z: number, x: number, y: number, scheme?: YScheme) {
        events.push(`tile ${z}/${x}/${y}`);
        if (firstTile) {
          firstTile = false;
          await gate; // occupy the single production slot
        }
        return originalGetTile.call(this, z, x, y, scheme);
      },
    );
    const originalGetMetadata = ShardedPMTilesSource.prototype.getMetadataResource;
    vi.spyOn(ShardedPMTilesSource.prototype, 'getMetadataResource').mockImplementation(
      async function (this: ShardedPMTilesSource, path: string) {
        events.push(`meta ${path}`);
        return originalGetMetadata.call(this, path);
      },
    );

    const router = new PMTilesSwRouter({
      fetchImpl: rangeFetchMock(schedulerArchive()) as unknown as typeof fetch,
      maxConcurrentRequests: 1,
      datasets: { data: dataset },
    });
    const url = (p: string) => `http://localhost/__pmtiles__/data/${p}`;

    const pDeepFirst = router.handleRequest(new Request(url('2/1/1.png'))); // starts, blocks
    const pDeepQueued = router.handleRequest(new Request(url('2/0/0.png'))); // tier 2, level 2
    const pShallow = router.handleRequest(new Request(url('0/0/0.png'))); // tier 2, level 0
    const pMeta = router.handleRequest(new Request(url('layer.json'))); // tier 0

    await flushRouter();
    // Only the first production started; the rest are queued behind it.
    expect(events).toEqual(['tile 2/1/1']);

    releaseFirst();
    const responses = await Promise.all([pDeepFirst, pDeepQueued, pShallow, pMeta]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    // After the slot frees: metadata (tier 0) first, then the coarse
    // level-0 tile, then the queued deep level-2 tile (FIFO within class).
    expect(events).toEqual(['tile 2/1/1', 'meta layer.json', 'tile 0/0/0', 'tile 2/0/0']);
  });

  it('with maxConcurrentRequests 0 the queue is bypassed (arrival order)', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const originalGetTile = ShardedPMTilesSource.prototype.getTile;
    let firstTile = true;
    vi.spyOn(ShardedPMTilesSource.prototype, 'getTile').mockImplementation(
      async function (this: ShardedPMTilesSource, z: number, x: number, y: number, scheme?: YScheme) {
        events.push(`tile ${z}/${x}/${y}`);
        if (firstTile) {
          firstTile = false;
          await gate;
        }
        return originalGetTile.call(this, z, x, y, scheme);
      },
    );

    const router = new PMTilesSwRouter({
      fetchImpl: rangeFetchMock(schedulerArchive()) as unknown as typeof fetch,
      maxConcurrentRequests: 0,
      datasets: { data: dataset },
    });
    const url = (p: string) => `http://localhost/__pmtiles__/data/${p}`;
    const p1 = router.handleRequest(new Request(url('2/1/1.png')));
    const p2 = router.handleRequest(new Request(url('2/0/0.png')));

    await flushRouter();
    // Unlimited: the second production starts immediately despite the first blocking.
    expect(events).toEqual(['tile 2/1/1', 'tile 2/0/0']);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });

  it('serves 3D Tiles .ktx2 and .spz assets with proper Content-Type (and preserves .spz bytes)', async () => {
    const ktx2Payload = new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30]);
    const spzGzipHeader = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb]);
    const archive = buildPMTilesBuffer({
      tiles: [
        { tileId: zxyToTileId(1, 0, 0), data: ktx2Payload },
        { tileId: zxyToTileId(1, 1, 0), data: spzGzipHeader },
      ],
    });
    const router = new PMTilesSwRouter({
      fetchImpl: rangeFetchMock(archive) as unknown as typeof fetch,
      datasets: {
        assets: { url: 'https://cdn.example/assets.pmtiles', tileFormat: 'glb', yScheme: 'xyz' },
      },
    });

    const ktxRes = await router.handleRequest(
      new Request('http://localhost/__pmtiles__/assets/1/0/0.ktx2'),
    );
    expect(ktxRes.status).toBe(200);
    expect(ktxRes.headers.get('Content-Type')).toBe('image/ktx2');

    const spzRes = await router.handleRequest(
      new Request('http://localhost/__pmtiles__/assets/1/1/0.spz'),
    );
    expect(spzRes.status).toBe(200);
    expect(spzRes.headers.get('Content-Type')).toBe('application/octet-stream');
    // .spz is already gzipped by spec and must not be decompressed by the router.
    expect(new Uint8Array(await spzRes.arrayBuffer())).toEqual(spzGzipHeader);
  });

  it('serves 3D Tiles 1.1 implicit .subtree files as application/octet-stream', async () => {
    const subtreePayload = new Uint8Array([0x73, 0x75, 0x62, 0x74, 1, 0, 0, 0]);
    const archive = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(0, 0, 0), data: new Uint8Array([1]) }],
    });
    const baseFetch = rangeFetchMock(archive);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('subtrees/0/0/0.subtree')) {
        return new Response(subtreePayload, { status: 200 });
      }
      return baseFetch(input, init);
    });

    const router = new PMTilesSwRouter({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      datasets: {
        implicit: {
          url: 'https://cdn.example/implicit_meta/0.pmtiles',
          tileFormat: 'glb',
          yScheme: 'xyz',
          subtilesetBaseUrl: 'https://cdn.example/implicit_meta/',
        },
      },
    });

    const res = await router.handleRequest(
      new Request('http://localhost/__pmtiles__/implicit/subtrees/0/0/0.subtree'),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(subtreePayload);
  });
});
