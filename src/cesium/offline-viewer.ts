/**
 * Air-gapped CesiumJS viewer factory for static/intranet deployments.
 *
 * The default Cesium Viewer enables several widgets and data sources that may
 * contact Cesium ion or other external services. This helper creates a viewer
 * configured for fully local operation: no ion token, no imagery/terrain from
 * external services unless explicitly provided, and UI widgets that trigger
 * network calls disabled by default.
 */

// Type-only Cesium imports (erased at build time): the namespace itself
// stays dependency-injected via the `cesium` option so consumers can
// supply any Cesium build (module, UMD global, or test fake).
import type {
  Credit,
  Event as CesiumEvent,
  HeightmapTerrainData,
  ImageryLayer,
  ImageryProvider,
  ImageryTypes,
  QuantizedMeshTerrainData,
  Rectangle,
  TerrainData,
  TerrainProvider,
  TilingScheme,
  Viewer,
} from 'cesium';

/**
 * Structural terrain-provider contract accepted by
 * {@link createOfflineViewer}. Cesium duck-types terrain providers at
 * runtime, so this describes exactly the members Cesium calls, without
 * inheriting Cesium's `TerrainProvider` base class (whose declared
 * surface includes members these providers intentionally omit). The
 * library's own `PMTilesTerrainProvider` and `CogTerrainProvider`
 * satisfy this shape.
 */
export interface OfflineTerrainProviderLike {
  /** Tiling scheme the provider serves (radians-based rectangle + tile counts). */
  readonly tilingScheme: TilingScheme;
  /** Error event raised on tile-load failures. */
  readonly errorEvent: CesiumEvent;
  /** Optional attribution credit. */
  readonly credit?: Credit | undefined;
  /** Whether the provider can report a water mask. */
  readonly hasWaterMask: boolean;
  /** Whether vertex normals are available for lighting. */
  readonly hasVertexNormals: boolean;
  /** Whether metadata loading finished. */
  readonly ready: boolean;
  /** Resolves `true` once metadata loading finished. */
  readonly readyPromise: Promise<boolean>;
  /** Request one tile's geometry (terrain data or `undefined` for "use parent"). */
  requestTileGeometry(x: number, y: number, level: number): Promise<TerrainData | HeightmapTerrainData | QuantizedMeshTerrainData | undefined> | undefined;
  /** Maximum geometric error allowed at `level` (Cesium zoom levels). */
  getLevelMaximumGeometricError(level: number): number;
  /** Whether tile data exists at `(x, y, level)`; `undefined` = unknown/try anyway. */
  getTileDataAvailable?(x: number, y: number, level: number): boolean | undefined;
}

/**
 * Structural imagery-provider contract accepted by
 * {@link createOfflineViewer} (same duck-typing rationale as
 * {@link OfflineTerrainProviderLike}). The library's own
 * `PMTilesImageryProvider` and `CogImageryProvider` satisfy this shape.
 */
export interface OfflineImageryProviderLike {
  /** Coverage rectangle in radians. */
  readonly rectangle: Rectangle;
  /** Served tile width in pixels. */
  readonly tileWidth: number;
  /** Served tile height in pixels. */
  readonly tileHeight: number;
  /** Shallowest zoom level served. */
  readonly minimumLevel: number;
  /** Deepest zoom level served (`undefined` = unbounded). */
  readonly maximumLevel: number | undefined;
  /** Tiling scheme the provider serves. */
  readonly tilingScheme: TilingScheme;
  /** Error event raised on tile-load failures. */
  readonly errorEvent: CesiumEvent;
  /** Optional attribution credit. */
  readonly credit?: Credit | undefined;
  /** Whether served images carry an alpha channel. */
  readonly hasAlphaChannel: boolean;
  /** Per-tile attribution credits (usually empty). */
  getTileCredits(x: number, y: number, level: number): Credit[];
  /** Request one tile image (`undefined` = retry later). */
  requestImage(x: number, y: number, level: number): Promise<ImageryTypes> | undefined;
}

export interface CreateOfflineViewerOptions {
  /** Cesium namespace/object (for example `import * as Cesium from 'cesium'`). */
  cesium: typeof import('cesium');
  /** Target container element or element id passed to `new Cesium.Viewer(...)`. */
  container: string | Element;
  /** Optional terrain provider (for example `PMTilesTerrainProvider`). Defaults to EllipsoidTerrainProvider. */
  terrainProvider?: OfflineTerrainProviderLike;
  /** Optional imagery provider/layer. Defaults to no base imagery (`baseLayer: false`). */
  imageryProvider?: OfflineImageryProviderLike;
  /** If true, keeps Cesium credit display container behavior (credits may still render). Default: true. */
  showCreditDisplay?: boolean;
  /** Additional Cesium.Viewer options; safe offline defaults are applied first. */
  viewerOptions?: Record<string, unknown>;
}

/**
 * Creates a Cesium Viewer with defaults suitable for air-gapped environments.
 *
 * It intentionally avoids Cesium ion defaults and external imagery. For a fully
 * offline deployment, also host CesiumJS assets locally (Workers/Widgets/Assets)
 * and set `CESIUM_BASE_URL` before creating the viewer.
 */
export function createOfflineViewer(options: CreateOfflineViewerOptions): Viewer {
  const Cesium = options.cesium;
  if (!Cesium) {
    throw new Error('createOfflineViewer requires a Cesium namespace/object (`options.cesium`).');
  }

  // Prevent accidental ion requests from implicit defaults.
  if (Cesium.Ion && 'defaultAccessToken' in Cesium.Ion) {
    Cesium.Ion.defaultAccessToken = '';
  }

  // Cesium's constructor types demand its own provider base classes,
  // but at runtime Cesium duck-types providers (exactly the members
  // the *Like interfaces above declare). Bridge the two views with
  // one localized assertion per provider; without an ImageryLayer
  // class (older/partial Cesium builds) the provider itself is passed
  // through, which Cesium also accepts as a base layer source.
  const baseLayer = (
    options.imageryProvider
      ? (Cesium.ImageryLayer
          ? new Cesium.ImageryLayer(options.imageryProvider as unknown as ImageryProvider)
          : options.imageryProvider)
      : false
  ) as ImageryLayer | false;

  const terrainProvider = (options.terrainProvider ??
    new Cesium.EllipsoidTerrainProvider()) as unknown as TerrainProvider;

  const viewer = new Cesium.Viewer(options.container, {
    animation: false,
    timeline: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    infoBox: false,
    selectionIndicator: false,
    shouldAnimate: false,
    // Critical: disable default ion-backed imagery/terrain selection.
    baseLayer,
    terrainProvider,
    // Avoid runtime queries to ion services.
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    ...(options.viewerOptions ?? {}),
  });

  if (options.showCreditDisplay === false && viewer.creditDisplay?.container) {
    viewer.creditDisplay.container.style.display = 'none';
  }

  return viewer;
}
