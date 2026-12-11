/**
 * @module core/host-diagnostic
 *
 * Purpose:
 *   Pre-flight check for a static file host that will serve a PMTiles
 *   archive or COG to this library: one small HTTP Range request is issued
 *   and the response is graded on exactly the properties the streaming
 *   code depends on. This answers the most common self-hosting question —
 *   "why does my archive/COG fail to load from my server?" — before the
 *   full viewer experience fails cryptically.
 *
 * Data flow:
 *   application / demo playground "test my host" button
 *     -> `diagnoseRangeHost(url)`
 *     -> one `Range: bytes=0-1023` GET (1024 bytes max, no tile payload)
 *     -> structured {@link HostDiagnosticReport} for display or branching.
 *
 * Key design decisions / invariants:
 *   - The graded essentials are a `206 Partial Content` status and a
 *     `Content-Range` header: `RangeFetcher` slicing relies on the server
 *     honouring byte ranges, and `Content-Range` is how totals are learned
 *     when `Content-Length` describes only the slice. `Accept-Ranges`,
 *     slice `Content-Length` and `ETag` are reported as advisories —
 *     some hosts omit them while still serving correct ranges.
 *   - A rejected fetch is reported, not thrown: in a browser the usual
 *     cause is CORS (cross-origin reads require
 *     `Access-Control-Allow-Origin` *and* the response headers this
 *     library reads exposed via `Access-Control-Expose-Headers`); the
 *     report keeps the original error message for display.
 *   - Same-origin URLs work too (no CORS involved) — the demo server and
 *     GitHub Pages both pass every essential check.
 *   - The response body is read and discarded (bounded by the 1024-byte
 *     range ask) to prove the bytes are actually readable cross-origin.
 */

/** Stable identifiers for the individual diagnostic checks. */
export type HostDiagnosticCheckId =
  | 'reachable'
  | 'rangeStatus'
  | 'contentRange'
  | 'acceptRanges'
  | 'contentLength'
  | 'etag'
  | 'bodyReadable';

/** One graded property of the host's Range response. */
export interface HostDiagnosticCheck {
  /** Stable machine-readable check identifier (for UI icon ordering). */
  id: HostDiagnosticCheckId;
  /** Human-readable check name. */
  label: string;
  /** Whether the property is satisfactory (`true` = pass). */
  ok: boolean;
  /** Evidence string: the observed header/status, or why it failed. */
  detail: string;
}

/**
 * Result of {@link diagnoseRangeHost}. `ok` is the strict verdict for
 * streaming use (HTTP 206 + `Content-Range` + readable body); advisory
 * checks (`acceptRanges`, `contentLength`, `etag`) do not affect it.
 */
export interface HostDiagnosticReport {
  /** The exact URL that was probed. */
  url: string;
  /** Overall verdict: `true` iff the host can serve Range-streamed data. */
  ok: boolean;
  /** HTTP status of the probe response, or `null` when the fetch failed. */
  status: number | null;
  /** Per-property checks, in display order. */
  checks: HostDiagnosticCheck[];
}

/** Byte range asked for by the probe (first KiB of the file). */
const PROBE_RANGE = 'bytes=0-1023';

/**
 * Probe a static host with a single 1 KiB Range request and grade the
 * response for PMTiles/COG streaming suitability.
 *
 * @param url — archive/COG URL (absolute or relative to the page).
 * @param fetchImpl — fetch implementation to use (defaults to the global
 *   `fetch`); injectable for tests and non-DOM hosts.
 * @returns a diagnostic report; never rejects — transport/CORS failures
 *   are reported as failing checks with the original error message.
 */
export async function diagnoseRangeHost(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<HostDiagnosticReport> {
  const checks: HostDiagnosticCheck[] = [];
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Range: PROBE_RANGE },
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: 'reachable',
      label: 'Host reachable (CORS-readable)',
      ok: false,
      detail:
        `Request failed (${message}). Cross-origin hosts must serve ` +
        'Access-Control-Allow-Origin and expose Content-Range/ETag via ' +
        'Access-Control-Expose-Headers; same-origin files need no CORS.',
    });
    return { url, ok: false, status: null, checks };
  }

  checks.push({
    id: 'reachable',
    label: 'Host reachable (CORS-readable)',
    ok: true,
    detail: `HTTP ${response.status} received.`,
  });

  const rangeStatusOk = response.status === 206;
  checks.push({
    id: 'rangeStatus',
    label: 'Range request answered with 206 Partial Content',
    ok: rangeStatusOk,
    detail: rangeStatusOk
      ? 'Status 206 — byte ranges are honoured.'
      : `Status ${response.status} instead of 206 — the host ignores the ` +
        'Range header and streams whole files; PMTiles/COG streaming ' +
        'needs a Range-capable static host.',
  });

  const contentRange = response.headers.get('Content-Range');
  const contentRangeOk = contentRange !== null && /^bytes \d+-\d+\/\d+$/.test(contentRange);
  checks.push({
    id: 'contentRange',
    label: 'Content-Range header present and well-formed',
    ok: contentRangeOk,
    detail: contentRangeOk
      ? `Content-Range: ${contentRange}`
      : contentRange === null
        ? 'Header missing — the reader cannot learn slice offsets/totals from it.'
        : `Malformed value “${contentRange}”.`,
  });

  const acceptRanges = response.headers.get('Accept-Ranges');
  checks.push({
    id: 'acceptRanges',
    label: 'Accept-Ranges advertises byte ranges (advisory)',
    ok: acceptRanges !== null && acceptRanges.toLowerCase() === 'bytes',
    detail:
      acceptRanges !== null
        ? `Accept-Ranges: ${acceptRanges}`
        : 'Header missing (advisory only — some correct hosts omit it).',
  });

  const contentLength = response.headers.get('Content-Length');
  checks.push({
    id: 'contentLength',
    label: 'Content-Length present on the slice (advisory)',
    ok: contentLength !== null && /^\d+$/.test(contentLength),
    detail:
      contentLength !== null
        ? `Content-Length: ${contentLength} bytes for this slice.`
        : 'Header missing (advisory only).',
  });

  const etag = response.headers.get('ETag');
  checks.push({
    id: 'etag',
    label: 'ETag present for cache invalidation (advisory)',
    ok: etag !== null,
    detail:
      etag !== null
        ? `ETag: ${etag}`
        : 'No ETag — persistent caches fall back to TTL-only freshness.',
  });

  let bodyOk = false;
  let bodyDetail: string;
  try {
    const body = await response.arrayBuffer();
    bodyOk = true;
    bodyDetail = `Read ${body.byteLength} bytes of the requested slice.`;
  } catch (error) {
    bodyDetail = `Body could not be read (${
      error instanceof Error ? error.message : String(error)
    }).`;
  }
  checks.push({
    id: 'bodyReadable',
    label: 'Slice body readable',
    ok: bodyOk,
    detail: bodyDetail,
  });

  return {
    url,
    ok: rangeStatusOk && contentRangeOk && bodyOk,
    status: response.status,
    checks,
  };
}
