/**
 * Worker-pool and worker-side RGBA compose tests (optimisation points
 * 1–2): least-busy routing across two fake workers running the real
 * `runCogWorkerJob`, per-child metadata send-once, pool disposal, and
 * byte-parity between a worker `rgba` job and the equivalent local
 * `loadSourceTiles` + `composeRasterTile` pipeline.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import { CogWorkerDecoder } from '../src/core/cog-worker';
import { CogWorkerPool } from '../src/core/cog-worker-pool';
import { readCogMetadata } from '../src/core/cog-decoder';
import { getCogCrs, getCogLonLatBounds } from '../src/core/cog-geo';
import {
  CogTileSampleCache,
  composeRasterTile,
  computeTileNativeCoords,
  loadSourceTiles,
  prepareRasterSource,
} from '../src/core/cog-rasterize';
import { FakeWorker } from './helpers/fake-worker';
import { CogRangeServer, startCogRangeServer } from './helpers/range-server';

describe('CogWorkerPool + worker rgba compose', () => {
  let server: CogRangeServer;
  beforeAll(async () => {
    server = await startCogRangeServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it('routes concurrent jobs to the least-busy worker, metadata sent once per child', async () => {
    const url = `${server.baseUrl}/test_terrain_fp.cog.tif`;
    const meta = await readCogMetadata(url, new RangeFetcher());

    const workerA = new FakeWorker(new RangeFetcher());
    const workerB = new FakeWorker(new RangeFetcher());
    const pool = new CogWorkerPool([
      new CogWorkerDecoder(workerA),
      new CogWorkerDecoder(workerB),
    ]);
    expect(pool.size).toBe(2);

    // Two concurrent jobs spread across both workers (least-busy first).
    const [first, second] = await Promise.all([
      pool.decodeFloat32(url, meta, 0, 0),
      pool.decodeFloat32(url, meta, 0, 0),
    ]);
    expect(Array.from(second.heights)).toEqual(Array.from(first.heights));
    const jobsOf = (w: FakeWorker) => w.requests.filter((r) => r.kind === 'float32');
    expect(jobsOf(workerA)).toHaveLength(1);
    expect(jobsOf(workerB)).toHaveLength(1);
    // Each child's first job carries the metadata (its worker has not
    // seen it yet — send-once tracking is per child, not global).
    expect(jobsOf(workerA)[0]?.metadata).toBe(meta);
    expect(jobsOf(workerB)[0]?.metadata).toBe(meta);

    // Sequential jobs go to the least-busy (tie -> first child) and omit
    // the metadata that child already cached worker-side.
    await pool.decodeFloat32(url, meta, 0, 0);
    expect(jobsOf(workerA)).toHaveLength(2);
    expect(jobsOf(workerA)[1]?.metadata).toBeUndefined();
    expect(jobsOf(workerB)).toHaveLength(1);

    pool.dispose();
    expect(workerA.terminated).toBe(true);
    expect(workerB.terminated).toBe(true);
    await expect(pool.decodeFloat32(url, meta, 0, 0)).rejects.toThrow(/disposed/);
  });

  it('rejects an empty pool', () => {
    expect(() => new CogWorkerPool([])).toThrow(/at least one/);
  });

  it('composes RGBA in the worker byte-identical to the local pipeline', async () => {
    const url = `${server.baseUrl}/test_imagery.cog.tif`;
    const meta = await readCogMetadata(url, new RangeFetcher());
    const bounds = getCogLonLatBounds(meta)!;
    const crs = getCogCrs(meta);
    const { nativeCoords, bbox } = computeTileNativeCoords({
      crs,
      extent: bounds,
      outputWidth: 16,
      outputHeight: 16,
    });

    // Local reference pipeline.
    const prepared = prepareRasterSource({ url, metadata: meta });
    await loadSourceTiles(new CogTileSampleCache(new RangeFetcher()), prepared, bbox);
    const expected = composeRasterTile({
      sources: [prepared],
      mode: 'single',
      nativeCoords,
      outputWidth: 16,
      outputHeight: 16,
      uint16StretchMax: 65535,
    });
    expect([...expected].some((b, i) => i % 4 === 3 && b === 255)).toBe(true);

    // Worker pipeline: same bytes, caller's coords never detached.
    const worker = new FakeWorker(new RangeFetcher());
    const decoder = new CogWorkerDecoder(worker);
    const coordsLength = nativeCoords.byteLength;
    const viaWorker = await decoder.composeRgba({
      sources: [{ url, metadata: meta }],
      mode: 'single',
      nativeCoords,
      outputWidth: 16,
      outputHeight: 16,
      uint16StretchMax: 65535,
    });
    expect(Array.from(viaWorker)).toEqual(Array.from(expected));
    expect(nativeCoords.byteLength).toBe(coordsLength);

    // Second compose to the same worker omits the already-sent metadata.
    await decoder.composeRgba({
      sources: [{ url, metadata: meta }],
      mode: 'single',
      nativeCoords,
      outputWidth: 16,
      outputHeight: 16,
      uint16StretchMax: 65535,
    });
    const rgbaJobs = worker.requests.filter((r) => r.kind === 'rgba');
    expect(rgbaJobs).toHaveLength(2);
    expect(rgbaJobs[0]?.sources?.[0]?.metadata).toBe(meta);
    expect(rgbaJobs[1]?.sources?.[0]?.metadata).toBeUndefined();
    decoder.dispose();
  });
});
