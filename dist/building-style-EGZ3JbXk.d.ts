import * as cesium from 'cesium';
import { TilingScheme, Rectangle, Credit, Event, ImageryLayerFeatureInfo, TileAvailability, QuantizedMeshTerrainData, HeightmapTerrainData, Cesium3DTileFeature, Color, Cesium3DTileStyle, CustomShader } from 'cesium';
import { a as AdaptiveQualityController, Y as YScheme, b as AdaptiveQualityOptions, j as ProviderStatsReport } from './range-fetcher-DmUYYOkR.js';
import { S as ShardedPMTilesSource, i as TerrainRgbEncoding, a as DecodedRgbaImage } from './terrain-rgb-CTahzx-C.js';

/**
 * Options for the direct (Mode B) PMTiles imagery provider.
 *
 * `tileWidth`/`tileHeight` are in pixels, `minimumLevel`/`maximumLevel`
 * are zoom levels, and `requestYScheme` states whether Cesium tile
 * requests use XYZ or TMS `y` addressing.
 */
interface PMTilesImageryProviderOptions {
    source: ShardedPMTilesSource;
    /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
    /** Tiling scheme override (defaults to `new cesium.WebMercatorTilingScheme()`). */
    tilingScheme?: TilingScheme;
    /** Y-axis convention of the tiling scheme requests (default: `'xyz'`). */
    requestYScheme?: YScheme;
    tileWidth?: number;
    tileHeight?: number;
    minimumLevel?: number;
    maximumLevel?: number;
    rectangle?: Rectangle;
    credit?: string;
    /**
     * Maximum decoded `ImageBitmap`s kept in the tile cache (default: 96;
     * `0` disables). Keyed by requested `(level, x, y)`. Each entry is a
     * 256×256 bitmap (~256 KiB decoded), so 96 entries bound ~24 MiB.
     * Evicted bitmaps are closed to release their decoded buffers.
     */
    tileCacheMaxEntries?: number;
    /**
     * Prefetch the four same-level neighbour tiles after every served
     * tile (default: `false`). Trades up to 4 speculative decodes per
     * tile for pan latency; enable only when bandwidth is plentiful or
     * tiles are known to be re-read (e.g. local/shared datasets).
     */
    prefetchNeighbors?: boolean;
    /**
     * Bandwidth-aware adaptive quality (opt-in, parity with the COG
     * imagery provider): time the archive init and each uncached tile
     * fetch/decode; slow loads lower the served level cap (one level
     * per slow load, two per severe load) and requests deeper than the
     * cap are served from the capped ancestor tile, upscaled by Cesium.
     * `true` uses the defaults (slow > 1500 ms); pass an options object
     * to tune thresholds (`targetTileMs`, `severeTileMs`,
     * `minimumLevel`, `allowUpgrade`, injectable `now`) or a shared
     * {@link AdaptiveQualityController}. The effective cap is mirrored
     * on the public `maximumLevel` property.
     */
    adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions;
}
/**
 * Direct CesiumJS ImageryProvider backed by `ShardedPMTilesSource` (Mode B, no Service Worker).
 */
declare class PMTilesImageryProvider {
    readonly source: ShardedPMTilesSource;
    readonly tilingScheme: TilingScheme;
    readonly tileWidth: number;
    readonly tileHeight: number;
    readonly minimumLevel: number;
    /**
     * Deepest level served. Starts at the `maximumLevel` option; the
     * adaptive-quality controller (when enabled) lowers it as slow
     * loads are observed — read it fresh rather than caching the value.
     */
    maximumLevel: number;
    /** Adaptive-quality controller, or `undefined` when not opted in. */
    readonly adaptiveQuality?: AdaptiveQualityController;
    readonly rectangle: Rectangle;
    readonly credit: Credit | undefined;
    readonly hasAlphaChannel = true;
    readonly errorEvent: Event;
    readonly ready = true;
    readonly readyPromise: Promise<boolean>;
    private readonly requestYScheme;
    /** Configured `maximumLevel` ceiling the adaptive cap can never exceed. */
    private readonly configuredMaximumLevel;
    private readonly prefetchNeighbors;
    /** Pan-direction tracker: favours prefetch along the movement direction. */
    private readonly panTracker;
    /**
     * Encoded tile payloads (`data` + `mime`) by `${level}/${x}/${y}` request
     * coordinates. Caching encoded bytes instead of single-use `ImageBitmap`s
     * ensures each `requestImage` caller (e.g. both Globe and `ModelPrimitiveImagery`
     * draping) receives a fresh, un-detached `ImageBitmap` — CesiumJS closes/detaches
     * `ImageBitmap` instances after `texImage2D`.
     */
    private readonly bitmapCache;
    /** Shared 1×1 transparent ImageData returned synchronously on missing tiles. */
    private readonly emptyTileImageData;
    /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
    private readonly _stats;
    constructor(options: PMTilesImageryProviderOptions);
    /** Mirror the adaptive-quality cap onto the public `maximumLevel`. */
    private syncAdaptiveMaximumLevel;
    getTileCredits(): Credit[];
    /**
     * Fetch one tile's encoded bytes through the LRU cache.
     * Returns `undefined` when the archive has no such tile.
     */
    private loadEncodedTile;
    /**
     * Fetch + decode one tile into a fresh `ImageBitmap`.
     * Returns `undefined` when the archive has no such tile.
     */
    private loadDecodedTile;
    /** Warm the four same-level neighbours of a served tile (opt-in). */
    private scheduleNeighborPrefetch;
    requestImage(x: number, y: number, level: number): Promise<ImageBitmap | ImageData | undefined>;
    /**
     * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
     * request count, decoded-bitmap cache hits/misses (prefetch warmings
     * included), adaptive-cap rewrites and failures, plus the effective
     * `maximumLevel` right now. A copy — mutating it is harmless.
     */
    getStats(): ProviderStatsReport;
    /**
     * Drop the decoded-bitmap cache, closing every settled bitmap.
     * Pending decodes close as they settle. The provider should not be
     * used afterwards (Cesium holds no reference to it once removed).
     */
    dispose(): void;
}

/** Canvas-like object returned to CesiumJS `ImageryLayer`. */
type VectorCanvasLike = HTMLCanvasElement | OffscreenCanvas;
/** Styling options for a single MVT layer or default fallback style. */
interface MvtLayerStyle {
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
interface PMTilesVectorImageryProviderOptions {
    source: ShardedPMTilesSource;
    /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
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
/**
 * CesiumJS ImageryProvider that decodes `.mvt`/`.pbf` tiles from a
 * {@link ShardedPMTilesSource} and renders them to a 2D canvas.
 */
declare class PMTilesVectorImageryProvider {
    readonly source: ShardedPMTilesSource;
    readonly tilingScheme: TilingScheme;
    readonly tileWidth: number;
    readonly tileHeight: number;
    readonly minimumLevel: number;
    readonly maximumLevel: number;
    readonly rectangle: Rectangle;
    readonly credit: Credit | undefined;
    readonly hasAlphaChannel = true;
    readonly errorEvent: Event;
    readonly ready = true;
    readonly readyPromise: Promise<boolean>;
    private readonly requestYScheme;
    private readonly backgroundColor?;
    private readonly defaultStyle;
    private readonly layerStyles;
    private readonly createCanvas;
    private readonly Cesium;
    private readonly layerCache;
    private readonly stats;
    constructor(options: PMTilesVectorImageryProviderOptions);
    getTileCredits(): Credit[];
    /** Return cumulative provider request/failure counters. */
    getStats(): ProviderStatsReport;
    /** Fetch, decompress, and decode MVT layers for `(x, y, level)` through the LRU cache. */
    private loadDecodedLayers;
    /**
     * Fetch, decode, and rasterize one MVT tile into a 2D canvas.
     */
    requestImage(x: number, y: number, level: number): Promise<VectorCanvasLike | undefined>;
    /**
     * Pick vector features at `(longitude, latitude)` (radians) inside tile `(x, y, level)`.
     */
    pickFeatures(x: number, y: number, level: number, longitude: number, latitude: number): Promise<ImageryLayerFeatureInfo[] | undefined>;
    private lonLatToTileUv;
    private buildFeatureInfo;
}

/**
 * Options for the direct (Mode B) quantized-mesh terrain provider.
 * `requestYScheme` defaults to `'xyz'` because Cesium's `GeographicTilingScheme`
 * passes north-origin tile rows to `getTileDataAvailable` and `requestTileGeometry`.
 */
interface PMTilesTerrainProviderOptions {
    source: ShardedPMTilesSource;
    /** Cesium namespace (e.g. `import * as Cesium from 'cesium'`). */
    cesium: typeof cesium;
    /** Y-axis convention of incoming Cesium requests (default: `'xyz'`). */
    requestYScheme?: YScheme;
    /**
     * Report vertex-normal lighting capability to Cesium (default `false`).
     * Unlike an HTTP terrain origin there is nothing to negotiate: tile
     * payloads are pre-baked into the PMTiles archive, so whatever
     * extensions the archive tiles carry (oct normals id 1, water mask
     * id 2 — see `quantized-mesh.ts`) are decoded and forwarded to
     * `QuantizedMeshTerrainData` as-is; this flag only declares the
     * capability. Set it `true` when your tiles carry normals and you
     * want Cesium's terrain lighting to use them.
     */
    requestVertexNormals?: boolean;
    /** Same capability reporting for the water-mask extension (default `false`). */
    requestWaterMask?: boolean;
    credit?: string;
    /**
     * Maximum decoded quantized meshes kept in the tile cache (default: 96;
     * `0` disables). Keyed by requested `(level, x, y)`.
     */
    tileCacheMaxEntries?: number;
    /**
     * Prefetch the four same-level neighbour tiles after every served
     * tile (default: `false`), limited to tiles the availability ranges
     * (or, without ranges, the pyramid bounds) allow.
     */
    prefetchNeighbors?: boolean;
    /**
     * Highest zoom level served (default 22, further limited by
     * `layer.json.maxzoom` and by the deepest level present in
     * `layer.json.available` when ranges are published). The
     * adaptive-quality controller mirrors its effective cap here.
     */
    maximumLevel?: number;
    /**
     * Terrain tile payload encoding (default: `'quantized-mesh'`).
     * `'terrain-rgb'` (Mapbox) and `'terrarium'` (Mapzen/AWS) decode PNG/WebP
     * RGB tiles exclusively into `Cesium.HeightmapTerrainData` (never generating
     * `quantized-mesh` on the fly).
     */
    encoding?: 'quantized-mesh' | TerrainRgbEncoding;
    /**
     * Tiling scheme override (`'geographic'` or `'web-mercator'`). Defaults to
     * `'geographic'` for `'quantized-mesh'` and `'web-mercator'` for
     * `'terrain-rgb'` / `'terrarium'`.
     */
    tilingScheme?: 'geographic' | 'web-mercator';
    /**
     * Constant vertical geoid offset in metres added to decoded elevations in
     * `'terrain-rgb'` / `'terrarium'` mode (`H_ellipsoidal = H_orthometric + N`).
     * Defaults to `layer.json.geoidOffsetMeters` when present.
     */
    geoidOffsetMeters?: number;
    /** Output heightmap grid size per tile in `'terrain-rgb'` / `'terrarium'` mode (default: `65`). */
    heightmapSize?: number;
    /** Optional custom image decoder callback for `'terrain-rgb'` / `'terrarium'` mode (useful in Node/tests). */
    decodeRgba?: (bytes: Uint8Array) => Promise<DecodedRgbaImage>;
    /**
     * Bandwidth-aware adaptive quality (opt-in, parity with the COG
     * terrain provider): time the archive init and each uncached tile
     * load; slow loads lower the served level cap (one level per slow
     * load, two per severe load), above-cap levels report unavailable
     * via `getTileDataAvailable` so Cesium falls back to the parent,
     * and direct above-cap requests return `undefined`. `true` uses
     * the defaults (slow > 1500 ms); pass an options object to tune
     * thresholds or a shared {@link AdaptiveQualityController}.
     */
    adaptiveQuality?: boolean | AdaptiveQualityController | AdaptiveQualityOptions;
}
/**
 * Direct CesiumJS TerrainProvider for quantized-mesh-1.0 PMTiles archives (Mode B, no Service Worker).
 */
declare class PMTilesTerrainProvider {
    readonly source: ShardedPMTilesSource;
    readonly tilingScheme: TilingScheme;
    readonly errorEvent: Event;
    readonly credit: Credit | undefined;
    readonly hasWaterMask: boolean;
    readonly hasVertexNormals: boolean;
    readonly availability: TileAvailability;
    /**
     * Deepest level served: starts at the `maximumLevel` option
     * (default 22), is clamped to the deepest `layer.json` availability
     * level during init, and is lowered further by the adaptive-quality
     * controller (when enabled) as slow loads are observed.
     */
    maximumLevel: number;
    /** Adaptive-quality controller, or `undefined` when not opted in. */
    readonly adaptiveQuality?: AdaptiveQualityController;
    ready: boolean;
    readonly readyPromise: Promise<boolean>;
    private readonly Cesium;
    private readonly encoding;
    private readonly schemeKind;
    private geoidOffsetMeters;
    private readonly heightmapSize;
    private readonly decodeRgba;
    private readonly requestYScheme;
    private readonly prefetchNeighbors;
    /** Pan-direction tracker: favours prefetch along the movement direction. */
    private readonly panTracker;
    /**
     * Decoded meshes by `${level}/${x}/${y}` request coordinates.
     * Absences (`null`) and failures self-evict, so later requests retry.
     */
    private readonly meshCache;
    private readonly heightCache;
    /** Observability counters (see `core/provider-stats.ts`); read via {@link getStats}. */
    private readonly _stats;
    private layerJson;
    constructor(options: PMTilesTerrainProviderOptions);
    /** Mirror the adaptive-quality cap onto the public `maximumLevel`. */
    private syncAdaptiveMaximumLevel;
    private initialize;
    /**
     * Populate `this.availability` for levels `0..maxLevel` when `layer.json.available`
     * is omitted, using `layer.json.bounds` when available or the full geographic grid.
     */
    private registerFallbackAvailability;
    getLevelMaximumGeometricError(level: number): number;
    getTileDataAvailable(x: number, y: number, level: number): boolean;
    /**
     * Fetch + decode one RGB-encoded elevation tile (`terrain-rgb` / `terrarium`)
     * into a resampled `DecodedHeightGrid`.
     */
    private decodeHeightTile;
    /**
     * Fetch + gunzip + decode one tile, through the decoded-mesh cache.
     * Returns `null` when the archive has no such tile.
     */
    private decodeTileGeometry;
    /** Warm same-level neighbours (opt-in) through the decoded-mesh cache. */
    private scheduleNeighborPrefetch;
    requestTileGeometry(x: number, y: number, level: number): Promise<QuantizedMeshTerrainData | HeightmapTerrainData | undefined>;
    /**
     * Observability snapshot (see `core/provider-stats.ts`): Cesium-facing
     * request count, decoded-mesh cache hits/misses (prefetch warmings
     * included), above-cap turn-aways and failures, plus the effective
     * `maximumLevel` right now. A copy — mutating it is harmless.
     */
    getStats(): ProviderStatsReport;
}

/**
 * One `pmtiles://` registry entry: the dataset source plus the Y-axis
 * convention (`'xyz'` or `'tms'`) used by incoming Cesium requests.
 */
interface PMTilesRegistryEntry {
    source: ShardedPMTilesSource;
    requestYScheme?: YScheme;
}
/**
 * Registry mapping a `pmtiles://<alias>` alias to either a bare
 * `ShardedPMTilesSource` or a `PMTilesRegistryEntry` with request options.
 */
type PMTilesRegistry = Map<string, PMTilesRegistryEntry | ShardedPMTilesSource>;
/**
 * Resolve a `pmtiles://<datasetAlias>/...` resource directly to a standalone
 * `ArrayBuffer` (decompressing gzipped `.glb`/`.gltf`/`.bin`/`.terrain` payloads).
 *
 * Useful for passing cached PMTiles 3D Tiles payloads straight into external
 * decoders (such as `cesiumjs-open-sensor` `Tiles3dWorkerPool`) without
 * triggering duplicate network fetches. Returns `null` when the URL is not a
 * registered `pmtiles://` resource or when the tile/resource is absent.
 */
declare function fetchPMTilesResourceBytes(url: string, registry: PMTilesRegistry): Promise<ArrayBuffer | null>;
/**
 * Install a `pmtiles://<datasetAlias>/...` interceptor on `Cesium.Resource.prototype._makeRequest`
 * (or `Cesium.Resource.fetch`) so `Cesium3DTileset` and `CesiumTerrainProvider` can load
 * `tileset.json`, `sub/*.json`, and `{z}/{x}/{y}.glb|.terrain` directly without a Service Worker.
 *
 * Returns an uninstall function.
 */
declare function installPMTilesResourceHook(cesiumResource: typeof cesium.Resource, registry: PMTilesRegistry): () => void;

/**
 * Pure decoder for Cesium `quantized-mesh-1.0` terrain tiles.
 *
 * Vertices are uint16 values in `[0, 32767]` with zig-zag delta encoding,
 * indices use the "highest code" run-length scheme, and edge indices are
 * stored in west/south/east/north order. This module only turns bytes into
 * typed arrays; fetching and Cesium `TerrainData` construction stay in
 * `terrain-provider.ts`.
 *
 * Extensions (IMPROVEMENTS 3.1) follow the `quantized-mesh-1.0`
 * specification (CesiumGS/quantized-mesh): every extension starts with a
 * 1-byte id + uint32-LE byte length, then its payload. All three known
 * extensions are parsed and validated (malformed lengths throw a
 * `RangeError` rather than silently producing plausible-looking garbage):
 *   - id 1, oct-encoded per-vertex normals (`vertexCount * 2` bytes);
 *   - id 2, water mask (1 byte all-land/all-water, or 256×256 bytes);
 *   - id 4, metadata (uint32-LE JSON byte length + UTF-8 JSON text).
 * Unknown extension ids are skipped (forward compatibility) but their raw
 * payloads stay available on the returned `extensions` map. Raw payloads
 * are views into the input buffer — copy them if the buffer is reused.
 * Duplicate extensions: the last occurrence wins, for both the typed
 * fields and the raw map.
 */
interface DecodedQuantizedMesh {
    center: [number, number, number];
    minimumHeight: number;
    maximumHeight: number;
    boundingSphereCenter: [number, number, number];
    boundingSphereRadius: number;
    horizonOcclusionPoint: [number, number, number];
    quantizedVertices: Uint16Array;
    indices: Uint16Array | Uint32Array;
    westIndices: Uint16Array | Uint32Array;
    southIndices: Uint16Array | Uint32Array;
    eastIndices: Uint16Array | Uint32Array;
    northIndices: Uint16Array | Uint32Array;
    /**
     * Raw oct-encoded per-vertex normals (extension 1): `vertexCount * 2`
     * bytes, x/y byte per vertex. This is the form Cesium's
     * `QuantizedMeshTerrainData` consumes; see {@link vertexNormals} for
     * the decoded float form. View into the input buffer.
     */
    encodedNormals?: Uint8Array;
    /**
     * Decoded per-vertex normals (extension 1 decoded): `vertexCount * 3`
     * unit vectors `[x, y, z]` per vertex in tile-local ENU space. Absent
     * when the tile carries no normals extension or the caller passed
     * `{ decodeVertexNormals: false }` to {@link decodeQuantizedMesh}.
     */
    vertexNormals?: Float32Array;
    /**
     * Water mask (extension 2): 1 byte for an all-land (`0`) / all-water
     * (`255`) tile, or a 256×256 byte grid (row-major, north-west first;
     * `0` = land, `255` = water, intermediates = anti-aliased coastline).
     * View into the input buffer.
     */
    waterMask?: Uint8Array;
    /**
     * Parsed JSON payload of the metadata extension (id 4), or `undefined`
     * when the tile carries no metadata extension. Any JSON value is
     * possible; tilesets in the wild use objects such as
     * `{ "landCover": "forest" }` or child-tile availability hints.
     */
    metadata?: unknown;
    /** Raw UTF-8 text of the metadata extension (id 4), before JSON.parse. */
    metadataText?: string;
    /**
     * Every extension payload present in the tile, keyed by extension id —
     * including unknown ids (skipped for the typed fields above) so callers
     * can forward/handle extensions this decoder does not know. Payloads
     * are views into the input buffer.
     */
    extensions?: ReadonlyMap<number, Uint8Array>;
}
/** Extension ids defined by the `quantized-mesh-1.0` specification. */
declare const QuantizedMeshExtensionId: {
    /** Oct-encoded per-vertex normals (`vertexCount * 2` bytes). */
    readonly OctEncodedVertexNormals: 1;
    /** Water mask (1 or 65536 bytes). */
    readonly WaterMask: 2;
    /** Per-tile metadata: uint32 JSON length + UTF-8 JSON text. */
    readonly Metadata: 4;
};
/** Byte length of a mixed-tile water mask: a 256×256 grid of bytes. */
declare const QUANTIZED_MESH_WATER_MASK_FULL_LENGTH: number;
/**
 * Decode oct-encoded unit vectors (extension 1 payload) into float unit
 * vectors. The oct encoding (Cigolle et al., "A Survey of Efficient
 * Representations of Independent Unit Vectors", 2014 — the same scheme
 * Cesium's shaders use) stores two components per vector as bytes in
 * `[0, 255]`; decoding maps them to `[-1, 1]`, reconstructs `z` as
 * `1 - |x| - |y|`, folds the negative-`z` hemisphere back, and
 * normalises.
 *
 * @param encodedNormals — `vertexCount * 2` bytes (x, y per vertex).
 * @param vertexCount — expected vertex count; when given, the byte
 *        length must equal `vertexCount * 2` exactly.
 * @returns `vertexCount * 3` floats: unit vectors `[x, y, z]`.
 * @throws RangeError when the payload length does not match.
 */
declare function decodeOctEncodedNormals(encodedNormals: Uint8Array, vertexCount?: number): Float32Array;
/** Which spec extensions to ask a quantized-mesh server for. */
interface QuantizedMeshExtensionRequest {
    /** Oct-encoded per-vertex normals (extension 1). */
    vertexNormals?: boolean;
    /** Water mask (extension 2). */
    waterMask?: boolean;
    /** Per-tile JSON metadata (extension 4). */
    metadata?: boolean;
}
/**
 * Build the `Accept` header value used to request quantized-mesh
 * extensions from an HTTP origin, per the spec:
 * `application/vnd.quantized-mesh;extensions=octvertexnormals-watermask-metadata`
 * (only the requested names, in that fixed order; the bare media type
 * when nothing is requested). Useful for consumers fetching `.terrain`
 * tiles over HTTP themselves; the PMTiles providers do not need it
 * (their payloads are pre-baked into the archive).
 *
 * @param request — which extensions to ask for (all default off).
 * @returns the header value.
 */
declare function quantizedMeshAcceptHeader(request?: QuantizedMeshExtensionRequest): string;
/** Options for {@link decodeQuantizedMesh}. */
interface DecodeQuantizedMeshOptions {
    /**
     * Also decode extension-1 normals into float unit vectors
     * (`DecodedQuantizedMesh.vertexNormals`). Default `true`; the raw
     * `encodedNormals` bytes are always returned regardless — set this
     * `false` to skip the float decode on tiles whose consumer only
     * forwards the encoded form (e.g. to Cesium's terrain data).
     */
    decodeVertexNormals?: boolean;
}
/**
 * Decode a Cesium `quantized-mesh-1.0` binary buffer (uncompressed),
 * including every spec extension (see the module header). Malformed
 * extension headers/payloads throw `RangeError` (or `SyntaxError` for
 * invalid metadata JSON) instead of being silently skipped.
 *
 * @param buffer — the complete tile bytes.
 * @param options — see {@link DecodeQuantizedMeshOptions}.
 */
declare function decodeQuantizedMesh(buffer: ArrayBuffer, options?: DecodeQuantizedMeshOptions): DecodedQuantizedMesh;

interface BuildingStyleShaderOptions {
    /** Cesium namespace/object providing `Cesium3DTileStyle`, `CustomShader`, `UniformType`, and `Color`. */
    cesium: typeof cesium;
    /** Property name containing building height in meters (default: `"height"`). */
    heightProperty?: string;
    /** Property name containing number of above-ground levels (default: `"levels"`). */
    levelsProperty?: string;
    /** Property name containing usage/category (default: `"usage"`). */
    usageProperty?: string;
    /** Property name containing wall material (default: `"wall_material"`). */
    wallMaterialProperty?: string;
    /** Property name containing roof material (default: `"roof_material"`). */
    roofMaterialProperty?: string;
    /** Maximum height in meters used to normalize the gradient (default: `60` meters). */
    maxHeightMeters?: number;
    /** Initial drape alpha in range [0, 1] (default: `1`). */
    drapeAlpha?: number;
    /** Whether runtime ortho draping is enabled. When false, drape alpha starts at 0 so no
     *  imagery textures are bound for the 3D tiles (useful on large 3D tiles / low texture-unit GPUs).
     *  Default: `true`. */
    enableDraping?: boolean;
    /** Highlight color used by `applyHoverHighlight` (default: `#ffc740`). */
    highlightColor?: Color;
    /** Optional Cesium3DTileStyle `show` expression (e.g. `'${height} >= 10'`) for metadata filtering. */
    showExpression?: string;
}
/**
 * Saved hover-highlight state: the picked feature and its original Cesium
 * `Color`, so `clearHoverHighlight` can restore it exactly.
 */
interface BuildingHoverState {
    /** The currently highlighted feature. */
    feature: Cesium3DTileFeature;
    /** Original feature color to restore on clear. */
    color: Color;
}
/**
 * Result of `createBuildingStyleShader`: the Cesium style/shader pair plus
 * runtime helpers to control draping alpha and hover highlighting.
 */
interface BuildingStyleShaderResult {
    /** Cesium3DTileStyle applying a height-based gradient (and COLOR_0 when present). */
    style: Cesium3DTileStyle;
    /** Cesium CustomShader that blends runtime-draped imagery over `COLOR_0` when present. */
    customShader: CustomShader;
    /** Sets the custom shader drape alpha uniform, clamped to [0, 1]. */
    setDrapeAlpha: (alpha: number) => void;
    /** Enables/disables runtime ortho draping at the shader level (alpha 0 = no texture binding). */
    setDrapingEnabled: (enabled: boolean) => void;
    /** Applies hover highlight to a picked feature and returns the new hover state. */
    applyHoverHighlight: (feature: Cesium3DTileFeature, previous?: BuildingHoverState | null) => BuildingHoverState | null;
    /** Restores a previously highlighted feature color and returns null. */
    clearHoverHighlight: (state: BuildingHoverState | null) => null;
    /** Property names used by the style metadata mapping. */
    properties: {
        heightProperty: string;
        levelsProperty: string;
        usageProperty: string;
        wallMaterialProperty: string;
        roofMaterialProperty: string;
    };
}
/**
 * Build a Cesium3DTileStyle + CustomShader pair for 3D building tiles.
 *
 * The style computes a normalized height factor from `height` (meters). When
 * `height` is missing/invalid it falls back to `levels * 3` meters, then to 0.
 * It exposes metadata (`height`, `levels`, `usage`, `wall_material`,
 * `roof_material`, and `_FEATURE_ID_0`) through `style.meta` for picking/UI.
 */
declare function createBuildingStyleShader(options: BuildingStyleShaderOptions): BuildingStyleShaderResult;

export { PMTilesImageryProvider as P, QUANTIZED_MESH_WATER_MASK_FULL_LENGTH as Q, PMTilesTerrainProvider as g, PMTilesVectorImageryProvider as i, QuantizedMeshExtensionId as k, createBuildingStyleShader as m, decodeOctEncodedNormals as n, decodeQuantizedMesh as o, fetchPMTilesResourceBytes as p, installPMTilesResourceHook as q, quantizedMeshAcceptHeader as r };
export type { BuildingHoverState as B, DecodeQuantizedMeshOptions as D, MvtLayerStyle as M, VectorCanvasLike as V, BuildingStyleShaderOptions as a, BuildingStyleShaderResult as b, DecodedQuantizedMesh as c, PMTilesImageryProviderOptions as d, PMTilesRegistry as e, PMTilesRegistryEntry as f, PMTilesTerrainProviderOptions as h, PMTilesVectorImageryProviderOptions as j, QuantizedMeshExtensionRequest as l };
