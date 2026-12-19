/**
 * Zero-dependency CesiumJS ImageryProvider for Mapbox Vector Tiles (`.mvt`/`.pbf`)
 * stored inside PMTiles v3 archives.
 *
 * Role in the data flow: fetches raw MVT bytes via `ShardedPMTilesSource`,
 * decompresses gzip if needed, decodes layers/features via `decodeMvtTile`,
 * and rasterizes geometries and optional labels onto a 2D canvas for CesiumJS
 * (drapable onto terrain or 3D Tiles via `tileset.imageryLayers`).
 *
 * Design invariants:
 * - Imports core symbols from their defining modules rather than `../core`
 *   so `cesium-pmtiles/pmtiles` stays free of COG decoder code.
 * - Uses `OffscreenCanvas` (when available) or `document.createElement('canvas')`
 *   (or an injected `canvasFactory` for tests/custom renderers).
 */
import { decompressGzip, isGzipBytes } from '../core/gzip';
import { decodeMvtTile, MvtFeature, MvtLayer, MvtPoint } from '../core/mvt-decoder';
import { PromiseLruCache } from '../core/promise-lru-cache';
import { ProviderStatsCollector, ProviderStatsReport } from '../core/provider-stats';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { YScheme } from '../core/types';
import type {
  Credit,
  Event as CesiumEvent,
  ImageryLayerFeatureInfo,
  Rectangle,
  TilingScheme,
} from 'cesium';

/** Canvas-like object returned to CesiumJS `ImageryLayer`. */
export type VectorCanvasLike = HTMLCanvasElement | OffscreenCanvas;

/** Styling options for a single MVT layer or default fallback style. */
export interface MvtLayerStyle {
  /** Whether to draw this layer (default: `true`). */
  visible?: boolean;
  /** Polygon/Point fill CSS color (default: `'rgba(56, 189, 248, 0.35)'`). */
  fillStyle?: string;
  /** LineString/Polygon stroke CSS color (default: `'#38bdf8'`). */
  strokeStyle?: string;
  /** Stroke width in canvas pixels (default: `1.5`). */
  lineWidth?: number;
  /** Point radius in canvas pixels (default: `3`). */
  pointRadius?: number;
  /** Feature property key to render as a text label (e.g. `'name'`). */
  textField?: string;
  /** CSS font used for labels (default: `'11px system-ui, sans-serif'`). */
  font?: string;
  /** CSS fill color for labels (default: `'#ffffff'`). */
  textColor?: string;
  /** CSS stroke halo color for labels (default: `'rgba(15, 23, 42, 0.85)'`). */
  textHaloColor?: string;
}

/** Configuration options for {@link PMTilesVectorImageryProvider}. */
export interface PMTilesVectorImageryProviderOptions {
  source: ShardedPMTilesSource;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** Tiling scheme override (defaults to `new cesium.WebMercatorTilingScheme()`). */
  tilingScheme?: TilingScheme;
  /** Y-axis convention of Cesium tiling scheme requests (default: `'xyz'`). */
  requestYScheme?: YScheme;
  /** Output canvas width in pixels (default: `256`). */
  tileWidth?: number;
  /** Output canvas height in pixels (default: `256`). */
  tileHeight?: number;
  minimumLevel?: number;
  maximumLevel?: number;
  rectangle?: Rectangle;
  credit?: string;
  /** Optional background fill color (default: transparent). */
  backgroundColor?: string;
  /** Fallback style applied to any layer without an explicit entry in `layerStyles`. */
  defaultStyle?: MvtLayerStyle;
  /** Per-layer style overrides keyed by MVT layer name. */
  layerStyles?: Record<string, MvtLayerStyle>;
  /** Custom canvas factory (useful in tests or headless environments). */
  canvasFactory?: (width: number, height: number) => VectorCanvasLike;
  /** Maximum decoded MVT tiles kept in the LRU cache (default: `96`; `0` disables). */
  tileCacheMaxEntries?: number;
}

const DEFAULT_LAYER_STYLE: Required<Omit<MvtLayerStyle, 'textField'>> = {
  visible: true,
  fillStyle: 'rgba(56, 189, 248, 0.35)',
  strokeStyle: '#38bdf8',
  lineWidth: 1.5,
  pointRadius: 3,
  font: '11px system-ui, sans-serif',
  textColor: '#ffffff',
  textHaloColor: 'rgba(15, 23, 42, 0.85)',
};

function defaultCreateCanvas(width: number, height: number): VectorCanvasLike {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new Error('No Canvas implementation available (OffscreenCanvas or document.createElement)');
}

function drawMvtLayers(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  layers: MvtLayer[],
  width: number,
  height: number,
  backgroundColor: string | undefined,
  defaultStyle: MvtLayerStyle,
  layerStyles: Record<string, MvtLayerStyle>,
): void {
  ctx.clearRect(0, 0, width, height);
  if (backgroundColor) {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, width, height);
  }

  for (const layer of layers) {
    const override = layerStyles[layer.name];
    const style = {
      ...DEFAULT_LAYER_STYLE,
      ...defaultStyle,
      ...override,
    };
    if (!style.visible) continue;

    const scaleX = width / (layer.extent || 4096);
    const scaleY = height / (layer.extent || 4096);

    ctx.fillStyle = style.fillStyle;
    ctx.strokeStyle = style.strokeStyle;
    ctx.lineWidth = style.lineWidth;

    for (const feature of layer.features) {
      if (feature.type === 'Point') {
        for (const ring of feature.geometry) {
          for (const pt of ring) {
            const px = pt.x * scaleX;
            const py = pt.y * scaleY;
            ctx.beginPath();
            ctx.arc(px, py, style.pointRadius, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (feature.type === 'LineString') {
        ctx.beginPath();
        for (const line of feature.geometry) {
          for (let i = 0; i < line.length; i++) {
            const px = line[i]!.x * scaleX;
            const py = line[i]!.y * scaleY;
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
        }
        ctx.stroke();
      } else if (feature.type === 'Polygon') {
        ctx.beginPath();
        for (const ring of feature.geometry) {
          for (let i = 0; i < ring.length; i++) {
            const px = ring[i]!.x * scaleX;
            const py = ring[i]!.y * scaleY;
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
        }
        ctx.fill('evenodd');
        if (style.lineWidth > 0) {
          ctx.stroke();
        }
      }

      if (style.textField && feature.properties[style.textField] !== undefined) {
        const anchor = feature.geometry[0]?.[0];
        if (anchor) {
          const text = String(feature.properties[style.textField]);
          const px = anchor.x * scaleX;
          const py = anchor.y * scaleY;
          ctx.font = style.font;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = style.textHaloColor;
          ctx.strokeText(text, px, py);
          ctx.fillStyle = style.textColor;
          ctx.fillText(text, px, py);
          // Restore feature stroke/fill styles for subsequent features.
          ctx.fillStyle = style.fillStyle;
          ctx.strokeStyle = style.strokeStyle;
          ctx.lineWidth = style.lineWidth;
        }
      }
    }
  }
}

/**
 * CesiumJS ImageryProvider that decodes `.mvt`/`.pbf` tiles from a
 * {@link ShardedPMTilesSource} and renders them to a 2D canvas.
 */
export class PMTilesVectorImageryProvider {
  readonly source: ShardedPMTilesSource;
  readonly tilingScheme: TilingScheme;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly minimumLevel: number;
  readonly maximumLevel: number;
  readonly rectangle: Rectangle;
  readonly credit: Credit | undefined;
  readonly hasAlphaChannel = true;
  readonly errorEvent: CesiumEvent;
  readonly ready = true;
  readonly readyPromise: Promise<boolean>;

  private readonly requestYScheme: YScheme;
  private readonly backgroundColor?: string;
  private readonly defaultStyle: MvtLayerStyle;
  private readonly layerStyles: Record<string, MvtLayerStyle>;
  private readonly createCanvas: (width: number, height: number) => VectorCanvasLike;
  private readonly Cesium: typeof import('cesium');
  private readonly layerCache: PromiseLruCache<MvtLayer[] | null>;
  private readonly stats = new ProviderStatsCollector();

  constructor(options: PMTilesVectorImageryProviderOptions) {
    const Cesium = options.cesium;
    this.Cesium = Cesium;
    this.source = options.source;
    this.tilingScheme = options.tilingScheme ?? new Cesium.WebMercatorTilingScheme();
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 16;
    this.rectangle = options.rectangle ?? this.tilingScheme.rectangle;
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this.errorEvent = new Cesium.Event();
    this.requestYScheme = options.requestYScheme ?? 'xyz';
    this.backgroundColor = options.backgroundColor;
    this.defaultStyle = options.defaultStyle ?? {};
    this.layerStyles = options.layerStyles ?? {};
    this.createCanvas = options.canvasFactory ?? defaultCreateCanvas;
    this.layerCache = new PromiseLruCache<MvtLayer[] | null>(
      Math.max(0, options.tileCacheMaxEntries ?? 96),
      { isCacheable: (layers) => layers !== null },
    );

    this.readyPromise = this.source.init().then(() => true);
  }

  getTileCredits(): Credit[] {
    return [];
  }

  /** Return cumulative provider request/failure counters. */
  getStats(): ProviderStatsReport {
    return {
      ...this.stats.snapshot(),
      maximumLevel: this.maximumLevel,
    };
  }

  /** Fetch, decompress, and decode MVT layers for `(x, y, level)` through the LRU cache. */
  private loadDecodedLayers(x: number, y: number, level: number): Promise<MvtLayer[] | null> {
    const key = `${level}/${x}/${y}`;
    if (this.layerCache.get(key)) this.stats.recordCacheHit();
    else this.stats.recordCacheMiss();

    return this.layerCache.getOrLoad(key, async () => {
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      if (!tile) return null;
      let bytes = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = new Uint8Array(
          await decompressGzip(bytes, this.source.config.decompressGzip),
        );
      }
      return decodeMvtTile(bytes);
    });
  }

  /**
   * Fetch, decode, and rasterize one MVT tile into a 2D canvas.
   */
  async requestImage(
    x: number,
    y: number,
    level: number,
  ): Promise<VectorCanvasLike | undefined> {
    this.stats.recordRequest();
    try {
      const layers = await this.loadDecodedLayers(x, y, level);
      const canvas = this.createCanvas(this.tileWidth, this.tileHeight);
      const ctx = canvas.getContext('2d') as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null;

      if (!layers) {
        if (ctx) {
          ctx.clearRect(0, 0, this.tileWidth, this.tileHeight);
        }
        return canvas;
      }

      if (ctx) {
        drawMvtLayers(
          ctx,
          layers,
          this.tileWidth,
          this.tileHeight,
          this.backgroundColor,
          this.defaultStyle,
          this.layerStyles,
        );
      }
      return canvas;
    } catch (err) {
      this.stats.recordFailure();
      throw err;
    }
  }

  /**
   * Pick vector features at `(longitude, latitude)` (radians) inside tile `(x, y, level)`.
   */
  async pickFeatures(
    x: number,
    y: number,
    level: number,
    longitude: number,
    latitude: number,
  ): Promise<ImageryLayerFeatureInfo[] | undefined> {
    const layers = await this.loadDecodedLayers(x, y, level);
    if (!layers || layers.length === 0) return undefined;

    const uv = this.lonLatToTileUv(x, y, level, longitude, latitude);
    if (!uv) return undefined;

    const matches: ImageryLayerFeatureInfo[] = [];
    for (let li = layers.length - 1; li >= 0; li--) {
      const layer = layers[li]!;
      const style = { ...DEFAULT_LAYER_STYLE, ...this.defaultStyle, ...this.layerStyles[layer.name] };
      if (!style.visible) continue;

      const extent = layer.extent || 4096;
      const px = uv.u * extent;
      const py = uv.v * extent;
      const tolerance = (Math.max(6, style.pointRadius + 2, style.lineWidth + 2) / this.tileWidth) * extent;

      for (const feature of layer.features) {
        if (!hitTestMvtFeature(feature, px, py, tolerance)) continue;
        matches.push(this.buildFeatureInfo(layer.name, feature));
      }
    }
    return matches.length > 0 ? matches : undefined;
  }

  private lonLatToTileUv(
    x: number,
    y: number,
    level: number,
    longitude: number,
    latitude: number,
  ): { u: number; v: number } | null {
    const scheme = this.tilingScheme as unknown as {
      tileXYToNativeRectangle?: (x: number, y: number, level: number) => Rectangle;
      projection?: { project?: (carto: unknown) => { x: number; y: number } };
    };
    if (
      typeof scheme.tileXYToNativeRectangle === 'function' &&
      typeof scheme.projection?.project === 'function' &&
      typeof this.Cesium.Cartographic === 'function'
    ) {
      const nativeRect = scheme.tileXYToNativeRectangle(x, y, level);
      const projected = scheme.projection.project(new this.Cesium.Cartographic(longitude, latitude));
      const w = nativeRect.east - nativeRect.west;
      const h = nativeRect.north - nativeRect.south;
      if (w <= 0 || h <= 0) return null;
      return {
        u: (projected.x - nativeRect.west) / w,
        v: (nativeRect.north - projected.y) / h,
      };
    }

    const rect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const w = rect.east - rect.west;
    const h = rect.north - rect.south;
    if (w <= 0 || h <= 0) return null;
    return {
      u: (longitude - rect.west) / w,
      v: (rect.north - latitude) / h,
    };
  }

  private buildFeatureInfo(layerName: string, feature: MvtFeature): ImageryLayerFeatureInfo {
    const FeatureInfoCtor = (
      this.Cesium as unknown as {
        ImageryLayerFeatureInfo?: new () => ImageryLayerFeatureInfo;
      }
    ).ImageryLayerFeatureInfo;

    const info: ImageryLayerFeatureInfo =
      typeof FeatureInfoCtor === 'function'
        ? new FeatureInfoCtor()
        : ({} as ImageryLayerFeatureInfo);

    const props = feature.properties;
    const rawName = props.name ?? props.label ?? props.id ?? feature.id ?? layerName;
    info.name = String(rawName);
    info.data = { layer: layerName, ...(feature.id !== undefined ? { id: feature.id } : {}), ...props };
    if (typeof info.configureDescriptionFromProperties === 'function') {
      info.configureDescriptionFromProperties(props);
    } else {
      const entries = Object.entries(props);
      info.description =
        entries.length > 0
          ? entries.map(([k, v]) => `${k}: ${String(v)}`).join('<br/>')
          : layerName;
    }
    return info;
  }
}

function pointToSegmentDistSq(px: number, py: number, a: MvtPoint, b: MvtPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - a.x) ** 2 + (py - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return (px - projX) ** 2 + (py - projY) ** 2;
}

function pointInMvtRings(px: number, py: number, rings: MvtPoint[][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i]!.x;
      const yi = ring[i]!.y;
      const xj = ring[j]!.x;
      const yj = ring[j]!.y;
      const intersect =
        yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
  }
  return inside;
}

function hitTestMvtFeature(feature: MvtFeature, px: number, py: number, tolerance: number): boolean {
  const tolSq = tolerance * tolerance;
  if (feature.type === 'Point') {
    for (const ring of feature.geometry) {
      for (const pt of ring) {
        if ((pt.x - px) ** 2 + (pt.y - py) ** 2 <= tolSq) return true;
      }
    }
    return false;
  }
  if (feature.type === 'LineString') {
    for (const ring of feature.geometry) {
      for (let i = 1; i < ring.length; i++) {
        if (pointToSegmentDistSq(px, py, ring[i - 1]!, ring[i]!) <= tolSq) return true;
      }
    }
    return false;
  }
  if (feature.type === 'Polygon') {
    return pointInMvtRings(px, py, feature.geometry);
  }
  return false;
}
