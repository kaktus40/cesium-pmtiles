/**
 * `installPMTilesResourceHook` branch tests (coverage gate item 5):
 * the core suite already covers subtileset arraybuffer responses and
 * the gzip GLB decompression cache against real archives; these tests
 * pin the remaining routing branches with a stub source — delegation
 * for non-`pmtiles://` URLs, unknown aliases, metadata-resource
 * responseType handling (object/string × json/text/arraybuffer),
 * subtileset text/json and not-found errors, tile scheme selection,
 * defensive copies, and uninstall.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PMTilesRegistry,
  installPMTilesResourceHook,
} from '../src/cesium/resource-hook';

class FakeResource {
  constructor(public url: string) {}
  fetch(_options?: unknown): Promise<unknown> {
    return Promise.resolve('original-fetch');
  }
}

interface StubSource {
  config: { decompressGzip?: unknown };
  getTile: ReturnType<typeof vi.fn>;
  getSubtileset: ReturnType<typeof vi.fn>;
  getMetadataResource: ReturnType<typeof vi.fn>;
}

function stubSource(overrides: Partial<StubSource> = {}): StubSource {
  return {
    config: {},
    getTile: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]).buffer, isGzipped: false })),
    getSubtileset: vi.fn(async () => ({ data: new TextEncoder().encode('{"sub":true}') })),
    getMetadataResource: vi.fn(async () => ({ asset: { version: '1.0' } })),
    ...overrides,
  };
}

let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.restoreAllMocks();
});

/** Install the hook for `registry` and return a fetcher for `url`. */
function hookedFetch(registry: Map<string, unknown>) {
  uninstall = installPMTilesResourceHook(
    FakeResource as unknown as typeof import('cesium').Resource,
    registry as unknown as PMTilesRegistry,
  );
  return (url: string, options?: unknown) => new FakeResource(url).fetch(options);
}

describe('installPMTilesResourceHook branches', () => {
  it('delegates non-pmtiles:// URLs to the original fetch', async () => {
    const fetchFor = hookedFetch(new Map([['data', { source: stubSource() }]]));
    await expect(fetchFor('https://example.test/tileset.json')).resolves.toBe('original-fetch');
  });

  it('rejects unknown aliases with an explicit error', async () => {
    const fetchFor = hookedFetch(new Map([['known', { source: stubSource() }]]));
    await expect(fetchFor('pmtiles://nope/tileset.json')).rejects.toThrow(/Unknown pmtiles:\/\/ dataset alias: nope/);
  });

  it('serves metadata resources as object, parsed JSON, text, or bytes', async () => {
    const source = stubSource();
    const fetchFor = hookedFetch(new Map([['data', { source }]]));

    // Object metadata: json returns it as-is, default stringifies,
    // arraybuffer encodes the JSON text.
    await expect(fetchFor('pmtiles://data/tileset.json', { responseType: 'json' }))
      .resolves.toEqual({ asset: { version: '1.0' } });
    await expect(fetchFor('pmtiles://data/tileset.json')).resolves.toBe('{"asset":{"version":"1.0"}}');
    const bytes = (await fetchFor('pmtiles://data/tileset.json', { responseType: 'arraybuffer' })) as ArrayBuffer;
    expect(new TextDecoder().decode(bytes)).toBe('{"asset":{"version":"1.0"}}');

    // String metadata: json parses it, default returns it raw.
    source.getMetadataResource.mockResolvedValue('{"a":1}');
    await expect(fetchFor('pmtiles://data/tileset.json', { responseType: 'json' })).resolves.toEqual({ a: 1 });
    await expect(fetchFor('pmtiles://data/tileset.json')).resolves.toBe('{"a":1}');
    expect(source.getMetadataResource).toHaveBeenCalledWith('tileset.json');
  });

  it('defaults a bare alias URL to tileset.json and decodes the alias', async () => {
    const source = stubSource();
    const fetchFor = hookedFetch(new Map([['my data', { source }]]));
    await fetchFor('pmtiles://my%20data');
    await fetchFor('pmtiles://my%20data/');
    expect(source.getMetadataResource).toHaveBeenCalledWith('tileset.json');
    expect(source.getMetadataResource).toHaveBeenCalledTimes(2);
  });

  it('throws when a metadata resource is missing', async () => {
    const source = stubSource({ getMetadataResource: vi.fn(async () => undefined) });
    const fetchFor = hookedFetch(new Map([['data', { source }]]));
    await expect(fetchFor('pmtiles://data/missing.json')).rejects.toThrow(/metadata resource not found: missing\.json/);
  });

  it('serves subtilesets as text or parsed JSON and throws when missing', async () => {
    const source = stubSource();
    const fetchFor = hookedFetch(new Map([['data', { source }]]));
    await expect(fetchFor('pmtiles://data/sub/a.json')).resolves.toBe('{"sub":true}');
    await expect(fetchFor('pmtiles://data/sub/a.json', { responseType: 'json' })).resolves.toEqual({ sub: true });
    expect(source.getSubtileset).toHaveBeenCalledWith('sub/a.json');

    source.getSubtileset.mockResolvedValue(undefined);
    await expect(fetchFor('pmtiles://data/sub/missing.json')).rejects.toThrow(/subtileset not found: sub\/missing\.json/);
  });

  it('passes the registry Y scheme (or extension default) to getTile and copies bytes', async () => {
    const shared = new Uint8Array([4, 5, 6]);
    const source = stubSource({
      getTile: vi.fn(async () => ({ data: shared.buffer, isGzipped: false })),
    });
    const fetchFor = hookedFetch(new Map([['data', { source, requestYScheme: 'tms' }]]));

    const first = (await fetchFor('pmtiles://data/3/2/1.png')) as ArrayBuffer;
    expect(source.getTile).toHaveBeenCalledWith(3, 2, 1, 'tms');
    expect(new Uint8Array(first)).toEqual(new Uint8Array([4, 5, 6]));

    // Mutating the handed-out buffer must not corrupt the source bytes.
    new Uint8Array(first).fill(0);
    const second = (await fetchFor('pmtiles://data/3/2/1.png')) as ArrayBuffer;
    expect(new Uint8Array(second)).toEqual(new Uint8Array([4, 5, 6]));
    expect(second).not.toBe(first);
  });

  it('defaults terrain tiles to TMS and throws for missing tiles', async () => {
    const source = stubSource({
      getTile: vi.fn(async () => ({ data: new Uint8Array([7]).buffer, isGzipped: false })),
    });
    const fetchFor = hookedFetch(new Map([['data', { source }]]));
    await fetchFor('pmtiles://data/1/0/0.terrain');
    expect(source.getTile).toHaveBeenCalledWith(1, 0, 0, 'tms');

    source.getTile.mockResolvedValue(undefined);
    await expect(fetchFor('pmtiles://data/1/2/3.png')).rejects.toThrow(/tile not found: 1\/2\/3\.png/);
  });

  it('uninstall restores the original fetch', async () => {
    const fetchFor = hookedFetch(new Map([['data', { source: stubSource() }]]));
    await expect(fetchFor('pmtiles://data/tileset.json', { responseType: 'json' }))
      .resolves.toEqual({ asset: { version: '1.0' } });
    uninstall?.();
    uninstall = undefined;
    await expect(fetchFor('pmtiles://data/tileset.json')).resolves.toBe('original-fetch');
  });
});
