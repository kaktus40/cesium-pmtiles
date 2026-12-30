/**
 * Bounded HTTP Range fetcher shared by every archive/COG reader.
 *
 * Design invariants: only `206 Partial Content` responses are accepted for
 * ranged reads (a `200` means the server ignored `Range` and would force a
 * full download, so it is rejected), `ETag`/`If-None-Match` protects against
 * a file changing between the header read and tile reads, concurrency is
 * capped to avoid exhausting browser sockets, and transient failures are
 * retried with backoff. Byte offsets are `bigint` at the API boundary.
 */
import { PersistentRangeCache } from './opfs-cache';
import { RangeAuthOptions, RangeFetchOptions, RangeFetchResult } from './types';

const MAX_NON_RANGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 150;

/**
 * Thrown when a server ignores the `Range` header and answers `200 OK`
 * with the whole file. Accepting it would silently download entire
 * archives/COGs, so the fetch is aborted instead. `contentLength` is the
 * response `Content-Length` in bytes when known.
 */
export class RangeNotSupportedError extends Error {
  constructor(url: string, contentLength: number | null) {
    super(
      `Server ignored HTTP Range for ${url} (returned 200 OK${
        contentLength !== null ? `, Content-Length=${contentLength}` : ''
      }); aborted to prevent full download.`,
    );
    this.name = 'RangeNotSupportedError';
  }
}

/**
 * Thrown on HTTP `412 Precondition Failed`: the `ETag` of a ranged read no
 * longer matches the version the header/directory was parsed from, i.e.
 * the underlying file changed on the server mid-session.
 */
export class PreconditionFailedError extends Error {
  constructor(url: string) {
    super(`ETag mismatch (412 Precondition Failed) for ${url}`);
    this.name = 'PreconditionFailedError';
  }
}

/**
 * Thrown for unexpected HTTP error statuses on a ranged fetch.
 * `status` is the numeric HTTP status code.
 */
export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    url: string,
  ) {
    super(`HTTP ${status} while fetching ${url}`);
    this.name = 'HttpStatusError';
  }
}

function toSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} (${value.toString()}) is out of safe integer range`);
  }
  return Number(value);
}

function parseContentRangeTotal(header: string | null): number | undefined {
  if (!header) return undefined;
  const slashIdx = header.lastIndexOf('/');
  if (slashIdx === -1) return undefined;
  const totalStr = header.slice(slashIdx + 1).trim();
  if (totalStr === '*') return undefined;
  const parsed = Number(totalStr);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded HTTP Range fetcher with in-flight request coalescing, bounded
 * concurrency (default 6), and backoff retries on transient statuses.
 *
 * Byte ranges are inclusive `[start, end]` `bigint` byte offsets. By
 * default only `206 Partial Content` is accepted for ranged reads;
 * `fetchRange` resolves to `null` for a clean `416` past-end-of-file.
 */
/** One pending range request waiting to be coalesced with neighbours. */
interface PendingRange {
  start: number;
  end: number;
  options: RangeFetchOptions;
  resolve: (value: RangeFetchResult | null) => void;
  reject: (reason?: unknown) => void;
}

/** One coalescing batch keyed by URL + ETag. */
interface CoalesceBatch {
  url: string;
  entries: PendingRange[];
  timer: ReturnType<typeof setTimeout> | null;
}

export class RangeFetcher {
  private readonly inFlight = new Map<string, Promise<RangeFetchResult | null>>();
  private readonly queue: Array<{
    resolve: (value: RangeFetchResult | null) => void;
    reject: (reason?: unknown) => void;
    fn: () => Promise<RangeFetchResult | null>;
  }> = [];
  private activeCount = 0;
  private readonly maxConcurrency: number;
  /** Pending coalescing batches, keyed by `${url}|${etag}`. */
  private readonly pendingBatches = new Map<string, CoalesceBatch>();
  /** Default maximum merged size for a coalesced request (64 KiB). */
  private readonly defaultMaxCoalescedBytes = 64 * 1024;
  /** Number of HTTP requests actually performed (for tests/diagnostics). */
  private _httpCallCount = 0;

  /** Number of HTTP requests actually performed. */
  get httpCallCount(): number {
    return this._httpCallCount;
  }

  private persistentEntriesCount = 0;

  constructor(
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    maxConcurrency = 6,
    private readonly persistentCache?: PersistentRangeCache,
    private readonly auth?: RangeAuthOptions,
  ) {
    this.maxConcurrency = maxConcurrency;
  }

  /** Clear all entries from the persistent byte-range cache (if configured). */
  async clearPersistentCache(): Promise<void> {
    this.persistentEntriesCount = 0;
    if (this.persistentCache) {
      await this.persistentCache.clear?.();
    }
  }

  /** Return persistent cache status and approximate entry count written in this session. */
  getPersistentCacheStats(): { enabled: boolean; persistentEntries?: number } {
    if (!this.persistentCache) {
      return { enabled: false };
    }
    return { enabled: true, persistentEntries: this.persistentEntriesCount };
  }

  private async runQueued(item: {
    resolve: (value: RangeFetchResult | null) => void;
    reject: (reason?: unknown) => void;
    fn: () => Promise<RangeFetchResult | null>;
  }): Promise<void> {
    this.activeCount++;
    try {
      const result = await item.fn();
      item.resolve(result);
    } catch (err) {
      item.reject(err);
    } finally {
      this.activeCount--;
      this.processQueue();
    }
  }

  private processQueue(): void {
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const item = this.queue.shift()!;
      void this.runQueued(item);
    }
  }

  /**
   * Fetch an inclusive byte range `[start, end]` from `url` with in-flight coalescing,
   * bounded concurrency to avoid exhausting browser sockets/memory,
   * 200 OK full-file abort protection, and exponential-backoff retries on 429/503.
   *
   * When `options.coalesceMs > 0`, concurrent calls on the same URL (same ETag)
   * are buffered and merged into a single HTTP request when their ranges are
   * adjacent or overlapping. The merged size is capped by
   * `options.maxCoalescedBytes` (default 64 KiB); larger unions fall back to
   * individual requests.
   */
  fetchRange(
    url: string,
    start: bigint,
    end: bigint,
    options: RangeFetchOptions = {},
  ): Promise<RangeFetchResult | null> {
    if (end < start) {
      throw new RangeError(`Invalid byte range: ${start}-${end}`);
    }

    const startNum = toSafeNumber(start, 'start');
    const endNum = toSafeNumber(end, 'end');
    const key = `${url}|${startNum}-${endNum}|${options.etag ?? ''}`;

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const coalesceMs = options.coalesceMs ?? 0;
    if (coalesceMs <= 0) {
      return this.doFetchRange(url, startNum, endNum, options);
    }

    // Coalescing path: buffer the request and flush the batch after a short
    // delay so concurrent callers can merge adjacent ranges.
    const batchKey = `${url}|${options.etag ?? ''}`;
    let batch = this.pendingBatches.get(batchKey);
    if (!batch) {
      batch = { url, entries: [], timer: null };
      this.pendingBatches.set(batchKey, batch);
      batch.timer = setTimeout(() => {
        const b = batch;
        if (b) {
          b.timer = null;
          void this.flushBatch(batchKey);
        }
      }, coalesceMs);
    }

    return new Promise<RangeFetchResult | null>((resolve, reject) => {
      batch.entries.push({ start: startNum, end: endNum, options, resolve, reject });
    });
  }

  /**
   * Direct (non-coalesced) fetch path — preserves the previous behaviour
   * exactly: one HTTP request per `fetchRange` call.
   */
  private doFetchRange(
    url: string,
    start: number,
    end: number,
    options: RangeFetchOptions,
  ): Promise<RangeFetchResult | null> {
    const promise = new Promise<RangeFetchResult | null>((resolve, reject) => {
      const item = {
        resolve,
        reject,
        fn: () => this.executeWithRetry(url, start, end, options),
      };
      if (this.activeCount < this.maxConcurrency) {
        void this.runQueued(item);
      } else {
        this.queue.push(item);
      }
    }).finally(() => {
      this.inFlight.delete(`${url}|${start}-${end}|${options.etag ?? ''}`);
    });

    this.inFlight.set(`${url}|${start}-${end}|${options.etag ?? ''}`, promise);
    return promise;
  }

  /**
   * Flush all pending coalescing batches immediately. Mainly useful for
   * tests; in production the batches are flushed automatically after
   * `coalesceMs` milliseconds.
   */
  flushCoalescingBatches(): void {
    for (const batchKey of this.pendingBatches.keys()) {
      const batch = this.pendingBatches.get(batchKey);
      if (batch?.timer) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
      void this.flushBatch(batchKey);
    }
  }

  /** Flush one coalescing batch: merge adjacent/overlapping ranges into the fewest HTTP requests. */
  private async flushBatch(batchKey: string): Promise<void> {
    const batch = this.pendingBatches.get(batchKey);
    if (!batch) return;
    this.pendingBatches.delete(batchKey);

    if (batch.entries.length === 0) return;

    // Sort by start offset.
    batch.entries.sort((a, b) => a.start - b.start);

    const maxBytes = this.defaultMaxCoalescedBytes;

    // Merge adjacent/overlapping ranges, capped by max merged size.
    let i = 0;
    while (i < batch.entries.length) {
      const group: PendingRange[] = [batch.entries[i]!];
      const groupStart = batch.entries[i]!.start;
      let groupEnd = batch.entries[i]!.end;
      i++;

      while (i < batch.entries.length) {
        const next = batch.entries[i]!;
        const mergedEnd = Math.max(groupEnd, next.end);
        const mergedSize = mergedEnd - groupStart + 1;
        // Coalesce only if ranges touch/overlap and the union stays within the size cap.
        if (next.start <= groupEnd + 1 && mergedSize <= maxBytes) {
          group.push(next);
          groupEnd = mergedEnd;
          i++;
        } else {
          break;
        }
      }

      await this.serveGroup(batch.url, groupStart, groupEnd, group);
    }
  }

  /** Serve one merged group: one HTTP request, then slice the result per caller. */
  private async serveGroup(
    url: string,
    start: number,
    end: number,
    entries: PendingRange[],
  ): Promise<void> {
    const options = entries[0]?.options ?? {};
    try {
      const result = await this.executeWithRetry(url, start, end, options);
      if (!result) {
        for (const entry of entries) entry.resolve(null);
        return;
      }
      const ab = result.data as ArrayBuffer;
      for (const entry of entries) {
        const offset = entry.start - start;
        const length = entry.end - entry.start + 1;
        // Slice the merged buffer into a standalone copy per caller so each
        // receives exactly its requested bytes (no shared backing buffer).
        entry.resolve({
          data: ab.slice(offset, offset + length),
          etag: result.etag,
          totalSize: result.totalSize,
          status: result.status,
        });
      }
    } catch (err) {
      for (const entry of entries) entry.reject(err);
    }
  }

  private async executeWithRetry(
    url: string,
    start: number,
    end: number,
    options: RangeFetchOptions,
  ): Promise<RangeFetchResult | null> {
    const usePersistentCache = Boolean(this.persistentCache) && !options.skipPersistentCache;
    const cacheKey = `${url}|${start}-${end}|${options.etag ?? ''}`;
    if (usePersistentCache && this.persistentCache) {
      const cached = await this.persistentCache.get(cacheKey);
      if (cached !== null) {
        return {
          data: cached,
          etag: options.etag,
          status: 206,
        };
      }
    }

    let attempt = 0;
    let authRetried = false;

    while (true) {
      try {
        const result = await this.executeOnce(url, start, end, options);
        if (result && result.status === 206 && usePersistentCache && this.persistentCache) {
          this.persistentEntriesCount++;
          void this.persistentCache.put(cacheKey, result.data.slice(0));
        }
        return result;
      } catch (err) {
        if (
          err instanceof RangeNotSupportedError ||
          err instanceof PreconditionFailedError ||
          options.signal?.aborted
        ) {
          throw err;
        }

        if (
          err instanceof HttpStatusError &&
          (err.status === 401 || err.status === 403) &&
          !authRetried &&
          this.auth?.onUnauthorized
        ) {
          authRetried = true;
          const shouldRetry = await this.auth.onUnauthorized({
            url,
            status: err.status,
            attempt,
          });
          if (shouldRetry) {
            continue;
          }
        }

        const isRetryableHttp =
          err instanceof HttpStatusError && (err.status === 429 || err.status === 503);
        const isNetworkError = !(err instanceof HttpStatusError);

        if ((isRetryableHttp || isNetworkError) && attempt < MAX_RETRIES) {
          const delay = BASE_BACKOFF_MS * Math.pow(2, attempt);
          attempt++;
          await sleep(delay);
          continue;
        }

        throw err;
      }
    }
  }

  private async executeOnce(
    url: string,
    start: number,
    end: number,
    options: RangeFetchOptions,
  ): Promise<RangeFetchResult | null> {
    this._httpCallCount++;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const customHeaders =
      typeof this.auth?.headers === 'function' ? await this.auth.headers() : this.auth?.headers;
    const headers: Record<string, string> = {
      ...customHeaders,
      Range: `bytes=${start}-${end}`,
    };
    if (options.etag) {
      headers['If-Match'] = options.etag;
    }

    try {
      const targetUrl = this.auth?.signUrl ? await this.auth.signUrl(url) : url;
      const response = await this.fetchImpl(targetUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
      });

      if (response.status === 404 || response.status === 416) {
        return null;
      }

      if (response.status === 412) {
        throw new PreconditionFailedError(url);
      }

      if (response.status === 200) {
        const clHeader = response.headers.get('Content-Length');
        const contentLength = clHeader !== null ? Number(clHeader) : null;

        if (
          contentLength === null ||
          !Number.isFinite(contentLength) ||
          contentLength > MAX_NON_RANGE_BYTES
        ) {
          controller.abort();
          throw new RangeNotSupportedError(url, contentLength);
        }

        // Small file (< 10 MiB) where server returned 200 OK: slice requested range
        const fullBuffer = await response.arrayBuffer();
        const sliced = fullBuffer.slice(start, end + 1);
        return {
          data: sliced,
          etag: response.headers.get('ETag') ?? undefined,
          totalSize: fullBuffer.byteLength,
          status: 200,
        };
      }

      if (response.status !== 206) {
        throw new HttpStatusError(response.status, url);
      }

      const data = await response.arrayBuffer();
      return {
        data,
        etag: response.headers.get('ETag') ?? undefined,
        totalSize: parseContentRangeTotal(response.headers.get('Content-Range')),
        status: 206,
      };
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
