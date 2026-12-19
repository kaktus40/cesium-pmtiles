/**
 * Zero-dependency STAC (SpatioTemporal Asset Catalog) Item parser and resolver
 * for Cloud Optimized GeoTIFFs (`CogImageryProvider`).
 *
 * Role in the data flow: fetches or parses a STAC Item JSON (Earth Search,
 * Planetary Computer, Sentinel-2 L2A, etc.), locates COG asset URLs (`visual`,
 * `red`, `green`, `blue`, `nir`) by asset key or `eo:bands` `common_name`, and
 * extracts `bbox` + `datetime` metadata without any external STAC library.
 *
 * Design invariants:
 * - Pure TypeScript, zero CesiumJS or DOM dependencies.
 * - Resolves relative asset `href`s against the STAC Item URL when provided.
 */

/** Minimal STAC Asset descriptor. */
export interface StacAsset {
  href: string;
  type?: string;
  roles?: string[];
  'eo:bands'?: Array<{ name?: string; common_name?: string }>;
}

/** Minimal STAC Item JSON structure. */
export interface StacItem {
  id?: string;
  bbox?: [number, number, number, number] | number[];
  properties?: {
    datetime?: string;
    [key: string]: unknown;
  };
  assets: Record<string, StacAsset>;
}

/** Resolved COG URLs and metadata extracted from a STAC Item. */
export interface ResolvedStacCog {
  id?: string;
  datetime?: string;
  bbox?: [number, number, number, number];
  visualUrl?: string;
  redUrl?: string;
  greenUrl?: string;
  blueUrl?: string;
  nirUrl?: string;
}

/** Options for {@link parseStacItem} and {@link fromStacItem}. */
export interface StacResolveOptions {
  /** Base URL used to resolve relative `asset.href` values. */
  baseUrl?: string;
  /** Custom `fetch` implementation for {@link fromStacItem}. */
  fetchImpl?: typeof fetch;
}

function resolveHref(href: string, baseUrl?: string): string {
  if (!baseUrl) return href;
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

function findBandHref(
  assets: Record<string, StacAsset>,
  commonNames: string[],
  fallbackKeys: string[],
  baseUrl?: string,
): string | undefined {
  for (const [, asset] of Object.entries(assets)) {
    const bands = asset['eo:bands'];
    if (Array.isArray(bands)) {
      for (const b of bands) {
        if (b.common_name && commonNames.includes(b.common_name.toLowerCase())) {
          return resolveHref(asset.href, baseUrl);
        }
      }
    }
  }
  for (const key of fallbackKeys) {
    const asset = assets[key];
    if (asset?.href) {
      return resolveHref(asset.href, baseUrl);
    }
  }
  return undefined;
}

/**
 * Parse a STAC Item JSON object and extract COG asset URLs (`visual`, `red`,
 * `green`, `blue`, `nir`) plus `bbox` and `datetime`.
 */
export function parseStacItem(item: StacItem, options: StacResolveOptions = {}): ResolvedStacCog {
  const assets = item.assets ?? {};
  const baseUrl = options.baseUrl;

  const visualAsset = assets.visual ?? assets.tci ?? assets.TCI;
  const visualUrl = visualAsset?.href ? resolveHref(visualAsset.href, baseUrl) : undefined;

  const redUrl = findBandHref(assets, ['red'], ['red', 'B04', 'b04'], baseUrl);
  const greenUrl = findBandHref(assets, ['green'], ['green', 'B03', 'b03'], baseUrl);
  const blueUrl = findBandHref(assets, ['blue'], ['blue', 'B02', 'b02'], baseUrl);
  const nirUrl = findBandHref(assets, ['nir', 'nir08'], ['nir', 'nir08', 'B08', 'b08'], baseUrl);

  const bbox =
    Array.isArray(item.bbox) && item.bbox.length >= 4
      ? ([item.bbox[0]!, item.bbox[1]!, item.bbox[2]!, item.bbox[3]!] as [
          number,
          number,
          number,
          number,
        ])
      : undefined;

  return {
    ...(item.id ? { id: item.id } : {}),
    ...(typeof item.properties?.datetime === 'string'
      ? { datetime: item.properties.datetime }
      : {}),
    ...(bbox ? { bbox } : {}),
    ...(visualUrl ? { visualUrl } : {}),
    ...(redUrl ? { redUrl } : {}),
    ...(greenUrl ? { greenUrl } : {}),
    ...(blueUrl ? { blueUrl } : {}),
    ...(nirUrl ? { nirUrl } : {}),
  };
}

/**
 * Fetch a STAC Item JSON by URL (or parse an in-memory `StacItem`) and resolve
 * its COG asset URLs for `CogImageryProvider` / `MultiCogImageryProvider`.
 */
export async function fromStacItem(
  urlOrItem: string | StacItem,
  options: StacResolveOptions = {},
): Promise<ResolvedStacCog> {
  if (typeof urlOrItem !== 'string') {
    return parseStacItem(urlOrItem, options);
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(urlOrItem);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching STAC Item ${urlOrItem}`);
  }
  const item = (await res.json()) as StacItem;
  return parseStacItem(item, { ...options, baseUrl: options.baseUrl ?? urlOrItem });
}
