/**
 * Runtime capability probe tests (`src/core/runtime-support.ts`):
 * `isZstdSupported` must faithfully reflect whether the scope's
 * `DecompressionStream` accepts the `'zstd'` format, and
 * `detectRuntimeCapabilities` must grade each capability independently —
 * including scopes where constructors throw or are absent entirely.
 */
import { describe, expect, it } from 'vitest';
import {
  detectRuntimeCapabilities,
  isZstdSupported,
} from '../src/core/runtime-support';
import type { RuntimeCapabilitiesScope } from '../src/core/runtime-support';

/** Fake DecompressionStream accepting only the given formats. */
function fakeStreamScope(accepted: string[]): RuntimeCapabilitiesScope {
  return {
    DecompressionStream: class {
      constructor(format: string) {
        if (!accepted.includes(format)) {
          throw new TypeError(`unsupported format ${format}`);
        }
      }
    },
  };
}

describe('isZstdSupported', () => {
  it('returns false when DecompressionStream is absent', () => {
    expect(isZstdSupported({})).toBe(false);
  });

  it('returns true when the constructor accepts zstd', () => {
    expect(isZstdSupported(fakeStreamScope(['gzip', 'deflate', 'zstd']))).toBe(true);
  });

  it('returns false when the constructor rejects zstd but accepts gzip/deflate', () => {
    expect(isZstdSupported(fakeStreamScope(['gzip', 'deflate']))).toBe(false);
  });

  it('never throws, even for a hostile scope', () => {
    const hostile: RuntimeCapabilitiesScope = {
      get DecompressionStream(): RuntimeCapabilitiesScope['DecompressionStream'] {
        throw new Error('nope');
      },
    };
    expect(() => isZstdSupported(hostile)).not.toThrow();
    expect(isZstdSupported(hostile)).toBe(false);
  });
});

describe('detectRuntimeCapabilities', () => {
  it('reports all-false for an empty scope', () => {
    expect(detectRuntimeCapabilities({})).toEqual({
      decompressionStream: false,
      gzip: false,
      deflate: false,
      zstd: false,
      createImageBitmap: false,
      offscreenCanvas: false,
      indexedDb: false,
      serviceWorker: false,
      webWorker: false,
      crossOriginIsolated: false,
    });
  });

  it('grades each capability independently', () => {
    const caps = detectRuntimeCapabilities({
      ...fakeStreamScope(['gzip']),
      createImageBitmap: () => undefined,
      indexedDB: {},
      navigator: { serviceWorker: {} },
      Worker: class {},
      crossOriginIsolated: true,
    });
    expect(caps).toEqual({
      decompressionStream: true,
      gzip: true,
      deflate: false,
      zstd: false,
      createImageBitmap: true,
      offscreenCanvas: false,
      indexedDb: true,
      serviceWorker: true,
      webWorker: true,
      crossOriginIsolated: true,
    });
  });

  it('defaults to the real global scope and never throws', () => {
    expect(() => detectRuntimeCapabilities()).not.toThrow();
    const caps = detectRuntimeCapabilities();
    expect(typeof caps.zstd).toBe('boolean');
    expect(caps.zstd).toBe(isZstdSupported());
  });
});
