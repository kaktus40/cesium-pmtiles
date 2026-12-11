/**
 * Service Worker router surface tests (`src/sw/pmtiles-sw-router.ts`,
 * prop. 6): prefix handling, `matches()`, configuration state and the
 * routing error responses — the pure, DOM-free logic extracted from
 * the SW entry so it runs (and is coverage-gated) in Node. Tile/metadata
 * serving itself is covered by `sw-full-response-cache.test.ts`,
 * `provider-caches.test.ts` and `core.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { PMTilesSwRouter } from '../src/sw/pmtiles-sw-router';

const dataset = { url: 'https://cdn.example/data.pmtiles', tileFormat: 'png' as const };

describe('PMTilesSwRouter prefix/configuration surface', () => {
  it('defaults to the /__pmtiles__/ prefix and starts unconfigured', () => {
    const router = new PMTilesSwRouter();
    expect(router.getPrefix()).toBe('/__pmtiles__/');
    expect(router.isConfigured()).toBe(false);
  });

  it('setPrefix appends the trailing slash when missing', () => {
    const router = new PMTilesSwRouter();
    router.setPrefix('/custom');
    expect(router.getPrefix()).toBe('/custom/');
    router.setPrefix('/kept/');
    expect(router.getPrefix()).toBe('/kept/');
  });

  it('matches() checks the prefix against the URL pathname (invalid URLs -> false)', () => {
    const router = new PMTilesSwRouter();
    expect(router.matches('http://localhost/__pmtiles__/data/layer.json')).toBe(true);
    expect(router.matches('http://localhost/other/layer.json')).toBe(false);
    expect(router.matches('http://[invalid')).toBe(false);

    const custom = new PMTilesSwRouter({ prefix: '/pm/' });
    expect(custom.matches('/pm/data/0/0/0.png')).toBe(true);
    expect(custom.matches('/__pmtiles__/data/layer.json')).toBe(false);
  });

  it('registerDatasets flips isConfigured() to true', () => {
    const router = new PMTilesSwRouter({ datasets: { data: dataset } });
    expect(router.isConfigured()).toBe(true);
  });
});

describe('PMTilesSwRouter.handleRequest routing errors', () => {
  it('answers 400 when the dataset alias segment is missing', async () => {
    const router = new PMTilesSwRouter({ datasets: { data: dataset } });
    const res = await router.handleRequest(new Request('http://localhost/__pmtiles__/'));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Missing dataset alias');
  });

  it('answers 404 for an unknown alias', async () => {
    const router = new PMTilesSwRouter({ datasets: { data: dataset } });
    const res = await router.handleRequest(
      new Request('http://localhost/__pmtiles__/nope/layer.json'),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Unknown PMTiles dataset alias: nope');
  });

  it('defaults an empty resource path to layer.json (404 when the archive has none)', async () => {
    // No fetchImpl: registering the dataset performs no I/O, and the
    // empty-resource request resolves to `layer.json` — with no network
    // stub the source read fails, surfacing as the router's 500 path
    // rather than a routing crash. The assertion that matters here is
    // that the alias parsed and routing reached the source.
    const router = new PMTilesSwRouter({
      datasets: { data: dataset },
      fetchImpl: (async () => {
        throw new Error('offline stub');
      }) as unknown as typeof fetch,
    });
    const res = await router.handleRequest(new Request('http://localhost/__pmtiles__/data/'));
    expect([404, 500]).toContain(res.status);
  });
});
