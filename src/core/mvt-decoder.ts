/**
 * Zero-dependency Mapbox Vector Tile (MVT v2) Protobuf decoder.
 *
 * Role in the data flow: parses raw (uncompressed) `.mvt`/`.pbf` payloads from
 * `PMTilesArchive` into typed layers, features, properties, and ring/line/point
 * coordinates in tile-local `[0, extent]` space for `PMTilesVectorImageryProvider`.
 *
 * Design invariants:
 * - Implements the Protobuf wire format (`varint`, `64-bit`, `length-delimited`,
 *   `32-bit`) and MVT v2 command-integer geometry encoding (`MoveTo = 1`,
 *   `LineTo = 2`, `ClosePath = 7`, zigzag-encoded `dx`/`dy` deltas) without any
 *   external runtime dependency.
 * - Unknown Protobuf fields are skipped cleanly for forward compatibility.
 */

/** Geometry kind of a decoded MVT feature. */
export type MvtGeometryType = 'Unknown' | 'Point' | 'LineString' | 'Polygon';

/** 2D coordinate in tile-local `[0, extent]` space. */
export interface MvtPoint {
  x: number;
  y: number;
}

/** A single decoded vector feature inside an {@link MvtLayer}. */
export interface MvtFeature {
  id?: number;
  type: MvtGeometryType;
  properties: Record<string, string | number | boolean>;
  geometry: MvtPoint[][];
}

/** A decoded Mapbox Vector Tile layer. */
export interface MvtLayer {
  name: string;
  version: number;
  extent: number;
  features: MvtFeature[];
}

type MvtPropertyValue = string | number | boolean;

class PbfReader {
  private pos = 0;
  private readonly view: DataView;

  constructor(
    private readonly buf: Uint8Array,
    private readonly end: number = buf.byteLength,
  ) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  hasMore(): boolean {
    return this.pos < this.end;
  }

  readVarint(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.end) {
      const byte = this.buf[this.pos++]!;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    return result;
  }

  readSVarint(): number {
    const n = this.readVarint();
    // Standard Protobuf zigzag decode for 32-bit signed integers.
    return (n >>> 1) ^ -(n & 1);
  }

  readBytes(): Uint8Array {
    const len = this.readVarint();
    const start = this.pos;
    const stop = Math.min(start + len, this.end);
    this.pos = stop;
    return this.buf.subarray(start, stop);
  }

  readString(): string {
    const bytes = this.readBytes();
    return new TextDecoder().decode(bytes);
  }

  readFloat(): number {
    const val = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readDouble(): number {
    const val = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return val;
  }

  readPackedVarints(): number[] {
    const len = this.readVarint();
    const stop = Math.min(this.pos + len, this.end);
    const out: number[] = [];
    while (this.pos < stop) {
      out.push(this.readVarint());
    }
    return out;
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0: // varint
        this.readVarint();
        break;
      case 1: // 64-bit
        this.pos += 8;
        break;
      case 2: // length-delimited
        this.pos += this.readVarint();
        break;
      case 5: // 32-bit
        this.pos += 4;
        break;
      default:
        this.pos = this.end;
        break;
    }
  }
}

function decodeGeometry(commands: number[], geomType: MvtGeometryType): MvtPoint[][] {
  const rings: MvtPoint[][] = [];
  let current: MvtPoint[] = [];
  let x = 0;
  let y = 0;
  let i = 0;

  while (i < commands.length) {
    const cmdInt = commands[i++]!;
    const cmd = cmdInt & 0x7;
    const count = cmdInt >>> 3;

    if (cmd === 1 || cmd === 2) {
      for (let k = 0; k < count && i + 1 < commands.length; k++) {
        const dx = commands[i++]!;
        const dy = commands[i++]!;
        x += (dx >>> 1) ^ -(dx & 1);
        y += (dy >>> 1) ^ -(dy & 1);

        if (cmd === 1) {
          if (current.length > 0 && geomType !== 'Point') {
            rings.push(current);
            current = [];
          }
          current.push({ x, y });
        } else {
          current.push({ x, y });
        }
      }
    } else if (cmd === 7) {
      // ClosePath: close current ring if it has vertices.
      if (current.length > 0) {
        current.push({ x: current[0]!.x, y: current[0]!.y });
        rings.push(current);
        current = [];
      }
    }
  }

  if (current.length > 0) {
    rings.push(current);
  }
  return rings;
}

function decodeValue(bytes: Uint8Array): MvtPropertyValue | undefined {
  const reader = new PbfReader(bytes);
  while (reader.hasMore()) {
    const tag = reader.readVarint();
    const field = tag >>> 3;
    const wire = tag & 0x7;
    switch (field) {
      case 1:
        return reader.readString();
      case 2:
        return reader.readFloat();
      case 3:
        return reader.readDouble();
      case 4:
      case 5:
        return reader.readVarint();
      case 6:
        return reader.readSVarint();
      case 7:
        return reader.readVarint() !== 0;
      default:
        reader.skip(wire);
    }
  }
  return undefined;
}

function geomTypeFromCode(code: number): MvtGeometryType {
  switch (code) {
    case 1:
      return 'Point';
    case 2:
      return 'LineString';
    case 3:
      return 'Polygon';
    default:
      return 'Unknown';
  }
}

interface RawFeature {
  id?: number;
  tags: number[];
  type: MvtGeometryType;
  geomCommands: number[];
}

function decodeFeature(bytes: Uint8Array): RawFeature {
  const reader = new PbfReader(bytes);
  let id: number | undefined;
  let tags: number[] = [];
  let type: MvtGeometryType = 'Unknown';
  let geomCommands: number[] = [];

  while (reader.hasMore()) {
    const tag = reader.readVarint();
    const field = tag >>> 3;
    const wire = tag & 0x7;

    if (field === 1 && wire === 0) {
      id = reader.readVarint();
    } else if (field === 2) {
      if (wire === 2) tags = reader.readPackedVarints();
      else tags.push(reader.readVarint());
    } else if (field === 3 && wire === 0) {
      type = geomTypeFromCode(reader.readVarint());
    } else if (field === 4) {
      if (wire === 2) geomCommands = reader.readPackedVarints();
      else geomCommands.push(reader.readVarint());
    } else {
      reader.skip(wire);
    }
  }

  return { id, tags, type, geomCommands };
}

function decodeLayer(bytes: Uint8Array): MvtLayer {
  const reader = new PbfReader(bytes);
  let name = '';
  let version = 1;
  let extent = 4096;
  const rawFeatures: RawFeature[] = [];
  const keys: string[] = [];
  const values: Array<MvtPropertyValue | undefined> = [];

  while (reader.hasMore()) {
    const tag = reader.readVarint();
    const field = tag >>> 3;
    const wire = tag & 0x7;

    if (field === 1 && wire === 2) {
      name = reader.readString();
    } else if (field === 2 && wire === 2) {
      rawFeatures.push(decodeFeature(reader.readBytes()));
    } else if (field === 3 && wire === 2) {
      keys.push(reader.readString());
    } else if (field === 4 && wire === 2) {
      values.push(decodeValue(reader.readBytes()));
    } else if (field === 5 && wire === 0) {
      extent = reader.readVarint();
    } else if (field === 15 && wire === 0) {
      version = reader.readVarint();
    } else {
      reader.skip(wire);
    }
  }

  const features: MvtFeature[] = rawFeatures.map((rf) => {
    const properties: Record<string, MvtPropertyValue> = {};
    for (let i = 0; i + 1 < rf.tags.length; i += 2) {
      const k = keys[rf.tags[i]!];
      const v = values[rf.tags[i + 1]!];
      if (k !== undefined && v !== undefined) {
        properties[k] = v;
      }
    }
    return {
      ...(rf.id !== undefined ? { id: rf.id } : {}),
      type: rf.type,
      properties,
      geometry: decodeGeometry(rf.geomCommands, rf.type),
    };
  });

  return { name, version, extent, features };
}

/**
 * Decode an uncompressed Mapbox Vector Tile (MVT v2) PBF payload into
 * structured {@link MvtLayer} objects.
 */
export function decodeMvtTile(bytes: Uint8Array): MvtLayer[] {
  const reader = new PbfReader(bytes);
  const layers: MvtLayer[] = [];

  while (reader.hasMore()) {
    const tag = reader.readVarint();
    const field = tag >>> 3;
    const wire = tag & 0x7;

    if (field === 3 && wire === 2) {
      layers.push(decodeLayer(reader.readBytes()));
    } else {
      reader.skip(wire);
    }
  }

  return layers;
}
