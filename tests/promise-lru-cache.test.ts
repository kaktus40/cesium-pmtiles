/**
 * Unit tests for the shared `PromiseLruCache` (core/promise-lru-cache),
 * the `toStandaloneArrayBuffer` helper (core/array-buffer), and the
 * neighbour-prefetch helpers (cesium/tile-prefetch). These pin the exact
 * semantics every provider/archive/SW cache now inherits: coalescing,
 * true-LRU recency, failure/absence self-eviction, `onEvict` release,
 * prefix invalidation, and disabled-at-zero behaviour.
 */
import { describe, expect, it, vi } from 'vitest';
import { PromiseLruCache, toStandaloneArrayBuffer } from '../src/core';
import {
  neighborTileCoords,
  scheduleTilePrefetch,
  tileGridBounds,
} from '../src/cesium/tile-prefetch';

describe('PromiseLruCache', () => {
  it('coalesces concurrent loads and caches the resolved value', async () => {
    const cache = new PromiseLruCache<number>(10);
    let calls = 0;
    const producer = async () => {
      calls++;
      return 42;
    };
    const [a, b] = await Promise.all([
      cache.getOrLoad('k', producer),
      cache.getOrLoad('k', producer),
    ]);
    const c = await cache.getOrLoad('k', producer);
    expect([a, b, c]).toEqual([42, 42, 42]);
    expect(calls).toBe(1);
    expect(cache.size).toBe(1);
  });

  it('evicts least-recently-used entries and refreshes recency on hits', async () => {
    const evicted: number[] = [];
    const cache = new PromiseLruCache<number>(2, {
      onEvict: (value) => evicted.push(value),
    });
    const load = (v: number) => async () => v;
    await cache.getOrLoad('a', load(1));
    await cache.getOrLoad('b', load(2));
    // Touch 'a' so 'b' becomes least-recently-used, then insert 'c'.
    await cache.getOrLoad('a', load(99));
    await cache.getOrLoad('c', load(3));
    expect(cache.size).toBe(2);
    // Eviction is notified once the evicted promise settles (microtask).
    await Promise.resolve();
    expect(evicted).toEqual([2]);
    // 'a' survived (producer would have returned 99), 'b' reloads.
    await expect(cache.getOrLoad('a', load(99))).resolves.toBe(1);
    await expect(cache.getOrLoad('b', load(2))).resolves.toBe(2);
  });

  it('self-evicts rejections so the next caller retries', async () => {
    const cache = new PromiseLruCache<number>(10);
    let attempts = 0;
    const flaky = async () => {
      attempts++;
      if (attempts === 1) throw new Error('boom');
      return 7;
    };
    await expect(cache.getOrLoad('k', flaky)).rejects.toThrow('boom');
    expect(cache.size).toBe(0);
    await expect(cache.getOrLoad('k', flaky)).resolves.toBe(7);
    expect(attempts).toBe(2);
  });

  it('evicts resolved values rejected by isCacheable (absence sentinels)', async () => {
    const cache = new PromiseLruCache<string | null>(10, {
      isCacheable: (value) => value !== null,
    });
    let calls = 0;
    const absent = async (): Promise<string | null> => {
      calls++;
      return null;
    };
    await expect(cache.getOrLoad('missing', absent)).resolves.toBeNull();
    await expect(cache.getOrLoad('missing', absent)).resolves.toBeNull();
    expect(calls).toBe(2); // retried, not replayed
  });

  it('caches resolved null by default (absent subtilesets/metadata)', async () => {
    const cache = new PromiseLruCache<string | null>(10);
    let calls = 0;
    const absent = async (): Promise<string | null> => {
      calls++;
      return null;
    };
    await cache.getOrLoad('missing', absent);
    await cache.getOrLoad('missing', absent);
    expect(calls).toBe(1);
  });

  it('normalises synchronous producer throws to rejections', async () => {
    const cache = new PromiseLruCache<number>(10);
    await expect(
      cache.getOrLoad('k', () => {
        throw new Error('sync boom');
      }),
    ).rejects.toThrow('sync boom');
    expect(cache.size).toBe(0);
  });

  it('with capacity 0 never caches', async () => {
    const cache = new PromiseLruCache<number>(0);
    let calls = 0;
    const producer = async () => ++calls;
    await expect(cache.getOrLoad('k', producer)).resolves.toBe(1);
    await expect(cache.getOrLoad('k', producer)).resolves.toBe(2);
    expect(cache.size).toBe(0);
  });

  it('deleteByPrefix and clear notify onEvict exactly once per entry', async () => {
    const evicted: number[] = [];
    const cache = new PromiseLruCache<number>(10, {
      onEvict: (value) => evicted.push(value),
    });
    await cache.getOrLoad('alias:a', async () => 1);
    await cache.getOrLoad('alias:b', async () => 2);
    await cache.getOrLoad('other:c', async () => 3);

    expect(cache.deleteByPrefix('alias:')).toBe(2);
    expect(cache.size).toBe(1);
    expect(cache.delete('other:c')).toBe(true);
    expect(cache.delete('other:c')).toBe(false);
    cache.clear();
    await Promise.resolve();
    expect([...evicted].sort()).toEqual([1, 2, 3]);
  });

  it('swallows onEvict errors', async () => {
    const cache = new PromiseLruCache<number>(1, {
      onEvict: () => {
        throw new Error('hook boom');
      },
    });
    await cache.getOrLoad('a', async () => 1);
    // Evicting 'a' fires the throwing hook; the load must succeed regardless.
    await expect(cache.getOrLoad('b', async () => 2)).resolves.toBe(2);
    cache.delete('b');
    await Promise.resolve();
  });
});

describe('toStandaloneArrayBuffer', () => {
  it('returns the backing buffer zero-copy when the view spans it', () => {
    const view = new Uint8Array([1, 2, 3]);
    expect(toStandaloneArrayBuffer(view)).toBe(view.buffer);
  });

  it('copies exactly the viewed bytes for partial views', () => {
    const backing = new Uint8Array([0, 9, 8, 7, 0]);
    const view = backing.subarray(1, 4);
    const out = toStandaloneArrayBuffer(view);
    expect(Array.from(new Uint8Array(out))).toEqual([9, 8, 7]);
    expect(out.byteLength).toBe(3);
  });
});

describe('tile-prefetch helpers', () => {
  it('lists only in-bounds orthogonal neighbours', () => {
    const coords = neighborTileCoords(0, 0, 3, { minX: 0, maxX: 7, minY: 0, maxY: 7 });
    expect(coords).toEqual([
      { x: 1, y: 0, level: 3 },
      { x: 0, y: 1, level: 3 },
    ]);
    const interior = neighborTileCoords(4, 4, 3, { minX: 0, maxX: 7, minY: 0, maxY: 7 });
    expect(interior).toHaveLength(4);
  });

  it('derives grid bounds from the scheme, with geographic/web-mercator fallbacks', () => {
    expect(tileGridBounds(undefined, 2, 'web-mercator')).toEqual({
      minX: 0,
      maxX: 3,
      minY: 0,
      maxY: 3,
    });
    // Geographic level 0 is the 2x1 half-turn split.
    expect(tileGridBounds(undefined, 0, 'geographic')).toEqual({
      minX: 0,
      maxX: 1,
      minY: 0,
      maxY: 0,
    });
    const scheme = {
      getNumberOfXTilesAtLevel: () => 5,
      getNumberOfYTilesAtLevel: () => 3,
    };
    expect(tileGridBounds(scheme, 9, 'geographic')).toEqual({
      minX: 0,
      maxX: 4,
      minY: 0,
      maxY: 2,
    });
  });

  it('schedules loads on a microtask and swallows failures', async () => {
    const load = vi.fn(async (x: number) => {
      if (x === 1) throw new Error('speculative failure');
      return x;
    });
    scheduleTilePrefetch(
      [
        { x: 0, y: 0, level: 1 },
        { x: 1, y: 0, level: 1 },
      ],
      load,
    );
    // Not run synchronously: the triggering tile is never delayed.
    expect(load).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(load).toHaveBeenCalledTimes(2);
    // Empty schedules are no-ops.
    scheduleTilePrefetch([], load);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
