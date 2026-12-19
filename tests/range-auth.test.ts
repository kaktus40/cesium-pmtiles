/**
 * Unit tests for RangeFetcher and ShardedPMTilesSource HTTP authentication
 * (`headers`, `signUrl` for presigned URLs, and 1-shot `401`/`403` `onUnauthorized` retry).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  HttpStatusError,
  RangeFetcher,
  ShardedPMTilesSource,
  TileType,
  zxyToTileId,
} from '../src/core';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

describe('RangeFetcher & ShardedPMTilesSource HTTP authentication', () => {
  it('merges dynamic headers without overriding Range and applies signUrl', async () => {
    const body = new Uint8Array([10, 20, 30, 40]);
    const seenUrls: string[] = [];
    const seenHeaders: Record<string, string>[] = [];

    const mockFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(String(url));
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-3/100' },
      });
    });

    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch, 4, undefined, {
      headers: async () => ({
        Authorization: 'Bearer tok-1',
        Range: 'bytes=999-999', // must not override actual Range header
      }),
      signUrl: (u) => `${u}?sig=abc`,
    });

    const res = await fetcher.fetchRange('https://cdn.example/data.pmtiles', 0n, 3n);
    expect(res?.status).toBe(206);
    expect(seenUrls).toEqual(['https://cdn.example/data.pmtiles?sig=abc']);
    expect(seenHeaders[0]).toEqual({
      Authorization: 'Bearer tok-1',
      Range: 'bytes=0-3',
    });
  });

  it('retries once via onUnauthorized on 401/403 and fails cleanly if still unauthorized', async () => {
    let token = 'expired';
    const body = new Uint8Array([42, 43]);

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth !== 'Bearer fresh') {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-1/10' },
      });
    });

    const onUnauthorized = vi.fn(async () => {
      token = 'fresh';
      return true;
    });

    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch, 4, undefined, {
      headers: () => ({ Authorization: `Bearer ${token}` }),
      onUnauthorized,
    });

    const ok = await fetcher.fetchRange('https://cdn.example/private.pmtiles', 0n, 1n);
    expect(new Uint8Array(ok!.data)).toEqual(body);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledWith({
      url: 'https://cdn.example/private.pmtiles',
      status: 401,
      attempt: 0,
    });

    // If token remains invalid, it must throw after 1 retry (no infinite loop).
    const always403 = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    const retrySpy = vi.fn(async () => true);
    const fetcher403 = new RangeFetcher(always403 as unknown as typeof fetch, 4, undefined, {
      onUnauthorized: retrySpy,
    });
    await expect(
      fetcher403.fetchRange('https://cdn.example/forbidden.pmtiles', 0n, 1n),
    ).rejects.toThrow(HttpStatusError);
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(always403).toHaveBeenCalledTimes(2);
  });

  it('forwards auth options from ShardedPMTilesSource for manifest and range reads', async () => {
    const tileBytes = new Uint8Array([7, 8, 9]);
    const archive = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(1, 0, 0), data: tileBytes }],
      tileType: TileType.Png,
    });
    const manifest = {
      version: 1,
      shard_count: 1,
      shards: [{ index: 0, url: 'data_p0.pmtiles' }],
    };

    let sig = 'old';
    const mockFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (!u.includes('sig=fresh') || auth !== 'Bearer ok') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (u.includes('.shards.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e), archive.byteLength - 1);
      return new Response(archive.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end}/${archive.byteLength}` },
      });
    });

    const source = new ShardedPMTilesSource(
      {
        url: 'https://cdn.example/data.shards.json',
        tileFormat: 'png',
        yScheme: 'xyz',
        headers: () => ({ Authorization: 'Bearer ok' }),
        signUrl: (u) => `${u}?sig=${sig}`,
        onUnauthorized: () => {
          sig = 'fresh';
          return true;
        },
      },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    const tile = await source.getTile(1, 0, 0, 'xyz');
    expect(new Uint8Array(tile!.data)).toEqual(tileBytes);
  });
});
