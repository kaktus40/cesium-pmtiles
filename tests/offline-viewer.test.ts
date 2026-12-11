/**
 * `createOfflineViewer` tests (coverage gate item 5): a fake Cesium
 * namespace records the `Viewer` construction, so the offline defaults
 * (ion token cleared, no base layer, widget flags off, render-on-demand)
 * and the option overrides can be asserted in Node without WebGL.
 */
import { describe, expect, it } from 'vitest';
import { createOfflineViewer } from '../src/cesium/offline-viewer';
import type {
  OfflineImageryProviderLike,
  OfflineTerrainProviderLike,
} from '../src/cesium/offline-viewer';

/** Fake Cesium subset recording Viewer options and layer construction. */
function makeFakeCesium(
  opts: { ion?: { defaultAccessToken?: string }; withImageryLayer?: boolean } = {},
) {
  const viewerCalls: Array<{ container: string | Element; options: Record<string, unknown> }> = [];
  const layerProviders: unknown[] = [];
  class FakeViewer {
    creditDisplay = { container: { style: {} as Record<string, string> } };
    constructor(container: string | Element, options: Record<string, unknown>) {
      viewerCalls.push({ container, options });
    }
  }
  class FakeEllipsoidTerrainProvider {}
  const cesiumRecord: Record<string, unknown> = {
    Viewer: FakeViewer,
    EllipsoidTerrainProvider: FakeEllipsoidTerrainProvider,
    Ion: opts.ion === undefined ? { defaultAccessToken: 'secret-token' } : opts.ion,
  };
  if (opts.withImageryLayer !== false) {
    cesiumRecord.ImageryLayer = class FakeImageryLayer {
      constructor(provider: unknown) {
        layerProviders.push(provider);
      }
    };
  }
  return {
    cesium: cesiumRecord as unknown as typeof import('cesium'),
    viewerCalls,
    layerProviders,
    FakeEllipsoidTerrainProvider,
  };
}

describe('createOfflineViewer', () => {
  it('applies air-gapped defaults and clears the ion token', () => {
    const fake = makeFakeCesium();
    const viewer = createOfflineViewer({ cesium: fake.cesium, container: 'app' });

    expect(fake.cesium.Ion.defaultAccessToken).toBe('');
    expect(fake.viewerCalls).toHaveLength(1);
    expect(fake.viewerCalls[0]!.container).toBe('app');
    const options = fake.viewerCalls[0]!.options;
    expect(options).toMatchObject({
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
      baseLayer: false,
      requestRenderMode: true,
      maximumRenderTimeChange: Infinity,
    });
    expect(options.terrainProvider).toBeInstanceOf(fake.FakeEllipsoidTerrainProvider);
    // Credit display untouched by default.
    expect(viewer.creditDisplay.container.style.display).toBeUndefined();
  });

  it('wraps a given imagery provider in an ImageryLayer and honours overrides', () => {
    const fake = makeFakeCesium();
    const imagery = { kind: 'imagery-provider' };
    const terrain = { kind: 'terrain-provider' };
    createOfflineViewer({
      cesium: fake.cesium,
      container: 'app',
      imageryProvider: imagery as unknown as OfflineImageryProviderLike,
      terrainProvider: terrain as unknown as OfflineTerrainProviderLike,
      viewerOptions: { animation: true, shouldAnimate: true },
    });
    expect(fake.layerProviders).toEqual([imagery]);
    const options = fake.viewerCalls[0]!.options;
    expect(options.terrainProvider).toBe(terrain);
    // viewerOptions spread last: caller wins over the offline defaults.
    expect(options.animation).toBe(true);
    expect(options.shouldAnimate).toBe(true);
    expect(options.timeline).toBe(false);
  });

  it('falls back to the raw provider when ImageryLayer is unavailable', () => {
    const fake = makeFakeCesium({ withImageryLayer: false });
    const imagery = { kind: 'raw' };
    createOfflineViewer({ cesium: fake.cesium, container: 'app', imageryProvider: imagery as unknown as OfflineImageryProviderLike });
    expect(fake.viewerCalls[0]!.options.baseLayer).toBe(imagery);
    expect(fake.layerProviders).toEqual([]);
  });

  it('hides the credit display only when showCreditDisplay is false', () => {
    const fake = makeFakeCesium();
    const hidden = createOfflineViewer({
      cesium: fake.cesium,
      container: 'app',
      showCreditDisplay: false,
    });
    expect(hidden.creditDisplay.container.style.display).toBe('none');

    const shown = createOfflineViewer({
      cesium: fake.cesium,
      container: 'app',
      showCreditDisplay: true,
    });
    expect(shown.creditDisplay.container.style.display).toBeUndefined();
  });

  it('tolerates a missing Ion namespace or token property', () => {
    const noIon = makeFakeCesium({ ion: undefined });
    expect(() => createOfflineViewer({ cesium: noIon.cesium, container: 'app' })).not.toThrow();

    const ionNoToken = makeFakeCesium({ ion: {} });
    expect(() => createOfflineViewer({ cesium: ionNoToken.cesium, container: 'app' })).not.toThrow();
    expect('defaultAccessToken' in ionNoToken.cesium.Ion).toBe(false);
  });

  it('throws without a Cesium namespace', () => {
    expect(() => createOfflineViewer({ cesium: undefined as unknown as typeof import('cesium'), container: 'app' })).toThrow(/options\.cesium/);
  });
});
