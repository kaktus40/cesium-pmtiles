/**
 * Non-regression tests for the pan-direction prediction helpers in
 * `src/cesium/tile-prefetch.ts` (IMPROVEMENTS 1.2):
 *
 * - `PanDirectionTracker` turns the sequence of genuinely served tiles
 *   into a dominant unit-step vector (exponentially smoothed, zoom-reset).
 * - `directionalNeighborCoords` orders the neighbour set prediction-first
 *   (one step, then two steps ahead) and degrades to the plain neighbour
 *   set when no direction is known or at world edges.
 *
 * All helpers are pure (no DOM/Cesium), so they run in plain Node.
 */
import { describe, expect, it } from 'vitest';
import {
  PanDirectionTracker,
  directionalNeighborCoords,
  neighborTileCoords,
  type TileGridBounds,
} from '../src/cesium/tile-prefetch';

const BOUNDS: TileGridBounds = { minX: 0, maxX: 31, minY: 0, maxY: 31 };

describe('PanDirectionTracker', () => {
  it(' reports no direction before any step', () => {
    const t = new PanDirectionTracker();
    expect(t.direction()).toEqual({ dx: 0, dy: 0 });
    t.observe(10, 10, 5);
    expect(t.direction()).toEqual({ dx: 0, dy: 0 });
  });

  it('detects a single east step', () => {
    const t = new PanDirectionTracker();
    t.observe(10, 10, 5);
    t.observe(11, 10, 5);
    expect(t.direction()).toEqual({ dx: 1, dy: 0 });
  });

  it('detects west and row steps', () => {
    const west = new PanDirectionTracker();
    west.observe(10, 10, 5);
    west.observe(9, 10, 5);
    expect(west.direction()).toEqual({ dx: -1, dy: 0 });

    const south = new PanDirectionTracker();
    south.observe(10, 10, 5);
    south.observe(10, 11, 5);
    expect(south.direction()).toEqual({ dx: 0, dy: 1 });
  });

  it('prefers the dominant axis on diagonal-ish movement', () => {
    const t = new PanDirectionTracker();
    t.observe(10, 10, 5);
    t.observe(12, 11, 5); // 2 east, 1 south
    expect(t.direction()).toEqual({ dx: 1, dy: 0 });
  });

  it('cancels out back-and-forth jitter', () => {
    const t = new PanDirectionTracker();
    t.observe(10, 10, 5);
    t.observe(11, 10, 5);
    t.observe(10, 10, 5);
    t.observe(11, 10, 5);
    t.observe(10, 10, 5);
    expect(t.direction()).toEqual({ dx: 0, dy: 0 });
  });

  it('resets on zoom-level change', () => {
    const t = new PanDirectionTracker();
    t.observe(10, 10, 5);
    t.observe(11, 10, 5);
    expect(t.direction()).toEqual({ dx: 1, dy: 0 });
    t.observe(23, 20, 6); // zoom in: indices rescale, old velocity is void
    expect(t.direction()).toEqual({ dx: 0, dy: 0 });
  });

  it('reset() forgets position and velocity', () => {
    const t = new PanDirectionTracker();
    t.observe(10, 10, 5);
    t.observe(11, 10, 5);
    t.reset();
    expect(t.direction()).toEqual({ dx: 0, dy: 0 });
    t.observe(11, 10, 5); // first observation after reset: no step
    expect(t.direction()).toEqual({ dx: 0, dy: 0 });
  });
});

describe('directionalNeighborCoords', () => {
  it('equals the plain neighbours when there is no direction', () => {
    expect(directionalNeighborCoords(10, 10, 5, BOUNDS, { dx: 0, dy: 0 })).toEqual(
      neighborTileCoords(10, 10, 5, BOUNDS),
    );
  });

  it('orders the predicted tile first, then two steps ahead', () => {
    const coords = directionalNeighborCoords(10, 10, 5, BOUNDS, { dx: 1, dy: 0 });
    expect(coords[0]).toEqual({ x: 11, y: 10, level: 5 });
    expect(coords[1]).toEqual({ x: 12, y: 10, level: 5 });
    // The one-step neighbour appears exactly once; others follow.
    expect(coords.filter((c) => c.x === 11 && c.y === 10)).toHaveLength(1);
    expect(coords).toContainEqual({ x: 9, y: 10, level: 5 });
    expect(coords).toContainEqual({ x: 10, y: 9, level: 5 });
    expect(coords).toContainEqual({ x: 10, y: 11, level: 5 });
  });

  it('works along the row axis too', () => {
    const coords = directionalNeighborCoords(10, 10, 5, BOUNDS, { dx: 0, dy: -1 });
    expect(coords[0]).toEqual({ x: 10, y: 9, level: 5 });
    expect(coords[1]).toEqual({ x: 10, y: 8, level: 5 });
  });

  it('degrades gracefully at the east world edge', () => {
    // One step east is out of bounds; two steps east too: plain set.
    const coords = directionalNeighborCoords(31, 10, 5, BOUNDS, { dx: 1, dy: 0 });
    expect(coords).toEqual(neighborTileCoords(31, 10, 5, BOUNDS));
    for (const c of coords) {
      expect(c.x).toBeLessThanOrEqual(31);
    }
  });

  it('includes the two-ahead tile only when in bounds', () => {
    // One step east in bounds (30 -> 31), two steps east out of bounds (30 -> 32).
    const coords = directionalNeighborCoords(30, 10, 5, BOUNDS, { dx: 1, dy: 0 });
    expect(coords[0]).toEqual({ x: 31, y: 10, level: 5 });
    expect(coords[1]).toEqual({ x: 29, y: 10, level: 5 }); // no two-ahead; plain rest
  });

  it('end-to-end: tracker + coords predict the next viewport while panning east', () => {
    const tracker = new PanDirectionTracker();
    tracker.observe(10, 10, 5);
    tracker.observe(11, 10, 5);
    tracker.observe(12, 10, 5);
    const coords = directionalNeighborCoords(12, 10, 5, BOUNDS, tracker.direction());
    expect(coords[0]).toEqual({ x: 13, y: 10, level: 5 }); // next tile east
    expect(coords[1]).toEqual({ x: 14, y: 10, level: 5 }); // two ahead
  });
});
