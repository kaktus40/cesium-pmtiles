import {
  CogTileSampleCache,
  NativeCoordsCache,
  cogExtentToPixels,
  composeRasterTile,
  computeTileNativeCoords,
  createCogWorkerDecoderForUrl,
  decodeCogTileFloat32,
  getCogBounds,
  getCogCrs,
  getCogLonLatBounds,
  insetBoundsDegrees,
  loadSourceTiles,
  prepareRasterSource,
  readCogMetadata,
  resolveCogIdbCache,
  sampleBilinearHeightGrid,
  selectOverview,
  selectOverviewByNativePixelSize
} from "./chunk-66DJRC3M.js";
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  scheduleTilePrefetch,
  tileGridBounds
} from "./chunk-CYX7LJ67.js";
import {
  PromiseLruCache,
  ProviderStatsCollector,
  resolveAdaptiveQualityController
} from "./chunk-KC5WRMLJ.js";

// src/cesium/cog-imagery-provider.ts
var CogImageryProvider = class {
  /** Primary COG URL (the single COG, or the red band in bands mode). */
  url;
  /** Band COG URLs in bands mode; `undefined` in single mode. */
  redUrl;
  greenUrl;
  blueUrl;
  /** 'single' = one COG; 'bands' = red/green/blue single-band COGs. */
  mode;
  /** Stretch ceiling for 16-bit samples (see options). */
  uint16StretchMax;
  /** Optional single-band DEM visualization mode. */
  demRender;
  /** Optional two-band spectral index rendering mode. */
  bandMath;
  cesium;
  rangeFetcher;
  minimumLevel;
  /**
   * Deepest level served. Starts at the `maximumLevel` option;
   * the adaptive-quality controller (2.3) lowers it as slow loads
   * are observed, so read it fresh rather than caching the value.
   */
  maximumLevel;
  /** Adaptive-quality controller (2.3), or `undefined` when not opted in. */
  adaptiveQuality;
  tileWidth;
  tileHeight;
  /**
   * Coverage rectangle (`Cesium.Rectangle`, radians) — **required by
   * Cesium**. Tightens to the COG bounds after metadata load (unless a
   * `rectangle` option was supplied) and is always inset by ~1e-7°
   * per edge — see `RECTANGLE_EDGE_EPSILON_DEGREES` in `core/cog-geo.ts`.
   */
  rectangle;
  /** User-supplied fallback extent in degrees, for pixel mapping only. */
  _rectangleDegrees;
  /** WebMercator tiling scheme — **required by Cesium** (`tileXYToRectangle`). */
  tilingScheme;
  hasAlphaChannel = true;
  errorEvent;
  ready = false;
  // becomes true after init()
  readyPromise;
  _metadata = null;
  _bandMetadatas = null;
  _initialized = false;
  _tileCache;
  /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
  workerDecoder;
  /**
   * Persistent IndexedDB cache backing this provider (2.2), or
   * `undefined` when the `idbCache` option was not supplied. Survives
   * `dispose()` (that is its purpose); use `idbCache.clear()` /
   * `deleteByUrl()` to drop stored data explicitly.
   */
  idbCache;
  _ownsWorkerDecoder;
  /** Run decode+resample in the worker (`rgba` jobs) when true. */
  _composeInWorker;
  _prefetchNeighbors;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  _panTracker = new PanDirectionTracker();
  /** Final RGBA tiles by `${level}/${x}/${y}`; failures self-evict. */
  _rgbaCache;
  /**
   * In-flight worker bitmap composes by `${level}/${x}/${y}` (2.1):
   * concurrent cold requests for one tile share a single worker job;
   * only the creator returns the single-use bitmap directly, sharers
   * wrap the accompanying bytes instead. Entries live only until the
   * compose settles (the bytes then move into `_rgbaCache`).
   */
  _pendingBitmapComposes = /* @__PURE__ */ new Map();
  /** Native-coordinate computations by `${level}/${x}/${y}` (skips reprojection on revisits). */
  _nativeCoordsCache;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  _stats = new ProviderStatsCollector();
  constructor(options) {
    const hasTwoBandMath = options.bandAUrl !== void 0 || options.bandBUrl !== void 0;
    const hasBands = options.redUrl !== void 0 || options.greenUrl !== void 0 || options.blueUrl !== void 0;
    if (hasTwoBandMath) {
      if (!options.bandAUrl || !options.bandBUrl) {
        throw new Error("CogImageryProvider: two-band mode requires both bandAUrl and bandBUrl.");
      }
      if (options.url || hasBands) {
        throw new Error("CogImageryProvider: provide either bandAUrl/bandBUrl, url, or RGB band URLs.");
      }
      this.mode = "bands";
      this.redUrl = options.bandAUrl;
      this.greenUrl = options.bandBUrl;
      this.blueUrl = void 0;
      this.url = options.bandAUrl;
    } else if (hasBands) {
      if (!options.redUrl || !options.greenUrl || !options.blueUrl) {
        throw new Error(
          "CogImageryProvider: bands mode requires all of redUrl, greenUrl and blueUrl."
        );
      }
      if (options.url) {
        throw new Error(
          "CogImageryProvider: provide either `url` (single COG) or the three band URLs, not both."
        );
      }
      this.mode = "bands";
      this.redUrl = options.redUrl;
      this.greenUrl = options.greenUrl;
      this.blueUrl = options.blueUrl;
      this.url = options.redUrl;
    } else {
      if (!options.url) {
        throw new Error(
          "CogImageryProvider: provide `url` (single COG) or redUrl/greenUrl/blueUrl (bands mode)."
        );
      }
      this.mode = "single";
      this.url = options.url;
    }
    this.uint16StretchMax = options.uint16StretchMax ?? 65535;
    this.demRender = options.demRender;
    this.bandMath = options.bandMath ?? (hasTwoBandMath ? { preset: "ndvi" } : void 0);
    this.cesium = options.cesium;
    this.rangeFetcher = options.rangeFetcher;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 18;
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.tilingScheme = new this.cesium.WebMercatorTilingScheme();
    this._rectangleDegrees = options.rectangle;
    if (options.rectangle) {
      const inset = insetBoundsDegrees(options.rectangle);
      this.rectangle = this.cesium.Rectangle.fromDegrees(
        inset.west,
        inset.south,
        inset.east,
        inset.north
      );
    } else {
      this.rectangle = this.tilingScheme.rectangle;
    }
    this.errorEvent = new this.cesium.Event();
    this._ownsWorkerDecoder = !options.cogWorkerDecoder && options.cogWorkerUrl !== void 0;
    this.workerDecoder = options.cogWorkerDecoder ?? (options.cogWorkerUrl !== void 0 ? createCogWorkerDecoderForUrl(options.cogWorkerUrl, options.cogWorkerPoolSize ?? 1) : void 0);
    this._composeInWorker = options.composeInWorker ?? this.workerDecoder !== void 0;
    this._prefetchNeighbors = options.prefetchNeighbors ?? false;
    this._rgbaCache = new PromiseLruCache(Math.max(0, options.tileCacheMaxEntries ?? 96));
    this._nativeCoordsCache = new NativeCoordsCache({
      maxEntries: options.nativeCoordsCacheMaxEntries ?? 256
    });
    this.idbCache = resolveCogIdbCache(options.idbCache);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: this.minimumLevel
    });
    const decoder = this.workerDecoder;
    this._tileCache = new CogTileSampleCache(
      this.rangeFetcher,
      96,
      decoder ? (source, tx, ty) => {
        this._stats.recordWorkerJob();
        return decoder.decodeSamples(
          source.url,
          source.metadata,
          tx * source.effTileW,
          ty * source.effTileL,
          source.overview
        );
      } : void 0,
      this.idbCache
    );
    this.readyPromise = this.init().then(() => true);
  }
  /**
   * Asynchronously reads COG header(s) + GeoKeys to discover layout, CRS and
   * extent. Must complete (await `readyPromise`) before requesting images.
   * In bands mode this also validates that all three COGs share one grid.
   */
  /**
   * Read one COG's metadata: persistent cache first (2.2 hit = zero
   * network), else in the worker when configured, else main thread;
   * fresh parses are stored in the persistent cache when enabled.
   */
  async readMetadata(url) {
    const idb = this.idbCache;
    if (idb) {
      const hit = await idb.getMetadata(url);
      if (hit) return hit;
    }
    const load = () => this.workerDecoder ? this.workerDecoder.readMetadata(url) : readCogMetadata(url, this.rangeFetcher);
    const metadata = this.adaptiveQuality ? await this.adaptiveQuality.measure(load) : await load();
    if (idb) await idb.putMetadata(url, metadata);
    this.syncAdaptiveMaximumLevel();
    return metadata;
  }
  /** Mirror an adaptive-quality downgrade onto the public `maximumLevel`. */
  syncAdaptiveMaximumLevel() {
    if (this.adaptiveQuality) {
      this.maximumLevel = this.adaptiveQuality.maximumLevel;
    }
  }
  async init() {
    if (this._initialized) return;
    let primary;
    if (this.mode === "bands") {
      const urls = this.blueUrl ? [this.redUrl, this.greenUrl, this.blueUrl] : [this.redUrl, this.greenUrl];
      this._bandMetadatas = await Promise.all(urls.map((u) => this.readMetadata(u)));
      const [first, ...rest] = this._bandMetadatas;
      primary = first;
      for (let i = 0; i < rest.length; i++) {
        const m = rest[i];
        const label = i === 0 ? "B03/bandB" : "B02/blue";
        if (m.samplesPerPixel !== 1) {
          throw new Error(
            `CogImageryProvider: band COG (${label}) must be single-band, got ${m.samplesPerPixel} samples per pixel.`
          );
        }
        if (m.width !== primary.width || m.height !== primary.height || !m.origin || !m.pixelScale || Math.abs((m.origin.lon ?? 0) - (primary.origin?.lon ?? 0)) > 1e-6 || Math.abs((m.origin.lat ?? 0) - (primary.origin?.lat ?? 0)) > 1e-6 || Math.abs((m.pixelScale.x ?? 0) - (primary.pixelScale?.x ?? 0)) > 1e-9 || Math.abs((m.pixelScale.y ?? 0) - (primary.pixelScale?.y ?? 0)) > 1e-9) {
          throw new Error(
            `CogImageryProvider: band COGs must share dimensions, origin and pixel size (Sentinel-2 bands of one acquisition do); the ${label} COG differs from the red band.`
          );
        }
        const a = getCogCrs(primary);
        const b = getCogCrs(m);
        if (a.kind !== b.kind || a.epsg !== b.epsg) {
          throw new Error(
            `CogImageryProvider: band COGs must share one CRS (red: EPSG:${a.epsg ?? "?"}, ${label}: EPSG:${b.epsg ?? "?"}).`
          );
        }
      }
    } else {
      primary = await this.readMetadata(this.url);
    }
    this._metadata = primary;
    if (getCogCrs(primary).kind === "unsupported") {
      const epsg = getCogCrs(primary).epsg;
      throw new Error(
        `CogImageryProvider: unsupported COG coordinate reference system` + (epsg !== void 0 ? ` (EPSG:${epsg})` : "") + ". Supported: EPSG:4326, UTM (EPSG:326xx/327xx), EPSG:3857, explicit transverse Mercator GeoKeys."
      );
    }
    this._initialized = true;
    this.ready = true;
    if (!this._rectangleDegrees) {
      const bounds = getCogLonLatBounds(primary);
      if (bounds) {
        const maxLat = 85.05112878;
        const inset = insetBoundsDegrees({
          west: bounds.west,
          south: Math.max(bounds.south, -maxLat),
          east: bounds.east,
          north: Math.min(bounds.north, maxLat)
        });
        this.rectangle = this.cesium.Rectangle.fromDegrees(
          inset.west,
          inset.south,
          inset.east,
          inset.north
        );
      }
    }
  }
  /**
   * Terminate the internally created decode worker (`cogWorkerUrl` mode).
   * A caller-supplied `cogWorkerDecoder` is left running — its lifecycle
   * belongs to the caller. Safe to call when no worker is configured.
   */
  dispose() {
    this._rgbaCache.clear();
    this._pendingBitmapComposes.clear();
    if (this._ownsWorkerDecoder) {
      this.workerDecoder?.dispose();
    }
  }
  /** Returns tile credits (none). */
  getTileCredits() {
    return [];
  }
  /** Cesium tile extent in degrees, via the WebMercator tiling scheme. */
  tileExtent(x, y, level) {
    const rectangle = this.tilingScheme.tileXYToRectangle(x, y, level);
    const rad2deg = 180 / Math.PI;
    return {
      west: rectangle.west * rad2deg,
      south: rectangle.south * rad2deg,
      east: rectangle.east * rad2deg,
      north: rectangle.north * rad2deg
    };
  }
  /**
   * Target native pixel size (native units per pixel) for a Cesium zoom
   * level, used to pick the COG overview: WebMercator ground resolution is
   * 156543.03392 / 2^level metres per pixel at the equator.
   */
  targetPixelSize(crsKind, level, centerLatRad) {
    const equatorMeters = 156543.03392 / 2 ** level;
    if (crsKind === "geographic") return equatorMeters / 111320;
    if (crsKind === "web-mercator") return equatorMeters;
    return equatorMeters * Math.cos(centerLatRad);
  }
  /**
   * Shared compose inputs for one output tile: per-source specs (URL +
   * metadata + chosen overview), the interleaved native coordinates of
   * every output pixel (served from the native-coords cache when warm),
   * the output size, and the native bounding box the local path uses to
   * stream overlapping internal tiles. Shared by the bytes path
   * ({@link loadRgbaTile}) and the worker bitmap fast-path in
   * `requestImage` (IMPROVEMENTS 2.1) so both compose identical inputs.
   * Metadata must be loaded (`_initialized`) by the caller.
   *
   * @param x — tile column index at `level`.
   * @param y — tile row index at `level`.
   * @param level — zoom level.
   * @returns specs, native coordinates, output size, and bbox (native CRS units).
   */
  prepareCompose(x, y, level) {
    const primary = this._metadata;
    const crs = getCogCrs(primary);
    const extent = this.tileExtent(x, y, level);
    const tw = this.tileWidth;
    const th = this.tileHeight;
    const nativeCoordKey = `${level}/${x}/${y}`;
    let nativeCoords;
    let minX;
    let minY;
    let maxX;
    let maxY;
    const cachedNativeCoords = this._nativeCoordsCache.get(nativeCoordKey);
    if (cachedNativeCoords) {
      nativeCoords = cachedNativeCoords.nativeCoords;
      minX = cachedNativeCoords.bbox.minX;
      minY = cachedNativeCoords.bbox.minY;
      maxX = cachedNativeCoords.bbox.maxX;
      maxY = cachedNativeCoords.bbox.maxY;
    } else {
      const { nativeCoords: computedCoords, bbox } = computeTileNativeCoords({
        crs,
        extent,
        outputWidth: tw,
        outputHeight: th
      });
      nativeCoords = computedCoords;
      minX = bbox.minX;
      minY = bbox.minY;
      maxX = bbox.maxX;
      maxY = bbox.maxY;
      this._nativeCoordsCache.set(nativeCoordKey, {
        nativeCoords,
        bbox: { minX, minY, maxX, maxY }
      });
    }
    const centerLatRad = (extent.south + extent.north) / 2 * Math.PI / 180;
    const target = this.targetPixelSize(crs.kind, level, centerLatRad);
    const schemeRect = this.tilingScheme.rectangle;
    const fallbackBounds = crs.kind === "geographic" ? this._rectangleDegrees ?? {
      west: schemeRect.west * 180 / Math.PI,
      south: schemeRect.south * 180 / Math.PI,
      east: schemeRect.east * 180 / Math.PI,
      north: schemeRect.north * 180 / Math.PI
    } : void 0;
    const specs = this.mode === "bands" && this._bandMetadatas ? this._bandMetadatas.map((metadata, i) => ({
      url: [this.redUrl, this.greenUrl, this.blueUrl][i],
      metadata,
      overview: selectOverviewByNativePixelSize(metadata, target)
    })) : [
      {
        url: this.url,
        metadata: primary,
        overview: selectOverviewByNativePixelSize(primary, target),
        fallbackBounds
      }
    ];
    return {
      specs,
      nativeCoords,
      outputWidth: tw,
      outputHeight: th,
      bbox: { minX, minY, maxX, maxY }
    };
  }
  /**
   * Produce one tile's final RGBA bytes (uncached core of
   * `requestImage`): reproject the tile's pixels into the COG's native
   * CRS, stream the overlapping COG overview tiles via Range, and
   * resample them — in the worker when configured (`rgba` job), else
   * locally. Metadata must be loaded (`_initialized`) by the caller.
   *
   * @returns RGBA bytes, `tileWidth * tileHeight * 4` long.
   */
  /**
   * Timed front-end of {@link loadRgbaTileNow}: with adaptive quality
   * enabled (2.3) each uncached tile load is measured and slow loads
   * lower the served level cap for subsequent requests.
   */
  async loadRgbaTile(x, y, level) {
    const aq = this.adaptiveQuality;
    if (!aq) return this.loadRgbaTileNow(x, y, level);
    try {
      return await aq.measure(() => this.loadRgbaTileNow(x, y, level));
    } finally {
      this.syncAdaptiveMaximumLevel();
    }
  }
  /**
   * Compose a tile purely from the sample caches (memory + persistent
   * IndexedDB, item 3) — no decoding, no worker job, no network.
   *
   * @returns composed RGBA bytes when every overlapping internal tile
   *          of every source was cached, else `undefined` (caller takes
   *          the normal worker/local path). Always `undefined` when no
   *          persistent cache is configured, so the worker fast-path
   *          stays the default without `idbCache`.
   */
  async tryComposeFromCache(specs, nativeCoords, outputWidth, outputHeight, bbox) {
    if (!this.idbCache) return void 0;
    try {
      const prepared = specs.map((s) => prepareRasterSource(s));
      const hits = await Promise.all(
        prepared.map((s) => this._tileCache.tryLoadSourceTiles(s, bbox))
      );
      if (!hits.every(Boolean)) return void 0;
      return composeRasterTile({
        sources: prepared,
        mode: this.mode,
        nativeCoords,
        outputWidth,
        outputHeight,
        uint16StretchMax: this.uint16StretchMax,
        ...this.demRender ? { demRender: this.demRender } : {},
        ...this.bandMath ? { bandMath: this.bandMath } : {}
      });
    } catch {
      return void 0;
    }
  }
  /**
   * Store internal tiles returned by a worker `rgba` job (item 3) in
   * the sample cache (memory + persistent IndexedDB under each
   * source's ETag), closing the 2.2 gap where worker-composed tiles
   * bypassed persistence. Best-effort: failures never fail the tile
   * that was already composed successfully in the worker.
   *
   * @param specs — compose source specs, indexed by `sourceIndex`.
   * @param samples — returned tiles (absent for older workers).
   */
  async storeReturnedSamples(specs, samples) {
    if (!samples || samples.length === 0) return;
    try {
      await Promise.all(
        samples.map(async (sample) => {
          const spec = specs[sample.sourceIndex];
          if (!spec) return;
          await this._tileCache.put(
            prepareRasterSource(spec),
            sample.tileX,
            sample.tileY,
            sample.tile
          );
        })
      );
    } catch (err) {
      console.warn(
        "CogImageryProvider: storing worker-returned sample tiles failed (continuing without persistence):",
        err
      );
    }
  }
  async loadRgbaTileNow(x, y, level) {
    const { specs, nativeCoords, outputWidth: tw, outputHeight: th, bbox } = this.prepareCompose(x, y, level);
    const { minX, minY, maxX, maxY } = bbox;
    const fromCache = await this.tryComposeFromCache(specs, nativeCoords, tw, th, bbox);
    if (fromCache) {
      this._stats.recordPersistentHit();
      return fromCache;
    }
    if (this.workerDecoder && this._composeInWorker) {
      try {
        if (this.idbCache && typeof this.workerDecoder.composeRgbaWithSamples === "function") {
          this._stats.recordWorkerJob();
          const { rgba, samples } = await this.workerDecoder.composeRgbaWithSamples({
            sources: specs,
            mode: this.mode,
            nativeCoords,
            outputWidth: tw,
            outputHeight: th,
            uint16StretchMax: this.uint16StretchMax,
            ...this.demRender ? { demRender: this.demRender } : {},
            ...this.bandMath ? { bandMath: this.bandMath } : {},
            returnSamples: true
          });
          await this.storeReturnedSamples(specs, samples);
          return rgba;
        }
        this._stats.recordWorkerJob();
        return await this.workerDecoder.composeRgba({
          sources: specs,
          mode: this.mode,
          nativeCoords,
          outputWidth: tw,
          outputHeight: th,
          uint16StretchMax: this.uint16StretchMax,
          ...this.demRender ? { demRender: this.demRender } : {},
          ...this.bandMath ? { bandMath: this.bandMath } : {}
        });
      } catch (err) {
        console.warn(
          "CogImageryProvider: worker RGBA compose failed, falling back to main-thread compose:",
          err
        );
      }
    }
    const sources = specs.map((s) => prepareRasterSource(s));
    try {
      await Promise.all(
        sources.map((s) => loadSourceTiles(this._tileCache, s, { minX, minY, maxX, maxY }))
      );
    } catch (err) {
      console.warn("CogImageryProvider: some COG tiles failed to load:", err);
    }
    return composeRasterTile({
      sources,
      mode: this.mode,
      nativeCoords,
      outputWidth: tw,
      outputHeight: th,
      uint16StretchMax: this.uint16StretchMax,
      ...this.demRender ? { demRender: this.demRender } : {},
      ...this.bandMath ? { bandMath: this.bandMath } : {}
    });
  }
  /**
   * Final-RGBA cache front-end: repeat requests for `(x, y, level)`
   * resolve to the same byte promise (hits refresh LRU recency,
   * failures self-evict). With `tileCacheMaxEntries: 0` every call
   * loads directly.
   */
  getRgbaTile(x, y, level) {
    return this._rgbaCache.getOrLoad(
      `${level}/${x}/${y}`,
      () => this.loadRgbaTile(x, y, level)
    );
  }
  /**
   * Warm same-level neighbours of a served tile (opt-in). Neighbours
   * whose extent does not intersect the coverage rectangle are skipped
   * — they would only compose transparent pixels.
   */
  scheduleNeighborPrefetch(x, y, level) {
    if (!this._prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    const rad2deg = 180 / Math.PI;
    const rect = this.rectangle;
    const coverage = {
      west: rect.west * rad2deg,
      south: rect.south * rad2deg,
      east: rect.east * rad2deg,
      north: rect.north * rad2deg
    };
    this._panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, "web-mercator");
    const coords = directionalNeighborCoords(
      x,
      y,
      level,
      bounds,
      this._panTracker.direction()
    ).filter((c) => {
      const e = this.tileExtent(c.x, c.y, c.level);
      return e.west < coverage.east && e.east > coverage.west && e.south < coverage.north && e.north > coverage.south;
    });
    scheduleTilePrefetch(coords, (px, py, plevel) => this.getRgbaTile(px, py, plevel));
  }
  /**
   * Wrap final RGBA bytes in an `ImageBitmap`. A copy is made first so
   * the cached bytes stay immutable whatever Cesium does with the bitmap.
   *
   * @param rgba — interleaved RGBA bytes, `tileWidth * tileHeight * 4` long.
   * @returns bitmap of `tileWidth` × `tileHeight` pixels.
   */
  async rgbaToBitmap(rgba) {
    const copy = new Uint8ClampedArray(rgba.length);
    copy.set(rgba);
    return createImageBitmap(new ImageData(copy, this.tileWidth, this.tileHeight), {
      imageOrientation: "flipY",
      premultiplyAlpha: "none"
    });
  }
  /**
   * Request one Cesium imagery tile.
   *
   * Serving order:
   *   1. Warm RGBA byte cache (`_rgbaCache`) — copy + wrap (unchanged).
   *   2. Cold tile + worker bitmap fast-path (IMPROVEMENTS 2.1): the
   *      worker draws the composed pixels into an `OffscreenCanvas`,
   *      converts it with `transferToImageBitmap()`, and transfers the
   *      bitmap — returned directly, skipping the byte copy +
   *      `ImageData` wrap. The accompanying bytes populate the byte
   *      cache (when the decoder returns them), so revisits keep
   *      skipping the worker; concurrent cold requests for one tile
   *      share one compose, and sharers wrap the bytes (a bitmap is
   *      single-use — Cesium may close it). Any failure falls back to
   *      step 3 for this tile.
   *   3. Bytes path via {@link getRgbaTile} (worker `rgba` bytes or
   *      local compose), copy + wrap.
   */
  async requestImage(x, y, level) {
    this._stats.recordRequest();
    if (!this._initialized) {
      await this.readyPromise;
    }
    if (!this._metadata) {
      this._stats.recordFailure();
      console.warn("CogImageryProvider: COG metadata not yet loaded");
      return void 0;
    }
    const aq = this.adaptiveQuality;
    if (aq?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
      const cappedLevel = aq.maximumLevel;
      const shift = level - cappedLevel;
      const ancestorX = Math.floor(x / 2 ** shift);
      const ancestorY = Math.floor(y / 2 ** shift);
      level = cappedLevel;
      x = ancestorX;
      y = ancestorY;
    }
    const warm = this._rgbaCache.get(`${level}/${x}/${y}`);
    if (warm) {
      try {
        const rgba = await warm;
        const bitmap = await this.rgbaToBitmap(rgba);
        this._stats.recordCacheHit();
        this.scheduleNeighborPrefetch(x, y, level);
        return bitmap;
      } catch {
      }
    }
    this._stats.recordCacheMiss();
    const decoder = this.workerDecoder;
    if (decoder && this._composeInWorker && typeof decoder.composeBitmap === "function") {
      const key = `${level}/${x}/${y}`;
      let pending = this._pendingBitmapComposes.get(key);
      let shared = pending !== void 0;
      if (!pending) {
        const { specs, nativeCoords, outputWidth, outputHeight, bbox } = this.prepareCompose(
          x,
          y,
          level
        );
        const fromCache = await this.tryComposeFromCache(
          specs,
          nativeCoords,
          outputWidth,
          outputHeight,
          bbox
        );
        if (fromCache) {
          this._stats.recordPersistentHit();
          this.scheduleNeighborPrefetch(x, y, level);
          return this.rgbaToBitmap(fromCache);
        }
        const compose = async () => {
          const result = await decoder.composeBitmap({
            sources: specs,
            mode: this.mode,
            nativeCoords,
            outputWidth,
            outputHeight,
            uint16StretchMax: this.uint16StretchMax,
            ...this.demRender ? { demRender: this.demRender } : {},
            ...this.bandMath ? { bandMath: this.bandMath } : {},
            // Item 3: collect decoded internal tiles for persistence.
            ...this.idbCache ? { returnSamples: true } : {}
          });
          await this.storeReturnedSamples(specs, result.samples);
          return result;
        };
        const raced = this._pendingBitmapComposes.get(key);
        if (raced) {
          pending = raced;
          shared = true;
        } else {
          pending = this.adaptiveQuality ? this.adaptiveQuality.measure(compose) : compose();
          this._stats.recordWorkerJob();
          this._pendingBitmapComposes.set(key, pending);
        }
      }
      try {
        const { bitmap, rgba } = await pending;
        if (rgba) this._rgbaCache.set(key, rgba);
        this.scheduleNeighborPrefetch(x, y, level);
        if (shared && rgba) return this.rgbaToBitmap(rgba);
        return bitmap;
      } catch (err) {
        console.warn(
          "CogImageryProvider: worker bitmap compose failed, falling back to RGBA bytes path:",
          err
        );
      } finally {
        if (!shared) this.syncAdaptiveMaximumLevel();
        if (this._pendingBitmapComposes.get(key) === pending) {
          this._pendingBitmapComposes.delete(key);
        }
      }
    }
    try {
      const rgba = await this.getRgbaTile(x, y, level);
      const bitmap = await this.rgbaToBitmap(rgba);
      this.scheduleNeighborPrefetch(x, y, level);
      return bitmap;
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
  }
  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, final-RGBA cache hits/misses (Cesium-facing requests
   * only; neighbour-prefetch warmings are not counted here), worker
   * compose/decode jobs, persistent-cache composes, adaptive-cap
   * rewrites and ultimate failures, plus the effective `maximumLevel`
   * right now. A copy — mutating it is harmless.
   */
  getStats() {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }
};

// src/cesium/cog-terrain-provider.ts
var CogTerrainProvider = class {
  url;
  cesium;
  rangeFetcher;
  /** Heightmap grid width in samples per tile. */
  width;
  /** Heightmap grid height in samples per tile. */
  height;
  tilingScheme;
  errorEvent;
  credit;
  hasWaterMask = false;
  hasVertexNormals = false;
  availability;
  ready = false;
  readyPromise;
  /** Off-main-thread tile decoder when Phase 3 worker mode is enabled. */
  workerDecoder;
  /**
   * Persistent IndexedDB cache backing this provider (2.2), or
   * `undefined` when the `idbCache` option was not supplied. Survives
   * `dispose()` (that is its purpose); use `idbCache.clear()` /
   * `deleteByUrl()` to drop stored data explicitly.
   */
  idbCache;
  /**
   * Adaptive-quality controller (2.3), or `undefined` when not opted
   * in. Its effective maximum level also caps the pixel-derived
   * `maximumLevel` (see `initialize()` / `getTileDataAvailable`).
   */
  adaptiveQuality;
  _ownsWorkerDecoder;
  _prefetchNeighbors;
  /** Pan-direction tracker: favours prefetch along the movement direction. */
  _panTracker = new PanDirectionTracker();
  minimumLevel;
  maximumLevel;
  geoidOffsetMeters;
  /**
   * Decoded internal DEM tiles keyed by `${overviewLevel}#${tx},${ty}`.
   * Concurrent requests coalesce; rejected decodes self-evict.
   */
  _heightTileCache;
  /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
  _stats = new ProviderStatsCollector();
  _metadata = null;
  _bounds;
  constructor(options) {
    const Cesium = options.cesium;
    this.cesium = Cesium;
    this.url = options.url;
    this.rangeFetcher = options.rangeFetcher;
    this.width = options.width ?? 65;
    this.height = options.height ?? 65;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 18;
    this.geoidOffsetMeters = options.geoidOffsetMeters;
    this._heightTileCache = new PromiseLruCache(Math.max(0, options.tileCacheMaxEntries ?? 96));
    this.tilingScheme = new Cesium.GeographicTilingScheme();
    this.errorEvent = new Cesium.Event();
    this.credit = options.credit ? new Cesium.Credit(options.credit) : void 0;
    this._ownsWorkerDecoder = !options.cogWorkerDecoder && options.cogWorkerUrl !== void 0;
    this.workerDecoder = options.cogWorkerDecoder ?? (options.cogWorkerUrl !== void 0 ? createCogWorkerDecoderForUrl(options.cogWorkerUrl, options.cogWorkerPoolSize ?? 1) : void 0);
    this.idbCache = resolveCogIdbCache(options.idbCache);
    this.adaptiveQuality = resolveAdaptiveQualityController(options.adaptiveQuality, {
      initialMaximumLevel: this.maximumLevel,
      minimumLevel: this.minimumLevel
    });
    this._prefetchNeighbors = options.prefetchNeighbors ?? false;
    this.availability = new Cesium.TileAvailability(this.tilingScheme, 22);
    this.readyPromise = this.initialize();
  }
  /**
   * Read DEM metadata: persistent cache first (2.2 hit = zero network),
   * else in the worker when configured, else main thread; fresh parses
   * are stored in the persistent cache when enabled.
   */
  async readMetadata(url) {
    const idb = this.idbCache;
    if (idb) {
      const hit = await idb.getMetadata(url);
      if (hit) return hit;
    }
    const load = () => this.workerDecoder ? this.workerDecoder.readMetadata(url) : readCogMetadata(url, this.rangeFetcher);
    const metadata = this.adaptiveQuality ? await this.adaptiveQuality.measure(load) : await load();
    if (idb) await idb.putMetadata(url, metadata);
    this.syncAdaptiveMaximumLevel();
    return metadata;
  }
  /** Lower `maximumLevel` to the adaptive-quality cap when it is deeper. */
  syncAdaptiveMaximumLevel() {
    const aq = this.adaptiveQuality;
    if (aq) {
      this.maximumLevel = Math.min(this.maximumLevel, aq.maximumLevel);
    }
  }
  /**
   * Read COG metadata, validate suitability, and register availability.
   * Rejects (via `readyPromise`) when the COG is not a georeferenced,
   * single-band Float32 DEM.
   */
  async initialize() {
    const metadata = await this.readMetadata(this.url);
    const bits = metadata.bitsPerSample[0] ?? 0;
    const numericDepths = [1, 2, 4, 8, 16, 32, 64];
    if (!numericDepths.includes(bits)) {
      throw new Error(
        `CogTerrainProvider requires a numeric single-band DEM COG. Got ${bits}-bit samples with SampleFormat ${metadata.sampleFormat[0]}. Convert with: gdal_translate -ot Float32 -of COG ...`
      );
    }
    if (metadata.samplesPerPixel !== 1) {
      throw new Error(
        `CogTerrainProvider requires a single-band DEM COG. Got ${metadata.samplesPerPixel} bands.`
      );
    }
    const crs = getCogCrs(metadata);
    if (crs.kind !== "geographic") {
      throw new Error(
        `CogTerrainProvider requires an EPSG:4326 (degrees) DEM COG. Got CRS kind '${crs.kind}'${crs.epsg !== void 0 ? ` (EPSG:${crs.epsg})` : ""}: reproject the DEM to EPSG:4326 first (gdalwarp -t_srs EPSG:4326 -of COG ...).`
      );
    }
    const bounds = getCogBounds(metadata);
    if (!bounds || !metadata.pixelScale || metadata.pixelScale.x <= 0) {
      throw new Error(
        "CogTerrainProvider requires a georeferenced COG in EPSG:4326 (ModelPixelScale tag 33550 + ModelTiepoint tag 33922)."
      );
    }
    this._metadata = metadata;
    this._bounds = bounds;
    const derivedMax = Math.floor(Math.log2(360 / metadata.pixelScale.x));
    this.maximumLevel = Math.max(
      this.minimumLevel,
      Math.min(18, Math.min(this.maximumLevel, Number.isFinite(derivedMax) ? derivedMax : 18))
    );
    if (this.adaptiveQuality) {
      this.adaptiveQuality.setInitialMaximumLevel(this.maximumLevel);
      this.syncAdaptiveMaximumLevel();
    }
    const Cesium = this.cesium;
    for (let level = this.minimumLevel; level <= this.maximumLevel; level++) {
      const nw = this.tilingScheme.positionToTileXY(
        new Cesium.Cartographic(
          bounds.west * Math.PI / 180,
          bounds.north * Math.PI / 180
        ),
        level
      );
      const se = this.tilingScheme.positionToTileXY(
        new Cesium.Cartographic(
          bounds.east * Math.PI / 180,
          bounds.south * Math.PI / 180
        ),
        level
      );
      const minX = Math.min(nw.x, se.x);
      const maxX = Math.max(nw.x, se.x);
      const minY = Math.min(nw.y, se.y);
      const maxY = Math.max(nw.y, se.y);
      this.availability.addAvailableTileRange(level, minX, minY, maxX, maxY);
    }
    this.ready = true;
    return true;
  }
  /**
   * Cesium calls this to decide whether a tile exists before requesting it.
   */
  getTileDataAvailable(x, y, level) {
    if (!this.ready) return false;
    if (level < this.minimumLevel || level > this.maximumLevel) return false;
    return this.availability.isTileAvailable(level, x, y);
  }
  /**
   * Maximum geometric error for a level, estimated from the heightmap grid
   * size (same formula as Cesium's built-in providers).
   */
  getLevelMaximumGeometricError(level) {
    return this.cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
      this.tilingScheme.ellipsoid,
      this.width,
      this.tilingScheme.getNumberOfXTilesAtLevel(0)
    ) / (1 << level);
  }
  /**
   * Request terrain geometry for one Cesium tile: fetch the overlapping COG
   * internal tiles (at the overview level matching `level`) and resample
   * them into a `width`×`height` heightmap.
   *
   * @returns `HeightmapTerrainData`, or `undefined` when the tile does not
   *          intersect the COG extent (Cesium then falls back gracefully).
   */
  async requestTileGeometry(x, y, level) {
    this._stats.recordRequest();
    if (this.adaptiveQuality?.isCapped(level)) {
      this._stats.recordAdaptiveCappedRequest();
    }
    let result;
    try {
      result = await this.loadTileGeometry(x, y, level);
    } catch (err) {
      this._stats.recordFailure();
      throw err;
    }
    this.scheduleNeighborPrefetch(x, y, level);
    return result;
  }
  /** Warm same-level neighbours (opt-in) through the height cache. */
  scheduleNeighborPrefetch(x, y, level) {
    if (!this._prefetchNeighbors) return;
    if (level < this.minimumLevel || level > this.maximumLevel) return;
    this._panTracker.observe(x, y, level);
    const bounds = tileGridBounds(this.tilingScheme, level, "geographic");
    const coords = directionalNeighborCoords(
      x,
      y,
      level,
      bounds,
      this._panTracker.direction()
    ).filter(
      (c) => this.getTileDataAvailable(c.x, c.y, c.level)
    );
    scheduleTilePrefetch(coords, (px, py, plevel) => this.loadTileGeometry(px, py, plevel));
  }
  /**
   * Timed front-end of {@link loadTileGeometryNow}: with adaptive
   * quality enabled (2.3) each geometry load is measured and slow
   * loads lower the served level cap for subsequent requests.
   */
  async loadTileGeometry(x, y, level) {
    const aq = this.adaptiveQuality;
    if (!aq) return this.loadTileGeometryNow(x, y, level);
    try {
      return await aq.measure(() => this.loadTileGeometryNow(x, y, level));
    } finally {
      this.syncAdaptiveMaximumLevel();
    }
  }
  /** Uncached-on-entry geometry load (internal tiles still use the height cache). */
  async loadTileGeometryNow(x, y, level) {
    if (!this.ready) {
      await this.readyPromise;
    }
    if (level < this.minimumLevel || level > this.maximumLevel) {
      return void 0;
    }
    const metadata = this._metadata;
    const bounds = this._bounds;
    if (!metadata || !bounds) return void 0;
    const Cesium = this.cesium;
    const rectangle = this.tilingScheme.tileXYToRectangle(x, y, level);
    const extent = {
      west: rectangle.west * 180 / Math.PI,
      south: rectangle.south * 180 / Math.PI,
      east: rectangle.east * 180 / Math.PI,
      north: rectangle.north * 180 / Math.PI
    };
    if (extent.east < bounds.west || extent.west > bounds.east || extent.north < bounds.south || extent.south > bounds.north) {
      return void 0;
    }
    const pixelScaleX = metadata.pixelScale?.x ?? 0;
    const cogPixelsAcrossTile = pixelScaleX > 0 ? (extent.east - extent.west) / pixelScaleX : metadata.width;
    const neededDecimation = cogPixelsAcrossTile / this.width;
    const desiredWidth = neededDecimation > 1 ? metadata.width / neededDecimation : metadata.width;
    const overview = selectOverview(metadata, Math.max(1, desiredWidth));
    const effWidth = overview?.width ?? metadata.width;
    const effHeight = overview?.height ?? metadata.height;
    const effTileW = overview?.tileWidth ?? metadata.tileWidth;
    const effTileL = overview?.tileLength ?? metadata.tileLength;
    const pixels = cogExtentToPixels(metadata, extent, effWidth, effHeight);
    const gridMinX = Math.max(0, Math.floor(pixels.minX) - 1);
    const gridMaxX = Math.min(effWidth - 1, Math.ceil(pixels.maxX) + 1);
    const gridMinY = Math.max(0, Math.floor(pixels.minY) - 1);
    const gridMaxY = Math.min(effHeight - 1, Math.ceil(pixels.maxY) + 1);
    const gridW = gridMaxX - gridMinX + 1;
    const gridH = gridMaxY - gridMinY + 1;
    const grid = new Float32Array(gridW * gridH).fill(Number.NaN);
    const noData = metadata.noDataValue;
    const firstTileCol = Math.floor(gridMinX / effTileW);
    const lastTileCol = Math.floor(gridMaxX / effTileW);
    const firstTileRow = Math.floor(gridMinY / effTileL);
    const lastTileRow = Math.floor(gridMaxY / effTileL);
    const tileCoords = [];
    for (let ty = firstTileRow; ty <= lastTileRow; ty++) {
      for (let tx = firstTileCol; tx <= lastTileCol; tx++) {
        tileCoords.push({ tx, ty });
      }
    }
    const decodedTiles = await Promise.all(
      tileCoords.map(async ({ tx, ty }) => {
        try {
          const decoded = await this.decodeHeightTile(tx, ty, overview, effTileW, effTileL);
          return { tx, ty, decoded };
        } catch (err) {
          this._stats.recordFailure();
          console.warn(
            `CogTerrainProvider: failed to decode COG tile (${tx},${ty}):`,
            err
          );
          return { tx, ty, decoded: null };
        }
      })
    );
    for (const { tx, ty, decoded } of decodedTiles) {
      if (!decoded) continue;
      const tileOriginX = tx * effTileW;
      const tileOriginY = ty * effTileL;
      for (let row = 0; row < decoded.height; row++) {
        const imgY = tileOriginY + row;
        if (imgY < gridMinY || imgY > gridMaxY || imgY >= effHeight) continue;
        for (let col = 0; col < decoded.width; col++) {
          const imgX = tileOriginX + col;
          if (imgX < gridMinX || imgX > gridMaxX || imgX >= effWidth) continue;
          const value = decoded.heights[row * decoded.width + col] ?? Number.NaN;
          grid[(imgY - gridMinY) * gridW + (imgX - gridMinX)] = value === noData ? Number.NaN : value;
        }
      }
    }
    const origin = metadata.origin;
    const pixelScale = metadata.pixelScale;
    const degreesPerPixelX = pixelScale.x * (metadata.width / effWidth);
    const degreesPerPixelY = pixelScale.y * (metadata.height / effHeight);
    const buffer = new Float32Array(this.width * this.height);
    let minHeight = Number.POSITIVE_INFINITY;
    let maxHeight = Number.NEGATIVE_INFINITY;
    for (let row = 0; row < this.height; row++) {
      const lat = extent.north - (extent.north - extent.south) * row / (this.height - 1);
      const gy = (origin.lat - lat) / degreesPerPixelY - 0.5 - gridMinY;
      for (let col = 0; col < this.width; col++) {
        const lon = extent.west + (extent.east - extent.west) * col / (this.width - 1);
        const gx = (lon - origin.lon) / degreesPerPixelX - 0.5 - gridMinX;
        const rawValue = sampleBilinearHeightGrid(grid, gridW, gridH, gx, gy);
        const value = Number.isFinite(rawValue) && this.geoidOffsetMeters !== void 0 ? rawValue + (typeof this.geoidOffsetMeters === "function" ? this.geoidOffsetMeters(lon, lat) : this.geoidOffsetMeters) : rawValue;
        buffer[row * this.width + col] = value;
        if (Number.isFinite(value)) {
          if (value < minHeight) minHeight = value;
          if (value > maxHeight) maxHeight = value;
        }
      }
    }
    const fill = Number.isFinite(minHeight) ? minHeight : 0;
    if (!Number.isFinite(minHeight)) {
      minHeight = 0;
      maxHeight = 0;
    }
    for (let i = 0; i < buffer.length; i++) {
      if (!Number.isFinite(buffer[i])) buffer[i] = fill;
    }
    const heightmapOptions = {
      buffer,
      width: this.width,
      height: this.height,
      minimumHeight: minHeight,
      maximumHeight: maxHeight,
      childTileMask: 15,
      createdByUpsampling: false
    };
    return new Cesium.HeightmapTerrainData(heightmapOptions);
  }
  /**
   * Decode (or fetch from the height cache) the internal COG tile at tile
   * indices `(tx, ty)` of the chosen overview level. Cache hits refresh
   * recency (true LRU); a rejected decode evicts itself so the next
   * request retries instead of replaying the failure.
   *
   * @param overview — resolved overview level (undefined = full resolution).
   * @returns the decoded tile's dimensions and Float32 heights.
   */
  decodeHeightTile(tx, ty, overview, effTileW, effTileL) {
    const metadata = this._metadata;
    if (!metadata) {
      return Promise.reject(new Error("CogTerrainProvider: metadata not initialized."));
    }
    const level = overview?.level ?? 0;
    const key = `${level}#${tx},${ty}`;
    if (this._heightTileCache.get(key)) this._stats.recordCacheHit();
    else this._stats.recordCacheMiss();
    return this._heightTileCache.getOrLoad(key, async () => {
      const idb = this.idbCache;
      if (idb) {
        const hit = await idb.getHeights(this.url, level, tx, ty, metadata.etag);
        if (hit) {
          this._stats.recordPersistentHit();
          return hit;
        }
      }
      if (this.workerDecoder) this._stats.recordWorkerJob();
      const decoded = this.workerDecoder ? await this.workerDecoder.decodeFloat32(
        this.url,
        metadata,
        tx * effTileW,
        ty * effTileL,
        overview
      ) : await decodeCogTileFloat32(
        this.url,
        this.rangeFetcher,
        metadata,
        tx * effTileW,
        ty * effTileL,
        overview
      );
      const tile = { width: decoded.width, height: decoded.height, heights: decoded.heights };
      if (idb) await idb.putHeights(this.url, level, tx, ty, tile, metadata.etag);
      return tile;
    });
  }
  /**
   * Terminate the internally created decode worker (`cogWorkerUrl` mode).
   * A caller-supplied `cogWorkerDecoder` is left running — its lifecycle
   * belongs to the caller (e.g. one decoder shared by imagery + terrain).
   * Safe to call when no worker is configured.
   */
  /**
   * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
   * request count, internal height-tile cache hits/misses (prefetch
   * warmings included), worker decode jobs, persistent IndexedDB hits,
   * above-cap requests and failures, plus the effective `maximumLevel`
   * right now. A copy — mutating it is harmless.
   */
  getStats() {
    return { ...this._stats.snapshot(), maximumLevel: this.maximumLevel };
  }
  dispose() {
    this._heightTileCache.clear();
    if (this._ownsWorkerDecoder) {
      this.workerDecoder?.dispose();
    }
  }
};

// src/cesium/multi-cog-imagery-provider.ts
function rectanglesIntersect(a, b) {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}
var MultiCogImageryProvider = class {
  layers;
  tilingScheme;
  tileWidth;
  tileHeight;
  minimumLevel;
  maximumLevel;
  hasAlphaChannel = true;
  errorEvent;
  credit;
  mode;
  rectangle;
  ready = false;
  readyPromise;
  Cesium;
  _activeIndex;
  constructor(options) {
    if (!options.layers || options.layers.length === 0) {
      throw new Error("MultiCogImageryProvider requires at least one CogImageryProvider layer.");
    }
    this.Cesium = options.cesium;
    this.layers = options.layers;
    this.mode = options.mode ?? "mosaic";
    this._activeIndex = Math.max(0, Math.min(options.layers.length - 1, options.activeIndex ?? 0));
    const first = options.layers[0];
    this.tilingScheme = first.tilingScheme ?? new this.Cesium.WebMercatorTilingScheme();
    this.tileWidth = first.tileWidth ?? 256;
    this.tileHeight = first.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 18;
    this.errorEvent = new this.Cesium.Event();
    this.credit = options.credit ? new this.Cesium.Credit(options.credit) : void 0;
    this.rectangle = first.rectangle;
    this.readyPromise = Promise.all(options.layers.map((l) => l.readyPromise)).then(() => {
      let west = Infinity;
      let south = Infinity;
      let east = -Infinity;
      let north = -Infinity;
      for (const layer of this.layers) {
        if (layer.rectangle) {
          if (layer.rectangle.west < west) west = layer.rectangle.west;
          if (layer.rectangle.south < south) south = layer.rectangle.south;
          if (layer.rectangle.east > east) east = layer.rectangle.east;
          if (layer.rectangle.north > north) north = layer.rectangle.north;
        }
      }
      if (Number.isFinite(west)) {
        this.rectangle = new this.Cesium.Rectangle(west, south, east, north);
      }
      this.ready = true;
      return true;
    });
  }
  /** Current active layer index in `'temporal'` mode. */
  get activeIndex() {
    return this._activeIndex;
  }
  /** Switch the active layer index in `'temporal'` mode (clamped to valid range). */
  setActiveIndex(index) {
    this._activeIndex = Math.max(0, Math.min(this.layers.length - 1, Math.floor(index)));
  }
  getTileCredits() {
    return [];
  }
  async requestImage(x, y, level) {
    if (this.mode === "temporal") {
      const layer = this.layers[this._activeIndex];
      return layer ? layer.requestImage(x, y, level) : void 0;
    }
    const tileRect = this.tilingScheme.tileXYToRectangle(x, y, level);
    for (const layer of this.layers) {
      if (!layer.rectangle || rectanglesIntersect(tileRect, layer.rectangle)) {
        const res = await layer.requestImage(x, y, level);
        if (res) return res;
      }
    }
    return void 0;
  }
  /** Aggregate observability counters across all child COG layers. */
  getStats() {
    const agg = {
      requests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      workerJobs: 0,
      persistentHits: 0,
      adaptiveCappedRequests: 0,
      failures: 0,
      maximumLevel: this.maximumLevel
    };
    for (const layer of this.layers) {
      if (typeof layer.getStats === "function") {
        const s = layer.getStats();
        agg.requests += s.requests;
        agg.cacheHits += s.cacheHits;
        agg.cacheMisses += s.cacheMisses;
        agg.workerJobs += s.workerJobs;
        agg.persistentHits += s.persistentHits;
        agg.adaptiveCappedRequests += s.adaptiveCappedRequests;
        agg.failures += s.failures;
      }
    }
    return agg;
  }
  dispose() {
    for (const layer of this.layers) {
      layer.dispose?.();
    }
  }
};

export {
  CogImageryProvider,
  CogTerrainProvider,
  MultiCogImageryProvider
};
//# sourceMappingURL=chunk-XDL5CLBV.js.map