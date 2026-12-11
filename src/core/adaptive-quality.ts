/**
 * @module core/adaptive-quality
 *
 * Purpose:
 *   Bandwidth-aware zoom cap for the COG providers (IMPROVEMENTS 2.3).
 *   On a slow link, requesting the deepest Cesium levels means many
 *   large internal COG tiles, long waits and jank; capping the served
 *   level early lets Cesium upscale coarser imagery/terrain instead
 *   until the link proves faster. This controller is the policy brain:
 *   providers feed it measured load durations (metadata reads and tile
 *   loads — the first Range requests of a session are the signal) and
 *   it answers "what is the deepest level we should serve right now?".
 *
 * Data flow:
 *   provider -> `AdaptiveQualityController.measure(fn)` around a load
 *     -> `observe(durationMs)` downgrades the effective maximum level
 *        on slow loads -> provider serves requests above the cap from
 *        the capped ancestor level (imagery) or reports them
 *        unavailable (terrain, so Cesium falls back to the parent).
 *
 * Key design decisions / invariants:
 *   - Downgrade steps are deterministic: a load slower than
 *     `targetTileMs` costs one level, slower than `severeTileMs`
 *     (default 2 × target) costs two. The effective maximum level
 *     never goes below `minimumLevel` and never above the initial
 *     maximum level.
 *   - By default the cap is monotone decreasing within a session
 *     (`allowUpgrade: false`): a sustained fast link after a slow
 *     start does not raise the cap again, avoiding oscillation
 *     between resolutions. Opt in with `allowUpgrade: true` to regain
 *     one level per three consecutive fast loads
 *     (`duration < targetTileMs / 3`) — hysteresis by construction.
 *   - The clock is injectable (`now`, default `performance.now()` /
 *     `Date.now()`) so tests are deterministic and DOM-free; an EWMA
 *     (`alpha = 0.5`) of observed durations is kept for diagnostics.
 *   - Pure policy, no I/O: Cesium-facing behaviour (ancestor serving,
 *     availability gating) lives in the providers using `capLevel()`.
 */

/** Options for {@link AdaptiveQualityController}. See the module header. */
export interface AdaptiveQualityOptions {
  /**
   * Master switch used by `resolveAdaptiveQualityController`: when
   * `false` the resolver returns `undefined` (feature off). The
   * controller itself always tracks once constructed.
   */
  enabled?: boolean;
  /** Deepest level served before any observation (default 18). */
  initialMaximumLevel?: number;
  /** Shallowest level the cap may descend to (default 0). */
  minimumLevel?: number;
  /**
   * Load duration in milliseconds above which a load counts as slow
   * (one level lost per slow load). Default 1500 ms — roughly "the
   * user is waiting noticeably".
   */
  targetTileMs?: number;
  /**
   * Duration in milliseconds above which a load counts as severe
   * (two levels lost). Default: 2 × `targetTileMs`.
   */
  severeTileMs?: number;
  /**
   * Allow the cap to rise again after fast loads (one level per three
   * consecutive loads faster than `targetTileMs / 3`). Default `false`
   * (monotone cap, no oscillation).
   */
  allowUpgrade?: boolean;
  /** Clock in milliseconds (default `performance.now()` falling back to `Date.now()`). */
  now?: () => number;
}

/** Default `targetTileMs` when the option is omitted. */
export const ADAPTIVE_QUALITY_DEFAULT_TARGET_MS = 1500;

/** Default clock: `performance.now()` where available, else `Date.now()`. */
function defaultNow(): number {
  const perf = (globalThis as { performance?: { now(): number } }).performance;
  return perf ? perf.now() : Date.now();
}

/**
 * Tracks load durations and maintains the effective maximum zoom level
 * the providers should serve. See the module header for the policy.
 */
export class AdaptiveQualityController {
  private effectiveMaximumLevel: number;
  private initialLevel: number;
  private readonly minimumLevel: number;
  private readonly targetTileMs: number;
  private readonly severeTileMs: number;
  private readonly allowUpgrade: boolean;
  private readonly now: () => number;
  private observationCount = 0;
  private lastDuration: number | undefined;
  private ewmaDuration: number | undefined;
  private fastStreak = 0;

  /**
   * @param options — see {@link AdaptiveQualityOptions}. Values are
   *        clamped so `minimumLevel <= effective <= initialMaximumLevel`
   *        holds from construction; non-positive targets fall back to
   *        the defaults.
   */
  constructor(options: AdaptiveQualityOptions = {}) {
    this.minimumLevel = Math.max(0, Math.floor(options.minimumLevel ?? 0) || 0);
    this.initialLevel = Math.max(
      this.minimumLevel,
      Math.floor(options.initialMaximumLevel ?? 18) || 0,
    );
    if (this.initialLevel < this.minimumLevel) this.initialLevel = this.minimumLevel;
    this.effectiveMaximumLevel = this.initialLevel;
    const target = options.targetTileMs ?? ADAPTIVE_QUALITY_DEFAULT_TARGET_MS;
    this.targetTileMs = target > 0 ? target : ADAPTIVE_QUALITY_DEFAULT_TARGET_MS;
    this.severeTileMs =
      options.severeTileMs !== undefined && options.severeTileMs > 0
        ? options.severeTileMs
        : 2 * this.targetTileMs;
    this.allowUpgrade = options.allowUpgrade ?? false;
    this.now = options.now ?? defaultNow;
  }

  /** Deepest level currently served (after all observations so far). */
  get maximumLevel(): number {
    return this.effectiveMaximumLevel;
  }

  /** Deepest level allowed at all (the ceiling upgrades stop at). */
  get initialMaximumLevel(): number {
    return this.initialLevel;
  }

  /** Shallowest level the cap may descend to. */
  get minLevel(): number {
    return this.minimumLevel;
  }

  /** Slow-load threshold in milliseconds. */
  get targetMs(): number {
    return this.targetTileMs;
  }

  /** Number of durations observed so far. */
  get observations(): number {
    return this.observationCount;
  }

  /** Duration of the most recent observation in milliseconds (`undefined` before the first). */
  get lastDurationMs(): number | undefined {
    return this.lastDuration;
  }

  /** EWMA (`alpha = 0.5`) of observed durations in milliseconds (`undefined` before the first). */
  get ewmaDurationMs(): number | undefined {
    return this.ewmaDuration;
  }

  /**
   * Clamp the initial maximum level (e.g. terrain derives its own limit
   * from the COG pixel size after metadata arrives, below the value
   * seen at construction). The effective level is clamped down to the
   * new ceiling without forgetting downgrades already applied.
   *
   * @param level — new initial maximum level (zoom level).
   */
  setInitialMaximumLevel(level: number): void {
    this.initialLevel = Math.max(this.minimumLevel, Math.floor(level) || 0);
    if (this.initialLevel < this.minimumLevel) this.initialLevel = this.minimumLevel;
    if (this.effectiveMaximumLevel > this.initialLevel) {
      this.effectiveMaximumLevel = this.initialLevel;
    }
  }

  /**
   * Record one load duration and adjust the cap (see the module header
   * for the step policy). Non-finite or negative durations are ignored.
   *
   * @param durationMs — measured load duration in milliseconds.
   * @returns the effective maximum level after this observation.
   */
  observe(durationMs: number): number {
    if (!Number.isFinite(durationMs) || durationMs < 0) return this.effectiveMaximumLevel;
    this.observationCount++;
    this.lastDuration = durationMs;
    this.ewmaDuration =
      this.ewmaDuration === undefined
        ? durationMs
        : 0.5 * this.ewmaDuration + 0.5 * durationMs;

    if (durationMs > this.severeTileMs) {
      this.effectiveMaximumLevel = Math.max(
        this.minimumLevel,
        this.effectiveMaximumLevel - 2,
      );
      this.fastStreak = 0;
    } else if (durationMs > this.targetTileMs) {
      this.effectiveMaximumLevel = Math.max(
        this.minimumLevel,
        this.effectiveMaximumLevel - 1,
      );
      this.fastStreak = 0;
    } else if (this.allowUpgrade) {
      if (durationMs < this.targetTileMs / 3) {
        this.fastStreak++;
        if (this.fastStreak >= 3 && this.effectiveMaximumLevel < this.initialLevel) {
          this.effectiveMaximumLevel++;
          this.fastStreak = 0;
        }
      } else {
        this.fastStreak = 0;
      }
    }
    return this.effectiveMaximumLevel;
  }

  /**
   * Time an async load and observe its duration (also on failure —
   * a failed slow load is still a slow-link signal). The load's own
   * result/error propagates unchanged.
   *
   * @param fn — the load to time.
   * @returns whatever `fn` resolves to.
   */
  async measure<T>(fn: () => Promise<T>): Promise<T> {
    const start = this.now();
    try {
      return await fn();
    } finally {
      this.observe(this.now() - start);
    }
  }

  /** Deepest level that should be served for a request at `level`. */
  capLevel(level: number): number {
    return Math.min(level, this.effectiveMaximumLevel);
  }

  /** Whether `level` is deeper than the current cap. */
  isCapped(level: number): boolean {
    return level > this.effectiveMaximumLevel;
  }

  /** Forget all observations and restore the initial maximum level. */
  reset(): void {
    this.effectiveMaximumLevel = this.initialLevel;
    this.observationCount = 0;
    this.lastDuration = undefined;
    this.ewmaDuration = undefined;
    this.fastStreak = 0;
  }
}

/**
 * Normalise a provider-style `adaptiveQuality` option into a controller:
 * `undefined`/`false` (or an options object with `enabled: false`)
 * disables the feature; `true` constructs one from `defaults` alone;
 * an options object is merged over `defaults`; an existing controller
 * is used as-is.
 *
 * @param option — the user-supplied option value.
 * @param defaults — provider-supplied fallbacks (e.g. the configured
 *        `maximumLevel`/`minimumLevel`) under the user options.
 * @returns the controller to use, or `undefined` when disabled.
 */
export function resolveAdaptiveQualityController(
  option: boolean | AdaptiveQualityController | AdaptiveQualityOptions | undefined,
  defaults: AdaptiveQualityOptions = {},
): AdaptiveQualityController | undefined {
  if (option === undefined || option === false) return undefined;
  if (option instanceof AdaptiveQualityController) return option;
  const merged: AdaptiveQualityOptions =
    option === true ? { ...defaults } : { ...defaults, ...option };
  if (merged.enabled === false) return undefined;
  return new AdaptiveQualityController(merged);
}
