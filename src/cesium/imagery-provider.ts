/**
 * Direct CesiumJS imagery provider backed by PMTiles (integration Mode B).
 *
 * Unlike the Service Worker mode, Cesium calls `requestImage` on this
 * object and it fetches/decodes the exact tile through
 * `ShardedPMTilesSource`, so no SW registration or `pmtiles://` URL
 * rewriting is involved. Handles XYZ vs TMS request Y conventions.
 */
import { ShardedPMTilesSource, YScheme } from '../core';

/**
 * Options for the direct (Mode B) PMTiles imagery provider.
 *
 * `tileWidth`/`tileHeight` are in pixels, `minimumLevel`/`maximumLevel`
 * are zoom levels, and `requestYScheme` states whether Cesium tile
 * requests use XYZ or TMS `y` addressing.
 */
export interface PMTilesImageryProviderOptions {
  source: ShardedPMTilesSource;
  /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
  cesium: any;
  /** Tiling scheme override (defaults to `new cesium.WebMercatorTilingScheme()`). */
  tilingScheme?: any;
  /** Y-axis convention of the tiling scheme requests (default: `'xyz'`). */
  requestYScheme?: YScheme;
  tileWidth?: number;
  tileHeight?: number;
  minimumLevel?: number;
  maximumLevel?: number;
  rectangle?: any;
  credit?: string;
}

/**
 * Direct CesiumJS ImageryProvider backed by `ShardedPMTilesSource` (Mode B, no Service Worker).
 */
export class PMTilesImageryProvider {
  readonly source: ShardedPMTilesSource;
  readonly tilingScheme: any;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly minimumLevel: number;
  readonly maximumLevel: number;
  readonly rectangle: any;
  readonly credit: any;
  readonly hasAlphaChannel = true;
  readonly errorEvent: any;
  readonly ready = true;
  readonly readyPromise: Promise<boolean>;

  private readonly requestYScheme: YScheme;
  private emptyTilePromise?: Promise<ImageBitmap>;

  constructor(options: PMTilesImageryProviderOptions) {
    const Cesium = options.cesium;
    this.source = options.source;
    this.tilingScheme = options.tilingScheme ?? new Cesium.WebMercatorTilingScheme();
    this.tileWidth = options.tileWidth ?? 256;
    this.tileHeight = options.tileHeight ?? 256;
    this.minimumLevel = options.minimumLevel ?? 0;
    this.maximumLevel = options.maximumLevel ?? 20;
    this.rectangle = options.rectangle ?? this.tilingScheme.rectangle;
    this.credit = options.credit ? new Cesium.Credit(options.credit) : undefined;
    this.errorEvent = new Cesium.Event();
    this.requestYScheme = options.requestYScheme ?? 'xyz';

    this.readyPromise = this.source.init().then(() => true);
  }

  getTileCredits(): any[] {
    return [];
  }

  async requestImage(x: number, y: number, level: number): Promise<ImageBitmap | undefined> {
    const tile = await this.source.getTile(level, x, y, this.requestYScheme);
    if (!tile) {
      if (typeof ImageData !== 'undefined' && typeof createImageBitmap === 'function') {
        this.emptyTilePromise ??= createImageBitmap(new ImageData(1, 1));
        return this.emptyTilePromise;
      }
      return undefined;
    }

    const mime =
      tile.tileType === 4
        ? 'image/webp'
        : tile.tileType === 3
          ? 'image/jpeg'
          : 'image/png';

    const blob = new Blob([tile.data], { type: mime });
    return createImageBitmap(blob);
  }
}
