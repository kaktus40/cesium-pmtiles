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
import { decodeMvtTile, MvtLayer } from '../core/mvt-decoder';
import { ProviderStatsCollector, ProviderStatsReport } from '../core/provider-stats';
import { ShardedPMTilesSource } from '../core/sharded-source';
import { YScheme } from '../core/types';
import type {
  Credit,
  Event as CesiumEvent,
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
  private readonly stats = new ProviderStatsCollector();

  constructor(options: PMTilesVectorImageryProviderOptions) {
    const Cesium = options.cesium;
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
      const tile = await this.source.getTile(level, x, y, this.requestYScheme);
      const canvas = this.createCanvas(this.tileWidth, this.tileHeight);
      const ctx = canvas.getContext('2d') as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null;

      if (!tile) {
        if (ctx) {
          ctx.clearRect(0, 0, this.tileWidth, this.tileHeight);
        }
        return canvas;
      }

      let bytes = new Uint8Array(tile.data);
      if (tile.isGzipped || isGzipBytes(bytes)) {
        bytes = new Uint8Array(
          await decompressGzip(bytes, this.source.config.decompressGzip),
        );
      }

      const layers = decodeMvtTile(bytes);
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
}
