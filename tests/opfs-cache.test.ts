import { describe, expect, it, vi } from 'vitest';
import { isOpfsSupported, OpfsRangeCache, RangeFetcher } from '../src/core';

/** Build an in-memory mock `FileSystemDirectoryHandle` tree for OPFS tests. */
function createMockOpfsRoot() {
  const dirs = new Map<string, Map<string, Uint8Array>>();

  const makeDirHandle = (store: Map<string, Uint8Array>) =>
    ({
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        if (!store.has(name) && !opts?.create) {
          const err = new Error(`File not found: ${name}`);
          err.name = 'NotFoundError';
          throw err;
        }
        if (!store.has(name)) {
          store.set(name, new Uint8Array(0));
        }
        return {
          getFile: async () => ({
            arrayBuffer: async () => {
              const bytes = store.get(name)!;
              return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            },
          }),
          createWritable: async () => {
            let pending = new Uint8Array(0);
            return {
              write: async (data: ArrayBuffer | Uint8Array) => {
                pending = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
              },
              close: async () => {
                store.set(name, pending);
              },
            };
          },
        };
      },
      removeEntry: async (name: string) => {
        store.delete(name);
      },
      keys: async function* () {
        for (const k of store.keys()) {
          yield k;
        }
      },
    }) as unknown as FileSystemDirectoryHandle;

  const rootHandle = {
    getDirectoryHandle: async (name: string) => {
      let store = dirs.get(name);
      if (!store) {
        store = new Map<string, Uint8Array>();
        dirs.set(name, store);
      }
      return makeDirHandle(store);
    },
  } as unknown as FileSystemDirectoryHandle;

  return { rootHandle, dirs };
}

describe('OpfsRangeCache', () => {
  it('stores, retrieves, and clears binary range entries with accurate stats', async () => {
    const { rootHandle } = createMockOpfsRoot();
    const cache = new OpfsRangeCache({
      directoryName: 'test-opfs',
      getDirectory: async () => rootHandle,
    });

    const miss = await cache.get('https://example.com/a.pmtiles|0-126|etag1');
    expect(miss).toBeNull();

    const payload = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    await cache.put('https://example.com/a.pmtiles|0-126|etag1', payload);

    const hit = await cache.get('https://example.com/a.pmtiles|0-126|etag1');
    expect(hit).not.toBeNull();
    expect(new Uint8Array(hit!)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));

    expect(cache.getStats()).toEqual({
      hits: 1,
      misses: 1,
      bytesWritten: 5,
      errors: 0,
    });

    await cache.clear();
    const afterClear = await cache.get('https://example.com/a.pmtiles|0-126|etag1');
    expect(afterClear).toBeNull();
  });

  it('skips empty buffers and entries exceeding maxEntryBytes', async () => {
    const { rootHandle } = createMockOpfsRoot();
    const cache = new OpfsRangeCache({
      maxEntryBytes: 4,
      getDirectory: async () => rootHandle,
    });

    await cache.put('empty', new ArrayBuffer(0));
    await cache.put('too-big', new Uint8Array([1, 2, 3, 4, 5]).buffer);

    expect(await cache.get('empty')).toBeNull();
    expect(await cache.get('too-big')).toBeNull();
    expect(cache.getStats().bytesWritten).toBe(0);
  });

  it('degrades gracefully when OPFS throws an error', async () => {
    const cache = new OpfsRangeCache({
      getDirectory: async () => {
        throw new Error('QuotaExceededError');
      },
    });

    await expect(cache.put('k', new Uint8Array([9]).buffer)).resolves.toBeUndefined();
    await expect(cache.get('k')).resolves.toBeNull();
    expect(cache.getStats().errors).toBeGreaterThanOrEqual(2);
  });

  it('integrates with RangeFetcher to serve subsequent reads without HTTP requests', async () => {
    const { rootHandle } = createMockOpfsRoot();
    const cache = new OpfsRangeCache({ getDirectory: async () => rootHandle });

    const body = new Uint8Array([10, 20, 30, 40]);
    const mockFetch = vi.fn(async () => {
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Range': 'bytes 0-3/100',
          ETag: '"v1"',
        },
      });
    });

    const fetcher1 = new RangeFetcher(mockFetch as unknown as typeof fetch, 4, cache);
    const first = await fetcher1.fetchRange('https://cdn.example/test.pmtiles', 0n, 3n, {
      etag: '"v1"',
    });
    expect(first?.status).toBe(206);
    expect(new Uint8Array(first!.data)).toEqual(body);
    expect(fetcher1.httpCallCount).toBe(1);

    // Allow the asynchronous cache write to settle.
    await new Promise((r) => setTimeout(r, 20));

    // A fresh RangeFetcher sharing the OPFS cache serves the range with 0 HTTP calls.
    const fetcher2 = new RangeFetcher(mockFetch as unknown as typeof fetch, 4, cache);
    const second = await fetcher2.fetchRange('https://cdn.example/test.pmtiles', 0n, 3n, {
      etag: '"v1"',
    });
    expect(second?.status).toBe(206);
    expect(new Uint8Array(second!.data)).toEqual(body);
    expect(fetcher2.httpCallCount).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports OPFS support as boolean in current runtime', () => {
    expect(typeof isOpfsSupported()).toBe('boolean');
  });
});
