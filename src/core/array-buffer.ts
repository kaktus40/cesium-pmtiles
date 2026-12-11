/**
 * @module core/array-buffer
 *
 * Purpose:
 *   One shared "standalone buffer" helper for decoded byte payloads.
 *   Decoders (gzip, COG tiles, quantized-mesh) and worker results usually
 *   allocate a fresh buffer that the returned view spans entirely; in
 *   that common case the buffer can be handed on zero-copy (to Cesium,
 *   to a `Response`, or across a worker boundary via transfer).
 *   Partial views (non-zero offset or trailing bytes) are copied into
 *   an exact-size `ArrayBuffer`.
 */

/**
 * Return `view`'s bytes as a standalone `ArrayBuffer`, copying only
 * when the view does not already span its whole (non-shared) buffer.
 *
 * @param view — any typed-array/DataView view over the bytes.
 * @returns an `ArrayBuffer` holding exactly the view's bytes. When the
 *          view spans its buffer, that buffer itself is returned
 *          (zero copy) — callers must treat it as transferable/shared
 *          accordingly and never mutate it if it is cached shared.
 */
export function toStandaloneArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  if (
    view.byteOffset === 0 &&
    view.buffer.byteLength === view.byteLength &&
    view.buffer instanceof ArrayBuffer
  ) {
    return view.buffer;
  }
  return view.buffer.slice(
    view.byteOffset,
    view.byteOffset + view.byteLength,
  ) as ArrayBuffer;
}
