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
import { RangeFetchOptions, RangeFetchResult } from './types';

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
export class RangeFetcher {
  private readonly inFlight = new Map<string, Promise<RangeFetchResult | null>>();
  private readonly queue: Array<{
    resolve: (value: RangeFetchResult | null) => void;
    reject: (reason?: any) => void;
    fn: () => Promise<RangeFetchResult | null>;
  }> = [];
  private activeCount = 0;
  private readonly maxConcurrency: number;

  constructor(
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    maxConcurrency = 6,
  ) {
    this.maxConcurrency = maxConcurrency;
  }

  private async runQueued(item: {
    resolve: (value: RangeFetchResult | null) => void;
    reject: (reason?: any) => void;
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

    const promise = new Promise<RangeFetchResult | null>((resolve, reject) => {
      const item = {
        resolve,
        reject,
        fn: () => this.executeWithRetry(url, startNum, endNum, options),
      };
      if (this.activeCount < this.maxConcurrency) {
        void this.runQueued(item);
      } else {
        this.queue.push(item);
      }
    }).finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  private async executeWithRetry(
    url: string,
    start: number,
    end: number,
    options: RangeFetchOptions,
  ): Promise<RangeFetchResult | null> {
    let attempt = 0;

    while (true) {
      try {
        return await this.executeOnce(url, start, end, options);
      } catch (err) {
        if (
          err instanceof RangeNotSupportedError ||
          err instanceof PreconditionFailedError ||
          options.signal?.aborted
        ) {
          throw err;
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
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const headers: Record<string, string> = {
      Range: `bytes=${start}-${end}`,
    };
    if (options.etag) {
      headers['If-Match'] = options.etag;
    }

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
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
