/**
 * Non-regression tests for the client-side COG metadata cache
 * (`src/core/cog-metadata-cache.ts`): `readCogMetadata` must be executed
 * at most once per URL, even when multiple providers call it concurrently
 * or sequentially.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import { CogMetadataCache, readCogMetadataCached } from '../src/core/cog-metadata-cache';

// Mock the decoder so we control parse counts without needing real COG bytes.
vi.mock('../src/core/cog-decoder', () => ({
  readCogMetadata: vi.fn(async (_url: string, _fetcher: RangeFetcher) =>
    ({ version: 'parsed' }) as unknown as Awaited<ReturnType<typeof readCogMetadata>>,
  ),
}));

import { readCogMetadata } from '../src/core/cog-decoder';
const mockReadCogMetadata = vi.mocked(readCogMetadata);

afterEach(() => {
  mockReadCogMetadata.mockClear();
  vi.restoreAllMocks();
});

describe('CogMetadataCache', () => {
  it('parses a URL only once across concurrent callers', async () => {
    const cache = new CogMetadataCache();
    const fetcher = new RangeFetcher();

    // Three concurrent callers for the same URL -> one parse.
    const [a, b, c] = await Promise.all([
      cache.getOrLoad('https://example.com/a.cog.tif', fetcher),
      cache.getOrLoad('https://example.com/a.cog.tif', fetcher),
      cache.getOrLoad('https://example.com/a.cog.tif', fetcher),
    ]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(mockReadCogMetadata).toHaveBeenCalledTimes(1);

    // A second sequential call for the same URL -> still one parse (cache hit).
    const d = await cache.getOrLoad('https://example.com/a.cog.tif', fetcher);
    expect(d).toEqual(a);
    expect(mockReadCogMetadata).toHaveBeenCalledTimes(1);

    // A different URL -> new parse.
    await cache.getOrLoad('https://example.com/b.cog.tif', fetcher);
    expect(mockReadCogMetadata).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(2);
  });

  it('self-evicts failed parses so the next caller retries', async () => {
    mockReadCogMetadata
      .mockImplementationOnce(async () => {
        throw new Error('transient parse failure');
      })
      .mockResolvedValue({ version: 'ok' } as unknown as Awaited<ReturnType<typeof readCogMetadata>>);

    const cache = new CogMetadataCache();
    const fetcher = new RangeFetcher();

    await expect(
      cache.getOrLoad('https://example.com/f.cog.tif', fetcher),
    ).rejects.toThrow('transient parse failure');
    expect(cache.size).toBe(0);

    const success = await cache.getOrLoad('https://example.com/f.cog.tif', fetcher);
    expect(success).toEqual({ version: 'ok' });
    expect(mockReadCogMetadata).toHaveBeenCalledTimes(2);
  });

  it('with maxEntries 0 never caches (re-parses every call)', async () => {
    const cache = new CogMetadataCache({ maxEntries: 0 });
    const fetcher = new RangeFetcher();

    await cache.getOrLoad('https://example.com/z.cog.tif', fetcher);
    await cache.getOrLoad('https://example.com/z.cog.tif', fetcher);
    expect(mockReadCogMetadata).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it('delete and clear work as expected', async () => {
    const cache = new CogMetadataCache();
    const fetcher = new RangeFetcher();

    await cache.getOrLoad('https://example.com/d.cog.tif', fetcher);
    expect(cache.delete('https://example.com/d.cog.tif')).toBe(true);
    expect(cache.delete('https://example.com/d.cog.tif')).toBe(false);
    expect(cache.size).toBe(0);

    await cache.getOrLoad('https://example.com/e.cog.tif', fetcher);
    await cache.getOrLoad('https://example.com/f.cog.tif', fetcher);
    expect(cache.size).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe('readCogMetadataCached (shared default cache)', () => {
  it('shares one default cache across callers without an explicit instance', async () => {
    const fetcher = new RangeFetcher();
    const [a, b] = await Promise.all([
      readCogMetadataCached('https://example.com/shared.cog.tif', fetcher),
      readCogMetadataCached('https://example.com/shared.cog.tif', fetcher),
    ]);
    expect(a).toEqual(b);
    expect(mockReadCogMetadata).toHaveBeenCalledTimes(1);
  });
});
