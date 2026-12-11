/**
 * Non-regression tests for HTTP Range coalescing in `RangeFetcher`
 * (`src/core/range-fetcher.ts`): when `coalesceMs > 0`, concurrent ranges
 * on the same URL that are adjacent or overlapping are merged into a single
 * HTTP request; when `coalesceMs` is 0 (default), each `fetchRange` makes
 * its own request (previous behaviour preserved).
 *
 * Batches are flushed explicitly via `flushCoalescingBatches()` for
 * deterministic tests (in production they flush automatically after
 * `coalesceMs` ms).
 */
import { describe, expect, it, vi } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';

/** Buffer of sequential bytes so we can verify slicing correctness. */
const testBuffer = new Uint8Array(10000);
for (let i = 0; i < testBuffer.length; i++) testBuffer[i] = i % 256;

/** Build a fetch mock that answers ranged slices with 206. */
function makeFetchMock() {
  const lastRanges: string[] = [];
  const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers as Record<string, string>) || {};
    const rangeHeader = headers['Range'] || '';
    lastRanges.push(rangeHeader);
    const match = /bytes=(\d+)-(\d+)/.exec(rangeHeader);
    if (!match) {
      return new Response(null, { status: 400 });
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = testBuffer.slice(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${testBuffer.length}`,
        'Content-Length': String(slice.length),
      },
    });
  });
  return { mockFetch, get ranges() { return lastRanges; } };
}

/** Flush pending coalescing batches and drain microtasks. */
async function flush(fetcher: RangeFetcher): Promise<void> {
  fetcher.flushCoalescingBatches();
  // Drain the microtask chain: flushBatch -> serveGroup -> executeWithRetry
  // -> executeOnce -> fetchImpl -> mockFetch -> resolve entries.
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe('RangeFetcher coalescing', () => {
  it('without coalescing (default), each fetchRange makes its own request', async () => {
    const { mockFetch } = makeFetchMock();
    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);

    const [a, b, c] = await Promise.all([
      fetcher.fetchRange('https://example.com/data.bin', 0n, 99n),
      fetcher.fetchRange('https://example.com/data.bin', 100n, 199n),
      fetcher.fetchRange('https://example.com/data.bin', 200n, 299n),
    ]);

    expect(fetcher.httpCallCount).toBe(3);
    expect(new Uint8Array(a!.data as ArrayBuffer)[0]).toBe(0);
    expect(new Uint8Array(a!.data as ArrayBuffer)[99]).toBe(99);
    expect(new Uint8Array(b!.data as ArrayBuffer)[0]).toBe(100);
    expect(new Uint8Array(c!.data as ArrayBuffer)[99]).toBe(43); // 299 % 256
  });

  it('with coalescing, adjacent ranges merge into one request', async () => {
    const { mockFetch } = makeFetchMock();
    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);

    const promises = [
      fetcher.fetchRange('https://example.com/data.bin', 0n, 99n, { coalesceMs: 10 }),
      fetcher.fetchRange('https://example.com/data.bin', 100n, 199n, { coalesceMs: 10 }),
      fetcher.fetchRange('https://example.com/data.bin', 200n, 299n, { coalesceMs: 10 }),
    ];

    await flush(fetcher);
    const [a, b, c] = await Promise.all(promises);

    // One merged request for bytes 0-299 instead of three separate requests.
    expect(fetcher.httpCallCount).toBe(1);

    // Each caller still receives exactly its own slice.
    expect(new Uint8Array(a!.data as ArrayBuffer)[0]).toBe(0);
    expect(new Uint8Array(a!.data as ArrayBuffer)[99]).toBe(99);
    expect(new Uint8Array(b!.data as ArrayBuffer)[0]).toBe(100);
    expect(new Uint8Array(b!.data as ArrayBuffer)[99]).toBe(199);
    expect(new Uint8Array(c!.data as ArrayBuffer)[0]).toBe(200);
    expect(new Uint8Array(c!.data as ArrayBuffer)[99]).toBe(43); // 299 % 256
  });

  it('non-adjacent ranges are not merged', async () => {
    const { mockFetch } = makeFetchMock();
    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);

    const promises = [
      fetcher.fetchRange('https://example.com/data.bin', 0n, 99n, { coalesceMs: 10 }),
      fetcher.fetchRange('https://example.com/data.bin', 500n, 599n, { coalesceMs: 10 }),
    ];

    await flush(fetcher);
    await Promise.all(promises);

    expect(fetcher.httpCallCount).toBe(2);
  });

  it('ranges whose union exceeds maxCoalescedBytes are not merged', async () => {
    const { mockFetch } = makeFetchMock();
    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);

    // Two 40 KiB ranges adjacent: union = 80 KiB > default 64 KiB cap.
    const promises = [
      fetcher.fetchRange('https://example.com/data.bin', 0n, 40959n, { coalesceMs: 10 }),
      fetcher.fetchRange('https://example.com/data.bin', 40960n, 81919n, { coalesceMs: 10 }),
    ];

    await flush(fetcher);
    await Promise.all(promises);

    expect(fetcher.httpCallCount).toBe(2);
  });

  it('overlapping ranges are merged', async () => {
    const { mockFetch } = makeFetchMock();
    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);

    const promises = [
      fetcher.fetchRange('https://example.com/data.bin', 0n, 150n, { coalesceMs: 10 }),
      fetcher.fetchRange('https://example.com/data.bin', 100n, 250n, { coalesceMs: 10 }),
    ];

    await flush(fetcher);
    await Promise.all(promises);

    expect(fetcher.httpCallCount).toBe(1);
  });

  it('passes priority hint to the underlying fetch', async () => {
    const { mockFetch } = makeFetchMock();
    const fetcher = new RangeFetcher(mockFetch as unknown as typeof fetch);

    await fetcher.fetchRange('https://example.com/data.bin', 0n, 99n, {
      priority: 'high',
    });
    await fetcher.fetchRange('https://example.com/data.bin', 100n, 199n, {
      priority: 'low',
    });

    await flush(fetcher);

    expect(mockFetch.mock.calls[0]![1]?.priority).toBe('high');
    expect(mockFetch.mock.calls[1]![1]?.priority).toBe('low');
  });
});
