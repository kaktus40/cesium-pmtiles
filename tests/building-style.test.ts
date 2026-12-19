/**
 * `createBuildingStyleShader` tests (coverage gate item 5): the Cesium
 * style/shader pair is built against a fake Cesium namespace recording
 * constructor options and uniform writes, so the testable logic —
 * property mapping, drape-alpha clamping/initialisation, and the
 * hover-highlight save/restore lifecycle (including stale handles) —
 * runs in Node without a WebGL context.
 */
import { describe, expect, it } from 'vitest';
import type { Cesium3DTileFeature, Color } from 'cesium';
import { createBuildingStyleShader } from '../src/cesium/building-style';

interface FakeColor {
  r: number;
  g: number;
  b: number;
  a: number;
  css?: string;
}

/** Options recorded from the fake Cesium3DTileStyle constructor. */
interface FakeStyleOptions {
  color?: string;
  meta?: Record<string, string>;
  [key: string]: unknown;
}

/** Options recorded from the fake CustomShader constructor. */
interface FakeShaderOptions {
  uniforms?: Record<string, { type: unknown; value: unknown }>;
  fragmentShaderText?: string;
  [key: string]: unknown;
}

/** Minimal picked-feature fake (live tileset/content handles optional). */
interface FakeFeature {
  color: FakeColor;
  tileset?: { isDestroyed: () => boolean };
  content?: { isDestroyed: () => boolean };
}

/** Fake Cesium subset recording style/shader construction + uniforms. */
function makeFakeCesium(opts: { cloneThrowsOn?: 'source' | 'target' } = {}) {
  const styleOptions: FakeStyleOptions[] = [];
  const shaderOptions: FakeShaderOptions[] = [];
  const uniformWrites: Array<[string, unknown]> = [];
  class FakeCesium3DTileStyle {
    constructor(options: FakeStyleOptions) {
      styleOptions.push(options);
    }
  }
  class FakeCustomShader {
    constructor(options: FakeShaderOptions) {
      shaderOptions.push(options);
    }
    setUniform(name: string, value: unknown): void {
      uniformWrites.push([name, value]);
    }
  }
  const Color = {
    fromCssColorString(css: string): FakeColor {
      return { r: 1, g: 0.78, b: 0.25, a: 1, css };
    },
    clone(color: FakeColor, target?: FakeColor): FakeColor {
      if (opts.cloneThrowsOn === 'source' && target === undefined) throw new Error('clone(source) failed');
      if (opts.cloneThrowsOn === 'target' && target !== undefined) throw new Error('clone(target) failed');
      const copy: FakeColor = { r: color.r, g: color.g, b: color.b, a: color.a, css: color.css };
      if (target) Object.assign(target, copy);
      return target ?? copy;
    },
  };
  return {
    cesium: {
      Cesium3DTileStyle: FakeCesium3DTileStyle,
      CustomShader: FakeCustomShader,
      UniformType: { FLOAT: 'float' },
      Color,
    } as unknown as typeof import('cesium'),
    styleOptions,
    shaderOptions,
    uniformWrites,
  };
}

describe('createBuildingStyleShader', () => {
  it('builds the default style meta, shader and drape helpers', () => {
    const fake = makeFakeCesium();
    const result = createBuildingStyleShader({ cesium: fake.cesium });

    expect(fake.styleOptions).toHaveLength(1);
    expect(fake.styleOptions[0]!.meta!).toEqual({
      buildingHeightMeters: '${height}',
      buildingLevels: '${levels}',
      buildingUsage: '${usage}',
      wallMaterial: '${wall_material}',
      roofMaterial: '${roof_material}',
      featureId: '${_FEATURE_ID_0}',
    });
    expect(fake.shaderOptions[0]!.uniforms!.u_drapeAlpha).toEqual({ type: 'float', value: 1 });
    expect(fake.shaderOptions[0]!.fragmentShaderText).toContain('HAS_COLOR_0');
    expect(result.properties).toEqual({
      heightProperty: 'height',
      levelsProperty: 'levels',
      usageProperty: 'usage',
      wallMaterialProperty: 'wall_material',
      roofMaterialProperty: 'roof_material',
    });

    // Uniform writes are clamped to [0, 1]; non-finite becomes 0.
    result.setDrapeAlpha(0.4);
    result.setDrapeAlpha(2);
    result.setDrapeAlpha(-1);
    result.setDrapeAlpha(Number.NaN);
    expect(fake.uniformWrites).toEqual([
      ['u_drapeAlpha', 0.4],
      ['u_drapeAlpha', 1],
      ['u_drapeAlpha', 0],
      ['u_drapeAlpha', 0],
    ]);

    result.setDrapingEnabled(false);
    result.setDrapingEnabled(true);
    expect(fake.uniformWrites.slice(4)).toEqual([
      ['u_drapeAlpha', 0],
      ['u_drapeAlpha', 1],
    ]);
  });

  it('honours custom properties, drapeAlpha and enableDraping:false', () => {
    const fake = makeFakeCesium();
    const result = createBuildingStyleShader({
      cesium: fake.cesium as unknown as typeof import('cesium'),
      heightProperty: 'h_m',
      levelsProperty: 'stories',
      usageProperty: 'kind',
      wallMaterialProperty: 'wall',
      roofMaterialProperty: 'roof',
      drapeAlpha: 0.4,
      enableDraping: false,
      showExpression: '${h_m} >= 10',
    });
    expect(fake.styleOptions[0]!.meta!.buildingHeightMeters).toBe('${h_m}');
    expect((fake.styleOptions[0] as { show?: string }).show).toBe('${h_m} >= 10');
    expect(fake.styleOptions[0]!.meta!.buildingLevels).toBe('${stories}');
    // enableDraping:false wins over drapeAlpha for the initial uniform.
    expect(fake.shaderOptions[0]!.uniforms!.u_drapeAlpha!.value).toBe(0);
    // Re-enabling restores the configured drapeAlpha.
    result.setDrapingEnabled(true);
    expect(fake.uniformWrites).toEqual([['u_drapeAlpha', 0.4]]);
    expect(result.properties.heightProperty).toBe('h_m');
  });

  it('clamps an out-of-range initial drapeAlpha', () => {
    const fake = makeFakeCesium();
    createBuildingStyleShader({ cesium: fake.cesium as unknown as typeof import('cesium'), drapeAlpha: 7 });
    expect(fake.shaderOptions[0]!.uniforms!.u_drapeAlpha!.value).toBe(1);
  });

  it('applies and restores hover highlight without mutating the saved color', () => {
    const fake = makeFakeCesium();
    const result = createBuildingStyleShader({ cesium: fake.cesium });
    // Restore only happens for features with live tileset/content handles.
    const alive = { tileset: { isDestroyed: () => false }, content: { isDestroyed: () => false } };
    const feature: FakeFeature = { color: { r: 0.1, g: 0.2, b: 0.3, a: 1 }, ...alive };

    const state = result.applyHoverHighlight(feature as unknown as Cesium3DTileFeature);
    expect(state?.feature).toBe(feature);
    // Highlight = default #ffc740 parsed by the fake Color factory.
    expect(feature.color).toEqual({ r: 1, g: 0.78, b: 0.25, a: 1, css: '#ffc740' });
    expect(state?.color).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 });

    expect(result.clearHoverHighlight(state)).toBeNull();
    expect(feature.color).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 });

    // Applying a new highlight first restores the previous one.
    const first = result.applyHoverHighlight(feature as unknown as Cesium3DTileFeature);
    const second = result.applyHoverHighlight(feature as unknown as Cesium3DTileFeature, first);
    expect(first?.color).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 });
    expect(second?.color).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 });
    result.clearHoverHighlight(second);
    expect(feature.color).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 });
  });

  it('uses a custom highlightColor and tolerates missing/failed clones', () => {
    const fake = makeFakeCesium();
    const custom = { r: 9, g: 8, b: 7, a: 1 } as unknown as Color;
    const result = createBuildingStyleShader({ cesium: fake.cesium as unknown as typeof import('cesium'), highlightColor: custom });
    const feature: FakeFeature = { color: { r: 0, g: 0, b: 0, a: 1 } };
    result.applyHoverHighlight(feature as unknown as Cesium3DTileFeature);
    expect(feature.color).toEqual(custom);

    expect(result.applyHoverHighlight(null as unknown as Cesium3DTileFeature)).toBeNull();

    const sourceFails = createBuildingStyleShader({
      cesium: makeFakeCesium({ cloneThrowsOn: 'source' }).cesium,
    });
    expect(sourceFails.applyHoverHighlight({ color: { r: 0, g: 0, b: 0, a: 1 } } as unknown as Cesium3DTileFeature)).toBeNull();

    const targetFails = createBuildingStyleShader({
      cesium: makeFakeCesium({ cloneThrowsOn: 'target' }).cesium,
    });
    expect(targetFails.applyHoverHighlight({ color: { r: 0, g: 0, b: 0, a: 1 } } as unknown as Cesium3DTileFeature)).toBeNull();
  });

  it('does not restore stale features (destroyed tileset/content)', () => {
    const fake = makeFakeCesium();
    const result = createBuildingStyleShader({ cesium: fake.cesium });
    const feature: FakeFeature = {
      color: { r: 0.5, g: 0.5, b: 0.5, a: 1 },
      tileset: { isDestroyed: () => true },
      content: { isDestroyed: () => false },
    };
    const state = result.applyHoverHighlight(feature as unknown as Cesium3DTileFeature);
    expect(state).not.toBeNull();
    // Destroyed tileset: clear is a silent no-op (color stays highlighted).
    result.clearHoverHighlight(state);
    expect(feature.color).toEqual({ r: 1, g: 0.78, b: 0.25, a: 1, css: '#ffc740' });

    const okFeature: FakeFeature = {
      color: { r: 0.5, g: 0.5, b: 0.5, a: 1 },
      tileset: { isDestroyed: () => false },
      content: { isDestroyed: () => false },
    };
    const okState = result.applyHoverHighlight(okFeature as unknown as Cesium3DTileFeature);
    result.clearHoverHighlight(okState);
    expect(okFeature.color).toEqual({ r: 0.5, g: 0.5, b: 0.5, a: 1 });
    expect(result.clearHoverHighlight(null)).toBeNull();
  });

  it('throws without a Cesium namespace', () => {
    expect(() => createBuildingStyleShader({ cesium: undefined as unknown as typeof import('cesium') })).toThrow(/options\.cesium/);
  });
});
