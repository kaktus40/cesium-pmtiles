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
export interface DecodedQuantizedMesh {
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
export const QuantizedMeshExtensionId = {
  /** Oct-encoded per-vertex normals (`vertexCount * 2` bytes). */
  OctEncodedVertexNormals: 1,
  /** Water mask (1 or 65536 bytes). */
  WaterMask: 2,
  /** Per-tile metadata: uint32 JSON length + UTF-8 JSON text. */
  Metadata: 4,
} as const;

/** Byte length of a mixed-tile water mask: a 256×256 grid of bytes. */
export const QUANTIZED_MESH_WATER_MASK_FULL_LENGTH = 256 * 256;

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
export function decodeOctEncodedNormals(
  encodedNormals: Uint8Array,
  vertexCount?: number,
): Float32Array {
  const expected = vertexCount === undefined ? undefined : vertexCount * 2;
  if (expected !== undefined && encodedNormals.length !== expected) {
    throw new RangeError(
      `Oct-encoded normals need ${expected} bytes for ${vertexCount} vertices, got ${encodedNormals.length}`,
    );
  }
  if (encodedNormals.length % 2 !== 0) {
    throw new RangeError(
      `Oct-encoded normals need an even byte length (x,y pairs), got ${encodedNormals.length}`,
    );
  }
  const count = encodedNormals.length / 2;
  const out = new Float32Array(count * 3);
  const signNotZero = (v: number): number => (v < 0 ? -1 : 1);
  for (let i = 0; i < count; i++) {
    // Byte [0,255] -> [-1,1], as in Cesium's decodeOct shader chunk.
    let x = (encodedNormals[2 * i]! / 255) * 2 - 1;
    let y = (encodedNormals[2 * i + 1]! / 255) * 2 - 1;
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
      // Fold the negative-z hemisphere back onto the octahedron.
      const fx = x;
      const fy = y;
      x = (1 - Math.abs(fy)) * signNotZero(fx);
      y = (1 - Math.abs(fx)) * signNotZero(fy);
    }
    const len = Math.hypot(x, y, z);
    if (len === 0) {
      out[3 * i] = 0;
      out[3 * i + 1] = 0;
      out[3 * i + 2] = 1;
    } else {
      out[3 * i] = x / len;
      out[3 * i + 1] = y / len;
      out[3 * i + 2] = z / len;
    }
  }
  return out;
}

/** Which spec extensions to ask a quantized-mesh server for. */
export interface QuantizedMeshExtensionRequest {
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
export function quantizedMeshAcceptHeader(
  request: QuantizedMeshExtensionRequest = {},
): string {
  const names: string[] = [];
  if (request.vertexNormals) names.push('octvertexnormals');
  if (request.waterMask) names.push('watermask');
  if (request.metadata) names.push('metadata');
  return names.length === 0
    ? 'application/vnd.quantized-mesh'
    : `application/vnd.quantized-mesh;extensions=${names.join('-')}`;
}

function zigZagDecode(value: number): number {
  return (value >> 1) ^ -(value & 1);
}

function decodeIndices(
  view: DataView,
  offset: number,
  count: number,
  use32Bit: boolean,
): { indices: Uint16Array | Uint32Array; nextOffset: number } {
  const out = use32Bit ? new Uint32Array(count) : new Uint16Array(count);
  let highest = 0;
  let cursor = offset;

  for (let i = 0; i < count; i++) {
    const code = use32Bit ? view.getUint32(cursor, true) : view.getUint16(cursor, true);
    cursor += use32Bit ? 4 : 2;
    out[i] = highest - code;
    if (code === 0) {
      highest++;
    }
  }

  return { indices: out, nextOffset: cursor };
}

function readEdgeIndices(
  view: DataView,
  offset: number,
  use32Bit: boolean,
): { edge: Uint16Array | Uint32Array; nextOffset: number } {
  const count = view.getUint32(offset, true);
  let cursor = offset + 4;
  const edge = use32Bit ? new Uint32Array(count) : new Uint16Array(count);

  for (let i = 0; i < count; i++) {
    edge[i] = use32Bit ? view.getUint32(cursor, true) : view.getUint16(cursor, true);
    cursor += use32Bit ? 4 : 2;
  }

  return { edge, nextOffset: cursor };
}

/** Options for {@link decodeQuantizedMesh}. */
export interface DecodeQuantizedMeshOptions {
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
export function decodeQuantizedMesh(
  buffer: ArrayBuffer,
  options: DecodeQuantizedMeshOptions = {},
): DecodedQuantizedMesh {
  if (buffer.byteLength < 92) {
    throw new RangeError(`QuantizedMesh buffer too short: ${buffer.byteLength} bytes`);
  }

  const view = new DataView(buffer);
  const center: [number, number, number] = [
    view.getFloat64(0, true),
    view.getFloat64(8, true),
    view.getFloat64(16, true),
  ];
  const minimumHeight = view.getFloat32(24, true);
  const maximumHeight = view.getFloat32(28, true);
  const boundingSphereCenter: [number, number, number] = [
    view.getFloat64(32, true),
    view.getFloat64(40, true),
    view.getFloat64(48, true),
  ];
  const boundingSphereRadius = view.getFloat64(56, true);
  const horizonOcclusionPoint: [number, number, number] = [
    view.getFloat64(64, true),
    view.getFloat64(72, true),
    view.getFloat64(80, true),
  ];

  const vertexCount = view.getUint32(88, true);
  let cursor = 92;

  const quantizedVertices = new Uint16Array(vertexCount * 3);
  let u = 0;
  let v = 0;
  let h = 0;

  for (let i = 0; i < vertexCount; i++) {
    u += zigZagDecode(view.getUint16(cursor, true));
    cursor += 2;
    quantizedVertices[i] = u;
  }
  for (let i = 0; i < vertexCount; i++) {
    v += zigZagDecode(view.getUint16(cursor, true));
    cursor += 2;
    quantizedVertices[vertexCount + i] = v;
  }
  for (let i = 0; i < vertexCount; i++) {
    h += zigZagDecode(view.getUint16(cursor, true));
    cursor += 2;
    quantizedVertices[vertexCount * 2 + i] = h;
  }

  const use32Bit = vertexCount > 65536;
  const alignment = use32Bit ? 4 : 2;
  if (cursor % alignment !== 0) {
    cursor += alignment - (cursor % alignment);
  }

  const triangleCount = view.getUint32(cursor, true);
  cursor += 4;
  const indexCount = triangleCount * 3;
  const idxRes = decodeIndices(view, cursor, indexCount, use32Bit);
  cursor = idxRes.nextOffset;

  const westRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = westRes.nextOffset;
  const southRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = southRes.nextOffset;
  const eastRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = eastRes.nextOffset;
  const northRes = readEdgeIndices(view, cursor, use32Bit);
  cursor = northRes.nextOffset;

  // Extensions: [uint8 id][uint32-LE payload length][payload] repeated
  // until the buffer ends. Known ids are validated against the spec
  // lengths; unknown ids are recorded raw and skipped.
  let encodedNormals: Uint8Array | undefined;
  let vertexNormals: Float32Array | undefined;
  let waterMask: Uint8Array | undefined;
  let metadata: unknown;
  let metadataText: string | undefined;
  const extensions = new Map<number, Uint8Array>();

  while (cursor < buffer.byteLength) {
    if (buffer.byteLength - cursor < 5) {
      throw new RangeError(
        `Quantized-mesh extension header truncated at byte ${cursor}: ` +
          `${buffer.byteLength - cursor} trailing byte(s), need 5`,
      );
    }
    const extensionId = view.getUint8(cursor);
    const extensionLength = view.getUint32(cursor + 1, true);
    const payloadStart = cursor + 5;
    if (payloadStart + extensionLength > buffer.byteLength) {
      throw new RangeError(
        `Quantized-mesh extension ${extensionId} at byte ${cursor} declares ` +
          `${extensionLength} payload bytes but only ` +
          `${buffer.byteLength - payloadStart} remain`,
      );
    }
    const payload = new Uint8Array(buffer, payloadStart, extensionLength);
    extensions.set(extensionId, payload);

    if (extensionId === QuantizedMeshExtensionId.OctEncodedVertexNormals) {
      if (extensionLength !== vertexCount * 2) {
        throw new RangeError(
          `Oct-encoded vertex normals extension must be vertexCount * 2 = ` +
            `${vertexCount * 2} bytes, got ${extensionLength}`,
        );
      }
      encodedNormals = payload;
      vertexNormals =
        options.decodeVertexNormals === false
          ? undefined
          : decodeOctEncodedNormals(payload, vertexCount);
    } else if (extensionId === QuantizedMeshExtensionId.WaterMask) {
      if (
        extensionLength !== 1 &&
        extensionLength !== QUANTIZED_MESH_WATER_MASK_FULL_LENGTH
      ) {
        throw new RangeError(
          `Water mask extension must be 1 or ${QUANTIZED_MESH_WATER_MASK_FULL_LENGTH} ` +
            `bytes, got ${extensionLength}`,
        );
      }
      waterMask = payload;
    } else if (extensionId === QuantizedMeshExtensionId.Metadata) {
      if (extensionLength < 4) {
        throw new RangeError(
          `Metadata extension must start with a uint32 JSON length, got ${extensionLength} byte(s)`,
        );
      }
      const jsonLength = view.getUint32(payloadStart, true);
      if (jsonLength > extensionLength - 4) {
        throw new RangeError(
          `Metadata extension declares ${jsonLength} JSON bytes but only ` +
            `${extensionLength - 4} payload bytes remain`,
        );
      }
      metadataText = new TextDecoder('utf-8').decode(
        new Uint8Array(buffer, payloadStart + 4, jsonLength),
      );
      try {
        metadata = JSON.parse(metadataText);
      } catch (err) {
        throw new SyntaxError(
          `Invalid JSON in quantized-mesh metadata extension: ` +
            `${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }
    // Unknown ids: payload already recorded in `extensions` above.
    cursor = payloadStart + extensionLength;
  }

  return {
    center,
    minimumHeight,
    maximumHeight,
    boundingSphereCenter,
    boundingSphereRadius,
    horizonOcclusionPoint,
    quantizedVertices,
    indices: idxRes.indices,
    westIndices: westRes.edge,
    southIndices: southRes.edge,
    eastIndices: eastRes.edge,
    northIndices: northRes.edge,
    encodedNormals,
    vertexNormals,
    waterMask,
    metadata,
    metadataText,
    extensions,
  };
}
