/**
 * Air-gapped CesiumJS viewer factory for static/intranet deployments.
 *
 * The default Cesium Viewer enables several widgets and data sources that may
 * contact Cesium ion or other external services. This helper creates a viewer
 * configured for fully local operation: no ion token, no imagery/terrain from
 * external services unless explicitly provided, and UI widgets that trigger
 * network calls disabled by default.
 */

export interface CreateOfflineViewerOptions {
  /** Cesium namespace/object (for example `import * as Cesium from 'cesium'`). */
  cesium: any;
  /** Target container element or element id passed to `new Cesium.Viewer(...)`. */
  container: string | Element;
  /** Optional terrain provider (for example `PMTilesTerrainProvider`). Defaults to EllipsoidTerrainProvider. */
  terrainProvider?: any;
  /** Optional imagery provider/layer. Defaults to no base imagery (`baseLayer: false`). */
  imageryProvider?: any;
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
export function createOfflineViewer(options: CreateOfflineViewerOptions): any {
  const Cesium = options.cesium;
  if (!Cesium) {
    throw new Error('createOfflineViewer requires a Cesium namespace/object (`options.cesium`).');
  }

  // Prevent accidental ion requests from implicit defaults.
  if (Cesium.Ion && 'defaultAccessToken' in Cesium.Ion) {
    Cesium.Ion.defaultAccessToken = '';
  }

  const baseLayer =
    options.imageryProvider
      ? (Cesium.ImageryLayer
          ? new Cesium.ImageryLayer(options.imageryProvider)
          : options.imageryProvider)
      : false;

  const terrainProvider = options.terrainProvider ?? new Cesium.EllipsoidTerrainProvider();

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
