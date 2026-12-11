/**
 * Service Worker bootstrap for the PMTiles router (integration Mode A).
 *
 * Bundled as the standalone IIFE `dist/pmtiles-sw.js`: registers the
 * `install`/`activate`/`message`/`fetch` listeners on the
 * `ServiceWorkerGlobalScope`, persists router configs in CacheStorage
 * (so a cold-started worker rehydrates its datasets), and forwards
 * intercepted requests to {@link PMTilesSwRouter}. All routing logic
 * lives in `pmtiles-sw-router.ts` (Node-testable, coverage-gated);
 * this file only wires it to Service Worker globals, which is why it
 * stays out of the coverage glob and is exercised by the Chromium
 * browser validation instead.
 */
import { PMTilesSwRouter, type SwDatasetConfig } from './pmtiles-sw-router';

// Service Worker global bootstrap when executed inside a ServiceWorkerGlobalScope
declare const self: ServiceWorkerGlobalScope | undefined;

const SW_CONFIG_CACHE = 'cesium-pmtiles-sw-config-v1';

interface PersistedSwConfig {
  prefix?: string;
  datasets?: Record<string, SwDatasetConfig>;
}

function getConfigCacheKey(scopeHref: string): string {
  return new URL('__pmtiles_sw_config__.json', scopeHref).toString();
}

async function saveSwConfig(scopeHref: string, config: PersistedSwConfig): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(SW_CONFIG_CACHE);
    const body = JSON.stringify(config);
    await cache.put(
      getConfigCacheKey(scopeHref),
      new Response(body, { headers: { 'Content-Type': 'application/json' } }),
    );
  } catch {
    // Ignore CacheStorage errors (e.g. restricted storage contexts)
  }
}

async function loadSwConfig(scopeHref: string): Promise<PersistedSwConfig | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(SW_CONFIG_CACHE);
    const res = await cache.match(getConfigCacheKey(scopeHref));
    if (!res) return null;
    return (await res.json()) as PersistedSwConfig;
  } catch {
    return null;
  }
}

function shouldInterceptOnColdStart(url: string, currentPrefix: string): boolean {
  try {
    const parsed = new URL(url, 'http://localhost');
    return parsed.pathname.startsWith(currentPrefix) || parsed.pathname.includes('/__pmtiles__/');
  } catch {
    return false;
  }
}

if (typeof self !== 'undefined' && 'clients' in self) {
  const router = new PMTilesSwRouter();
  const scopeHref = self.location?.href ?? 'http://localhost/';
  let latestConfig: PersistedSwConfig = {};
  let configLoadPromise: Promise<void> | null = null;

  const ensureConfigured = (): Promise<void> => {
    if (router.isConfigured()) return Promise.resolve();
    if (!configLoadPromise) {
      configLoadPromise = loadSwConfig(scopeHref)
        .then((saved) => {
          if (!saved) return;
          if (saved.prefix && !latestConfig.prefix) {
            router.setPrefix(saved.prefix);
          }
          if (saved.datasets && !router.isConfigured()) {
            router.registerDatasets(saved.datasets);
          }
          latestConfig = {
            prefix: router.getPrefix(),
            datasets: { ...saved.datasets, ...latestConfig.datasets },
          };
        })
        .finally(() => {
          configLoadPromise = null;
        });
    }
    return configLoadPromise;
  };

  self.addEventListener('install', () => {
    void self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(Promise.all([self.clients.claim(), ensureConfigured()]));
  });

  self.addEventListener('message', (event) => {
    const data = event.data as
      | { type: 'PMTILES_CONFIGURE'; prefix?: string; datasets?: Record<string, SwDatasetConfig> }
      | undefined;
    if (!data || data.type !== 'PMTILES_CONFIGURE') return;
    if (data.prefix) router.setPrefix(data.prefix);
    if (data.datasets) router.registerDatasets(data.datasets);

    latestConfig = {
      prefix: router.getPrefix(),
      datasets: { ...latestConfig.datasets, ...data.datasets },
    };
    const persist = saveSwConfig(scopeHref, latestConfig);
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(persist);
    }
    event.ports?.[0]?.postMessage({ ok: true });
  });

  self.addEventListener('fetch', (event) => {
    if (router.isConfigured()) {
      if (router.matches(event.request.url)) {
        event.respondWith(router.handleRequest(event.request));
      }
      return;
    }

    if (shouldInterceptOnColdStart(event.request.url, router.getPrefix())) {
      event.respondWith(
        (async () => {
          await ensureConfigured();
          if (!router.matches(event.request.url)) {
            return fetch(event.request);
          }
          return router.handleRequest(event.request);
        })(),
      );
    }
  });
}
