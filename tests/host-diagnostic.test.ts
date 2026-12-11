/**
 * Host diagnostic tests (`src/core/host-diagnostic.ts`): a single 1 KiB
 * Range probe must grade 206/`Content-Range` hosts as streamable, flag
 * whole-file (200) hosts and missing `Content-Range`, and report
 * transport/CORS failures as data instead of throwing.
 */
import { describe, expect, it, vi } from 'vitest';
import { diagnoseRangeHost } from '../src/core/host-diagnostic';

const URL_UNDER_TEST = 'https://static.example/data/archive.pmtiles';

function check(report: Awaited<ReturnType<typeof diagnoseRangeHost>>, id: string) {
  return report.checks.find((c) => c.id === id);
}

describe('diagnoseRangeHost', () => {
  it('passes a well-formed 206 host and sends a bounded Range probe', async () => {
    const seen: Array<{ url: RequestInfo | URL; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url, init });
      return new Response(new Uint8Array(1024), {
        status: 206,
        headers: {
          'Content-Range': 'bytes 0-1023/987654',
          'Content-Length': '1024',
          'Accept-Ranges': 'bytes',
          ETag: '"v1"',
        },
      });
    });

    const report = await diagnoseRangeHost(URL_UNDER_TEST, fetchImpl as typeof fetch);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(URL_UNDER_TEST);
    expect((seen[0]?.init?.headers as Record<string, string>)?.Range).toBe('bytes=0-1023');
    expect(report.ok).toBe(true);
    expect(report.status).toBe(206);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    expect(check(report, 'contentRange')?.detail).toContain('bytes 0-1023/987654');
  });

  it('fails a host that ignores Range and returns the whole file (200)', async () => {
    const fetchImpl = async () =>
      new Response(new Uint8Array(10), {
        status: 200,
        headers: { 'Content-Length': '10' },
      });

    const report = await diagnoseRangeHost(URL_UNDER_TEST, fetchImpl as typeof fetch);

    expect(report.ok).toBe(false);
    expect(report.status).toBe(200);
    expect(check(report, 'rangeStatus')?.ok).toBe(false);
    expect(check(report, 'contentRange')?.ok).toBe(false);
    // Advisories do not rescue the verdict but are still reported.
    expect(check(report, 'etag')?.ok).toBe(false);
  });

  it('fails a 206 response without a Content-Range header', async () => {
    const fetchImpl = async () =>
      new Response(new Uint8Array(4), { status: 206 });

    const report = await diagnoseRangeHost(URL_UNDER_TEST, fetchImpl as typeof fetch);

    expect(report.ok).toBe(false);
    expect(check(report, 'rangeStatus')?.ok).toBe(true);
    expect(check(report, 'contentRange')?.ok).toBe(false);
    expect(check(report, 'bodyReadable')?.ok).toBe(true);
  });

  it('reports a rejected fetch (CORS/network) instead of throwing', async () => {
    const fetchImpl = async () => {
      throw new TypeError('Failed to fetch');
    };

    const report = await diagnoseRangeHost(URL_UNDER_TEST, fetchImpl as typeof fetch);

    expect(report.ok).toBe(false);
    expect(report.status).toBeNull();
    expect(report.checks).toHaveLength(1);
    expect(check(report, 'reachable')?.ok).toBe(false);
    expect(check(report, 'reachable')?.detail).toContain('Failed to fetch');
    expect(check(report, 'reachable')?.detail).toContain('Access-Control-Allow-Origin');
  });

  it('still reports reachability for HTTP errors such as 404', async () => {
    const fetchImpl = async () => new Response('nope', { status: 404 });

    const report = await diagnoseRangeHost(URL_UNDER_TEST, fetchImpl as typeof fetch);

    expect(report.ok).toBe(false);
    expect(report.status).toBe(404);
    expect(check(report, 'reachable')?.ok).toBe(true);
    expect(check(report, 'rangeStatus')?.detail).toContain('404');
  });
});
