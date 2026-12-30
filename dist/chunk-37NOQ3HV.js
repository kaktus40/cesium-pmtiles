import {
  queryFgbBounds,
  readFgbHeader
} from "./chunk-KABZXJ3P.js";
import {
  PMTilesImageryProvider,
  PMTilesTerrainProvider,
  PMTilesVectorImageryProvider,
  fetchPMTilesResourceBytes,
  installPMTilesResourceHook
} from "./chunk-WZCU7UIY.js";
import {
  RangeFetcher,
  ShardedPMTilesSource
} from "./chunk-7YVZ4OZY.js";
import {
  CogImageryProvider,
  CogTerrainProvider
} from "./chunk-P637Z2M3.js";
import {
  sampleElevationGrid
} from "./chunk-LFRHIW3Y.js";

// src/cesium/fgb-layer.ts
var RAD_TO_DEG = 180 / Math.PI;
async function loadFgbViewport(options) {
  const Cesium = options.cesium;
  const header = options.header ?? await readFgbHeader(options.url, options.fetcher);
  let bounds = options.bounds;
  if (!bounds) {
    const rect = options.viewer.camera.computeViewRectangle?.();
    bounds = rect ? {
      west: rect.west * RAD_TO_DEG,
      south: rect.south * RAD_TO_DEG,
      east: rect.east * RAD_TO_DEG,
      north: rect.north * RAD_TO_DEG
    } : { west: -180, south: -90, east: 180, north: 90 };
  }
  const features = await queryFgbBounds({
    url: options.url,
    fetcher: options.fetcher,
    header,
    west: bounds.west,
    south: bounds.south,
    east: bounds.east,
    north: bounds.north,
    maxFeatures: options.maxFeatures ?? 500
  });
  const ds = options.dataSource ?? new Cesium.GeoJsonDataSource(header.name ?? options.url);
  await ds.load(
    { type: "FeatureCollection", features },
    options.geoJsonOptions
  );
  if (!options.dataSource && !options.viewer.dataSources.contains(ds)) {
    await options.viewer.dataSources.add(ds);
  }
  return { dataSource: ds, featureCount: features.length, header };
}
function createFgbViewportLoader(options) {
  const ds = options.dataSource ?? new options.cesium.GeoJsonDataSource(options.url);
  if (!options.viewer.dataSources.contains(ds)) {
    void options.viewer.dataSources.add(ds);
  }
  let cachedHeader = options.header;
  let timer;
  let destroyed = false;
  const refresh = async () => {
    const res = await loadFgbViewport({
      ...options,
      header: cachedHeader,
      dataSource: ds
    });
    cachedHeader = res.header;
    return res;
  };
  const onMoveEnd = () => {
    if (destroyed) return;
    if (timer !== void 0) clearTimeout(timer);
    timer = setTimeout(() => {
      if (!destroyed) void refresh();
    }, options.debounceMs ?? 250);
  };
  const removeListener = options.viewer.camera.moveEnd.addEventListener(onMoveEnd);
  return {
    dataSource: ds,
    refresh,
    destroy: () => {
      destroyed = true;
      if (timer !== void 0) clearTimeout(timer);
      if (typeof removeListener === "function") removeListener();
    }
  };
}

// src/cesium/layers-manifest.ts
function isCogUrl(url, explicitType) {
  if (explicitType === "cog") return true;
  const clean = url.split("?")[0]?.toLowerCase() ?? "";
  return clean.endsWith(".tif") || clean.endsWith(".tiff");
}
function resolveManifestUrl(url, baseUrl) {
  if (!baseUrl) return url;
  try {
    return new URL(url, baseUrl).toString();
  } catch {
    return url;
  }
}
async function loadLayersManifest(urlOrManifest, options) {
  const { cesium: Cesium, viewer } = options;
  let manifest;
  let baseUrl;
  if (typeof urlOrManifest === "string") {
    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn(urlOrManifest);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching layers manifest ${urlOrManifest}`);
    }
    manifest = await res.json();
    baseUrl = urlOrManifest;
  } else {
    manifest = urlOrManifest;
  }
  const rangeFetcher = options.rangeFetcher ?? new RangeFetcher();
  const sources = /* @__PURE__ */ new Map();
  const imageryLayers = [];
  const tilesets = [];
  let terrainProvider;
  if (manifest.terrain?.url) {
    const tUrl = resolveManifestUrl(manifest.terrain.url, baseUrl);
    if (isCogUrl(tUrl, manifest.terrain.type)) {
      terrainProvider = new CogTerrainProvider({
        url: tUrl,
        cesium: Cesium,
        rangeFetcher,
        geoidOffsetMeters: manifest.terrain.geoidOffsetMeters
      });
    } else {
      const terrainYScheme = manifest.terrain.yScheme ?? (manifest.terrain.encoding && manifest.terrain.encoding !== "quantized-mesh" ? "xyz" : "tms");
      const source = new ShardedPMTilesSource(
        {
          url: tUrl,
          yScheme: terrainYScheme,
          persistentCache: options.persistentCache
        },
        { fetcher: rangeFetcher }
      );
      sources.set("terrain", source);
      terrainProvider = new PMTilesTerrainProvider({
        source,
        cesium: Cesium,
        encoding: manifest.terrain.encoding,
        geoidOffsetMeters: manifest.terrain.geoidOffsetMeters,
        requestVertexNormals: manifest.terrain.requestVertexNormals,
        requestWaterMask: manifest.terrain.requestWaterMask
      });
    }
    await terrainProvider.readyPromise;
    viewer.terrainProvider = terrainProvider;
  }
  for (let i = 0; i < (manifest.imagery?.length ?? 0); i++) {
    const entry = manifest.imagery[i];
    const imgUrl = resolveManifestUrl(entry.url, baseUrl);
    let provider;
    if (isCogUrl(imgUrl, entry.type) || entry.bandMath) {
      provider = new CogImageryProvider({
        ...entry.bandAUrl && entry.bandBUrl ? {
          bandAUrl: resolveManifestUrl(entry.bandAUrl, baseUrl),
          bandBUrl: resolveManifestUrl(entry.bandBUrl, baseUrl)
        } : { url: imgUrl },
        cesium: Cesium,
        rangeFetcher,
        demRender: entry.demRender,
        bandMath: entry.bandMath
      });
    } else {
      const source = new ShardedPMTilesSource(
        {
          url: imgUrl,
          persistentCache: options.persistentCache,
          ...entry.yScheme ? { yScheme: entry.yScheme } : {},
          ...entry.tileFormat ? { tileFormat: entry.tileFormat } : {}
        },
        { fetcher: rangeFetcher }
      );
      sources.set(entry.id ?? `imagery-${i}`, source);
      await source.init();
      const meta = await source.getMetadata().catch(() => void 0);
      const autoFlipToTms = !entry.yScheme && typeof meta?.scheme === "string" && meta.scheme.toLowerCase() === "tms";
      const parsedMin = Number(meta?.minzoom);
      const parsedMax = Number(meta?.maxzoom);
      const minLevel = meta?.minzoom !== void 0 && Number.isFinite(parsedMin) && parsedMin >= 0 ? parsedMin : void 0;
      const maxLevel = meta?.maxzoom !== void 0 && Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : void 0;
      const rawBounds = meta?.bounds;
      const b = typeof rawBounds === "string" ? rawBounds.split(",").map(Number) : Array.isArray(rawBounds) ? rawBounds.map(Number) : null;
      const rectangle = b && b.length >= 4 && b.slice(0, 4).every(Number.isFinite) && typeof Cesium.Rectangle?.fromDegrees === "function" ? Cesium.Rectangle.fromDegrees(b[0], b[1], b[2], b[3]) : void 0;
      provider = entry.type === "mvt" ? new PMTilesVectorImageryProvider({
        source,
        cesium: Cesium,
        ...autoFlipToTms ? { requestYScheme: "tms" } : {},
        ...minLevel !== void 0 ? { minimumLevel: minLevel } : {},
        ...maxLevel !== void 0 ? { maximumLevel: maxLevel } : {},
        ...rectangle ? { rectangle } : {}
      }) : new PMTilesImageryProvider({
        source,
        cesium: Cesium,
        ...autoFlipToTms ? { requestYScheme: "tms" } : {},
        ...minLevel !== void 0 ? { minimumLevel: minLevel } : {},
        ...maxLevel !== void 0 ? { maximumLevel: maxLevel } : {},
        ...rectangle ? { rectangle } : {}
      });
    }
    await provider.readyPromise;
    const layer = viewer.imageryLayers.addImageryProvider(
      provider
    );
    if (typeof entry.alpha === "number") {
      layer.alpha = entry.alpha;
    }
    imageryLayers.push(layer);
  }
  const tiles3dEntries = manifest.tiles3d ?? [];
  let uninstallHook;
  if (tiles3dEntries.length > 0) {
    for (const entry of tiles3dEntries) {
      const source = new ShardedPMTilesSource(
        {
          url: resolveManifestUrl(entry.url, baseUrl),
          persistentCache: options.persistentCache
        },
        { fetcher: rangeFetcher }
      );
      sources.set(entry.id, source);
    }
    uninstallHook = installPMTilesResourceHook(
      Cesium.Resource,
      sources
    );
    for (const entry of tiles3dEntries) {
      const ts = await Cesium.Cesium3DTileset.fromUrl(`pmtiles://${entry.id}/tileset.json`, {
        ...entry.maximumScreenSpaceError !== void 0 ? { maximumScreenSpaceError: entry.maximumScreenSpaceError } : {}
      });
      viewer.scene.primitives.add(ts);
      tilesets.push(ts);
    }
  }
  return {
    manifest,
    sources,
    terrainProvider,
    imageryLayers,
    tilesets,
    destroy: () => {
      uninstallHook?.();
    }
  };
}

// src/cesium/sensor-bridge.ts
var METERS_PER_DEG_LAT = 111320;
var RAD_TO_DEG2 = 180 / Math.PI;
async function sampleSensorClipmapGrid(options) {
  const halfLatDeg = options.rangeMeters / METERS_PER_DEG_LAT;
  const cosLat = Math.max(0.05, Math.cos(options.latDeg * Math.PI / 180));
  const halfLonDeg = options.rangeMeters / (METERS_PER_DEG_LAT * cosLat);
  const size = Math.max(2, Math.floor(options.resolution ?? 128));
  return sampleElevationGrid({
    provider: options.provider,
    west: Math.max(-180, options.lonDeg - halfLonDeg),
    south: Math.max(-90, options.latDeg - halfLatDeg),
    east: Math.min(180, options.lonDeg + halfLonDeg),
    north: Math.min(90, options.latDeg + halfLatDeg),
    width: size,
    height: size,
    level: options.level ?? 14,
    maxZoom: options.maxZoom,
    geoidOffsetMeters: options.geoidOffsetMeters,
    concurrency: options.concurrency,
    onProgress: options.onProgress
  });
}
function createTiles3dByteResolver(sourceOrRegistry, alias = "tiles3d") {
  const registry = sourceOrRegistry instanceof ShardedPMTilesSource ? /* @__PURE__ */ new Map([[alias, sourceOrRegistry]]) : sourceOrRegistry;
  return (uri) => {
    const normalized = uri.startsWith("pmtiles://") ? uri : `pmtiles://${alias}/${uri.replace(/^\/+/, "")}`;
    return fetchPMTilesResourceBytes(normalized, registry);
  };
}
function regionIntersectsBounds(region, bounds) {
  if (!Array.isArray(region) || region.length < 4) return true;
  const w = region[0] * RAD_TO_DEG2;
  const s = region[1] * RAD_TO_DEG2;
  const e = region[2] * RAD_TO_DEG2;
  const n = region[3] * RAD_TO_DEG2;
  return e >= bounds.west && w <= bounds.east && n >= bounds.south && s <= bounds.north;
}
function resolveRelativeUri(baseDir, uri) {
  const clean = uri.split("?")[0] ?? uri;
  if (clean.startsWith("pmtiles://")) return clean;
  const raw = !baseDir || clean.startsWith("/") ? clean.replace(/^\/+/, "") : `${baseDir.replace(/\/+$/, "")}/${clean.replace(/^\.\//, "")}`;
  const parts = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}
async function query3dTilesInBounds(source, bounds, options = {}) {
  await source.init();
  const rootRaw = await source.getMetadataResource("tileset.json");
  if (!rootRaw) return [];
  const rootJson = typeof rootRaw === "string" ? JSON.parse(rootRaw) : rootRaw;
  if (!rootJson.root) return [];
  const maxTiles = Math.max(1, options.maxTiles ?? 256);
  const prefix = options.prefix ?? "";
  const results = [];
  const visitedJson = /* @__PURE__ */ new Set(["tileset.json"]);
  const visitNode = async (node, baseDir) => {
    if (results.length >= maxTiles) return;
    if (!regionIntersectsBounds(node.boundingVolume?.region, bounds)) return;
    const contents = [];
    if (node.content) contents.push(node.content);
    if (Array.isArray(node.contents)) contents.push(...node.contents);
    for (const c of contents) {
      const rawUri = c.uri ?? c.url;
      if (!rawUri) continue;
      const resolved = resolveRelativeUri(baseDir, rawUri);
      if (resolved.endsWith(".json")) {
        if (!visitedJson.has(resolved)) {
          visitedJson.add(resolved);
          const sub = await source.getSubtileset(resolved);
          if (sub && sub.data) {
            const subObj = sub.data instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(sub.data)) : typeof sub.data === "string" ? JSON.parse(sub.data) : sub.data;
            if (subObj.root) {
              const idx = resolved.lastIndexOf("/");
              const subDir = idx >= 0 ? resolved.slice(0, idx) : "";
              await visitNode(subObj.root, subDir);
            }
          }
        }
      } else {
        results.push(prefix ? `${prefix.replace(/\/+$/, "")}/${resolved}` : resolved);
        if (results.length >= maxTiles) return;
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        await visitNode(child, baseDir);
        if (results.length >= maxTiles) return;
      }
    }
  };
  await visitNode(rootJson.root, "");
  return results;
}

export {
  loadFgbViewport,
  createFgbViewportLoader,
  loadLayersManifest,
  sampleSensorClipmapGrid,
  createTiles3dByteResolver,
  query3dTilesInBounds
};
//# sourceMappingURL=chunk-37NOQ3HV.js.map