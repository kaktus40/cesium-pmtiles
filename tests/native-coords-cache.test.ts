/**
 * Non-regression tests for `NativeCoordsCache` (src/core/native-coords-cache):
 * per-pixel native-CRS coordinates computed by `computeTileNativeCoords` are
 * cached per tile so revisiting a Cesium imagery tile skips the O(width ×
 * height) lon/lat → native CRS projection loop.
 */
import { describe, expect, it } from 'vitest';
import { NativeCoordsCache } from '../src/core/native-coords-cache';

describe('NativeCoordsCache', () => {
  it('stores and returns entries with recency refresh on hit', () => {
    const cache = new NativeCoordsCache({ maxEntries: 2 });
    const entry1: any = { nativeCoords: new Float32Array([1, 2]), bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } };
    const entry2: any = { nativeCoords: new Float32Array([3, 4]), bbox: { minX: 2, minY: 2, maxX: 3, maxY: 3 } };
    const entry3: any = { nativeCoords: new Float32Array([5, 6]), bbox: { minX: 4, minY: 4, maxX: 5, maxY: 5 } };

    cache.set('a', entry1);
    cache.set('b', entry2);
    expect(cache.size).toBe(2);

    // Hit on 'a' refreshes its recency.
    expect(cache.get('a')).toBe(entry1);

    // Inserting 'c' evicts 'b' (least-recently-used), not 'a'.
    cache.set('c', entry3);
    expect(cache.get('a')).toBe(entry1);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBe(entry3);
    expect(cache.size).toBe(2);
  });

  it('returns undefined for missing keys', () => {
    const cache = new NativeCoordsCache();
    expect(cache.get('missing')).toBeUndefined();
  });

  it('overwrites an existing key without evicting others', () => {
    const cache = new NativeCoordsCache({ maxEntries: 1 });
    const e1: any = { nativeCoords: new Float32Array([1]), bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } };
    const e2: any = { nativeCoords: new Float32Array([2]), bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } };
    cache.set('a', e1);
    cache.set('a', e2);
    expect(cache.get('a')).toBe(e2);
    expect(cache.size).toBe(1);
  });

  it('delete and clear work as expected', () => {
    const cache = new NativeCoordsCache();
    const e: any = { nativeCoords: new Float32Array([1]), bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } };
    cache.set('a', e);
    expect(cache.delete('a')).toBe(true);
    expect(cache.delete('a')).toBe(false);
    expect(cache.size).toBe(0);

    cache.set('b', e);
    cache.set('c', e);
    expect(cache.size).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('with maxEntries 0 never caches', () => {
    const cache = new NativeCoordsCache({ maxEntries: 0 });
    const e: any = { nativeCoords: new Float32Array([1]), bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } };
    cache.set('a', e);
    expect(cache.size).toBe(0);
    expect(cache.get('a')).toBeUndefined();
  });
});
