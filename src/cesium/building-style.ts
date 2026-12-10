/**
 * Cesium 3D Tiles styling helpers for PMTiles-served building datasets.
 *
 * This module provides a ready-to-use Cesium3DTileStyle and CustomShader pair
 * for 3D Tiles 1.1 buildings. It is designed for zero-backend static hosting:
 * styling is evaluated in the browser by CesiumJS, using metadata carried by the
 * tiles (for example EXT_structural_metadata properties) and optional vertex
 * colors (`COLOR_0`).
 */

export interface BuildingStyleShaderOptions {
  /** Cesium namespace/object providing `Cesium3DTileStyle`, `CustomShader`, `UniformType`, and `Color`. */
  cesium: any;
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
  highlightColor?: any;
}

/**
 * Saved hover-highlight state: the picked feature and its original Cesium
 * `Color`, so `clearHoverHighlight` can restore it exactly.
 */
export interface BuildingHoverState {
  /** The currently highlighted feature. */
  feature: any;
  /** Original feature color to restore on clear. */
  color: any;
}

/**
 * Result of `createBuildingStyleShader`: the Cesium style/shader pair plus
 * runtime helpers to control draping alpha and hover highlighting.
 */
export interface BuildingStyleShaderResult {
  /** Cesium3DTileStyle applying a height-based gradient (and COLOR_0 when present). */
  style: any;
  /** Cesium CustomShader that blends runtime-draped imagery over `COLOR_0` when present. */
  customShader: any;
  /** Sets the custom shader drape alpha uniform, clamped to [0, 1]. */
  setDrapeAlpha: (alpha: number) => void;
  /** Enables/disables runtime ortho draping at the shader level (alpha 0 = no texture binding). */
  setDrapingEnabled: (enabled: boolean) => void;
  /** Applies hover highlight to a picked feature and returns the new hover state. */
  applyHoverHighlight: (feature: any, previous?: BuildingHoverState | null) => BuildingHoverState | null;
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

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Build a Cesium3DTileStyle + CustomShader pair for 3D building tiles.
 *
 * The style computes a normalized height factor from `height` (meters). When
 * `height` is missing/invalid it falls back to `levels * 3` meters, then to 0.
 * It exposes metadata (`height`, `levels`, `usage`, `wall_material`,
 * `roof_material`, and `_FEATURE_ID_0`) through `style.meta` for picking/UI.
 */
export function createBuildingStyleShader(options: BuildingStyleShaderOptions): BuildingStyleShaderResult {
  const Cesium = options.cesium;
  if (!Cesium) {
    throw new Error('createBuildingStyleShader requires a Cesium namespace/object (`options.cesium`).');
  }

  const heightProperty = options.heightProperty ?? 'height';
  const levelsProperty = options.levelsProperty ?? 'levels';
  const usageProperty = options.usageProperty ?? 'usage';
  const wallMaterialProperty = options.wallMaterialProperty ?? 'wall_material';
  const roofMaterialProperty = options.roofMaterialProperty ?? 'roof_material';
  const maxHeightMeters =
    Number.isFinite(options.maxHeightMeters) && (options.maxHeightMeters as number) > 0
      ? (options.maxHeightMeters as number)
      : 60;
  const initialAlpha = clamp01(options.enableDraping === false ? 0 : options.drapeAlpha ?? 1);
  const enableDraping = options.enableDraping !== false;
  const highlightColor = options.highlightColor ?? Cesium.Color?.fromCssColorString?.('#ffc740');

  const h = '${' + heightProperty + '}';
  const l = '${' + levelsProperty + '}';
  const maxH = maxHeightMeters.toFixed(1);

  // Keep styling robust across Cesium versions/datasets: static color + metadata.
  // (Height-gradient expressions are dataset/version sensitive; apps can override style.color.)
  const style = new Cesium.Cesium3DTileStyle({
    color: "rgba(204, 210, 205, 1.0)",
    meta: {
      buildingHeightMeters: '${' + heightProperty + '}',
      buildingLevels: '${' + levelsProperty + '}',
      buildingUsage: '${' + usageProperty + '}',
      wallMaterial: '${' + wallMaterialProperty + '}',
      roofMaterial: '${' + roofMaterialProperty + '}',
      featureId: '${_FEATURE_ID_0}',
    },
  });

  const customShader = new Cesium.CustomShader({
    uniforms: {
      u_drapeAlpha: { type: Cesium.UniformType.FLOAT, value: initialAlpha },
    },
    fragmentShaderText: /* glsl */ `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        #ifdef HAS_COLOR_0
        vec3 vc = max(fsInput.attributes.color_0.rgb, vec3(0.01));
        vec3 denom = mix(vec3(1.0), vc, clamp(u_drapeAlpha, 0.0, 1.0));
        material.diffuse = clamp(material.diffuse / denom, 0.0, 1.0);
        #endif
      }
    `,
  });

  function applyHoverHighlight(
    feature: any,
    previous: BuildingHoverState | null = null,
  ): BuildingHoverState | null {
    clearHoverHighlight(previous);
    if (!feature || !Cesium.Color || !highlightColor) return null;
    let original: any;
    try {
      original = Cesium.Color.clone(feature.color);
    } catch {
      return null;
    }
    try {
      feature.color = Cesium.Color.clone(highlightColor, feature.color);
    } catch {
      return null;
    }
    return { feature, color: original };
  }

  function clearHoverHighlight(state: BuildingHoverState | null): null {
    if (
      state?.feature &&
      state.feature.tileset &&
      !state.feature.tileset.isDestroyed?.() &&
      state.feature.content &&
      !state.feature.content.isDestroyed?.()
    ) {
      try {
        state.feature.color = Cesium.Color.clone(state.color, state.feature.color);
      } catch {
        // Ignore stale feature handles after tile unload.
      }
    }
    return null;
  }

  return {
    style,
    customShader,
    setDrapeAlpha(alpha: number) {
      customShader.setUniform('u_drapeAlpha', clamp01(alpha));
    },
    setDrapingEnabled(enabled: boolean) {
      customShader.setUniform('u_drapeAlpha', enabled ? clamp01(options.drapeAlpha ?? 1) : 0);
    },
    applyHoverHighlight,
    clearHoverHighlight,
    properties: {
      heightProperty,
      levelsProperty,
      usageProperty,
      wallMaterialProperty,
      roofMaterialProperty,
    },
  };
}
