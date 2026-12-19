import { describe, expect, it, vi } from 'vitest';
import { fromStacItem, parseStacItem, StacItem } from '../src/core/stac';

describe('STAC Item COG resolver (stac.ts)', () => {
  it('resolves RGB, NIR, visual, bbox, and datetime via eo:bands common_name and fallback keys', () => {
    const item: StacItem = {
      id: 'S2B_31UDP_20240805',
      bbox: [1.9, 48.6, 3.4, 49.6],
      properties: { datetime: '2024-08-05T10:50:31Z' },
      assets: {
        visual: { href: 'TCI.tif' },
        red: { href: 'B04.tif', 'eo:bands': [{ common_name: 'red' }] },
        green: { href: 'B03.tif', 'eo:bands': [{ common_name: 'green' }] },
        blue: { href: 'B02.tif', 'eo:bands': [{ common_name: 'blue' }] },
        B08: { href: 'B08.tif' },
      },
    };

    const resolved = parseStacItem(item, {
      baseUrl: 'https://earth-search.example/items/S2B_31UDP/item.json',
    });
    expect(resolved.id).toBe('S2B_31UDP_20240805');
    expect(resolved.datetime).toBe('2024-08-05T10:50:31Z');
    expect(resolved.bbox).toEqual([1.9, 48.6, 3.4, 49.6]);
    expect(resolved.visualUrl).toBe('https://earth-search.example/items/S2B_31UDP/TCI.tif');
    expect(resolved.redUrl).toBe('https://earth-search.example/items/S2B_31UDP/B04.tif');
    expect(resolved.greenUrl).toBe('https://earth-search.example/items/S2B_31UDP/B03.tif');
    expect(resolved.blueUrl).toBe('https://earth-search.example/items/S2B_31UDP/B02.tif');
    expect(resolved.nirUrl).toBe('https://earth-search.example/items/S2B_31UDP/B08.tif');
  });

  it('fromStacItem fetches remote STAC JSON and throws on non-OK HTTP status', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('missing')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: 'item-1',
          assets: { B04: { href: 'https://cdn.example/B04.tif' } },
        }),
        { status: 200 },
      );
    });

    const ok = await fromStacItem('https://cdn.example/item.json', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ok.redUrl).toBe('https://cdn.example/B04.tif');

    await expect(
      fromStacItem('https://cdn.example/missing.json', {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 404/);
  });
});
