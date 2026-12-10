/**
 * Pure decoder for Cesium `quantized-mesh-1.0` terrain tiles.
 *
 * Vertices are uint16 values in `[0, 32767]` with zig-zag delta encoding,
 * indices use the "highest code" run-length scheme, and edge indices are
 * stored in west/south/east/north order. This module only turns bytes into
 * typed arrays; fetching and Cesium `TerrainData` construction stay in
 * `terrain-provider.ts`.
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
  encodedNormals?: Uint8Array;
  waterMask?: Uint8Array;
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

/**
 * Decode a Cesium `quantized-mesh-1.0` binary buffer (uncompressed).
 */
export function decodeQuantizedMesh(buffer: ArrayBuffer): DecodedQuantizedMesh {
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

  let encodedNormals: Uint8Array | undefined;
  let waterMask: Uint8Array | undefined;

  while (cursor + 5 <= buffer.byteLength) {
    const extensionId = view.getUint8(cursor);
    const extensionLength = view.getUint32(cursor + 1, true);
    cursor += 5;
    if (cursor + extensionLength > buffer.byteLength) break;

    if (extensionId === 1) {
      encodedNormals = new Uint8Array(buffer, cursor, extensionLength);
    } else if (extensionId === 2) {
      waterMask = new Uint8Array(buffer, cursor, extensionLength);
    }
    cursor += extensionLength;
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
    waterMask,
  };
}
