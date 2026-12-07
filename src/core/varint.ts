/**
 * Cursor-based unsigned LEB128 varint decoder supporting full 64-bit values via BigInt.
 */
export class VarintReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  get offset(): number {
    return this.pos;
  }

  get remaining(): number {
    return this.buf.byteLength - this.pos;
  }

  /**
   * Read an unsigned LEB128 varint as `bigint`.
   */
  readBigInt(): bigint {
    let result = 0n;
    let shift = 0n;

    while (this.pos < this.buf.byteLength) {
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 63n) {
        throw new RangeError('LEB128 varint exceeds 64-bit range');
      }
    }

    throw new RangeError('Unexpected end of buffer while reading varint');
  }

  /**
   * Read an unsigned LEB128 varint as a safe JS `number` (up to 53 bits).
   */
  readNumber(): number {
    const val = this.readBigInt();
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`Varint ${val.toString()} exceeds MAX_SAFE_INTEGER`);
    }
    return Number(val);
  }
}
