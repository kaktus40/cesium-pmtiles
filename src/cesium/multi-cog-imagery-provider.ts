/**
 * @module cesium/multi-cog-imagery-provider
 *
 * Purpose:
 *   Composite CesiumJS ImageryProvider that routes tile requests across
 *   multiple `CogImageryProvider` instances — either as a spatial mosaic
 *   (e.g. adjacent UTM Sentinel-2 tiles) or as a temporal time-series stack
 *   (switching active acquisition dates via `setActiveIndex`).
 *
 * Data flow:
 *   Cesium `requestImage(x, y, level)`
 *     -> spatial mode (`'mosaic'`): find first layer whose `rectangle` intersects
 *        `tilingScheme.tileXYToRectangle(x, y, level)` -> delegate `requestImage`
 *     -> temporal mode (`'temporal'`): delegate to `layers[activeIndex]`
 *
 * Design invariants:
 *   - Does not import `src/core` directly except `ProviderStatsReport` type,
 *     keeping `cesium-pmtiles/pmtiles` free of COG code.
 *   - `readyPromise` resolves once every child layer is ready and computes the
 *     union `rectangle` across all layers.
 */
import type {
  Credit,
  Event as CesiumEvent,
  Rectangle,
  TilingScheme,
} from 'cesium';
import type { ProviderStatsReport } from '../core/provider-stats';
import type { CogImageryProvider } from './cog-imagery-provider';

/** Routing mode for {@link MultiCogImageryProvider}. */
export type MultiCogMode = 'mosaic' | 'temporal';

/** Configuration options for {@link MultiCogImageryProvider}. */
export interface MultiCogImageryProviderOptions {
  /** Ordered list of child `CogImageryProvider` instances (at least 1). */
  layers: CogImageryProvider[];
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** `'mosaic'` (default: spatial routing) or `'temporal'` (active date index). */
  mode?: MultiCogMode;
  /** Initial active layer index when `mode === 'temporal'` (default: `0`). */
  activeIndex?: number;
  /** Minimum zoom level override (default: `0`). */
  minimumLevel?: number;
  /** Maximum zoom level override (default: `18`). */
  maximumLevel?: number;
  /** Optional credit string. */
  credit?: string;
}

function rectanglesIntersect(a: Rectangle, b: Rectangle): boolean {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

/**
 * Spatial mosaic or temporal switcher over multiple {@link CogImageryProvider} instances.
 */
export class MultiCogImageryProvider {
  readonly layers: readonly CogImageryProvider[];
  readonly tilingScheme: TilingScheme;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly minimumLevel: number;
  readonly maximumLevel: number;
  readonly hasAlphaChannel = true;
  readonly errorEvent: CesiumEvent;
  readonly credit: Credit | undefined;
  readonly mode: MultiCogMode;
  rectangle: Rectangle;
  ready = false;
  readonly readyPromise: Promise<boolean>;

  private readonly Cesium: typeof import('cesium');
  private _activeIndex: number;

  constructor(options: MultiCogImageryProviderOptions) {
    if (!options.layers || options.layers.length === 0) {
      throw new Error('MultiCogImageryProvider requires at least one CogImageryProvider layer.');
    }
    this.Cesium = options.cesium;
    this.layers = options.layers;
    this.mode = options.mode ?? 'mosaic';
    this._activeIndex = Math.max(0, Math.min(options.layers.length - 1, options.activeIndex ?? 0));
    const first = options.layers[0]!;
    this.tilingScheme = first.tilingScheme ?? new this.Cesium.WebMercatorTilingScheme();
    this.tileWidth = first.tileWidth ?? 256;
    this.tileHeight = first.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 18;
    this.errorEvent = new this.Cesium.Event();
    this.credit = options.credit ? new this.Cesium.Credit(options.credit) : undefined;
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
  get activeIndex(): number {
    return this._activeIndex;
  }

  /** Switch the active layer index in `'temporal'` mode (clamped to valid range). */
  setActiveIndex(index: number): void {
    this._activeIndex = Math.max(0, Math.min(this.layers.length - 1, Math.floor(index)));
  }

  getTileCredits(): Credit[] {
    return [];
  }

  async requestImage(x: number, y: number, level: number): Promise<ImageBitmap | ImageData | undefined> {
    if (this.mode === 'temporal') {
      const layer = this.layers[this._activeIndex];
      return layer ? layer.requestImage(x, y, level) : undefined;
    }

    const tileRect = this.tilingScheme.tileXYToRectangle(x, y, level);
    for (const layer of this.layers) {
      if (!layer.rectangle || rectanglesIntersect(tileRect, layer.rectangle)) {
        const res = await layer.requestImage(x, y, level);
        if (res) return res;
      }
    }
    return undefined;
  }

  /** Aggregate observability counters across all child COG layers. */
  getStats(): ProviderStatsReport {
    const agg: ProviderStatsReport = {
      requests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      workerJobs: 0,
      persistentHits: 0,
      adaptiveCappedRequests: 0,
      failures: 0,
      maximumLevel: this.maximumLevel,
    };
    for (const layer of this.layers) {
      if (typeof layer.getStats === 'function') {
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

  dispose(): void {
    for (const layer of this.layers) {
      layer.dispose?.();
    }
  }
}
