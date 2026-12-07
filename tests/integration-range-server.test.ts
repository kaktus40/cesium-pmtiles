import { createReadStream, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ShardedPMTilesSource, TileType, zxyToTileId } from '../src';
import { buildPMTilesBuffer } from './helpers/pmtiles-builder';

describe('Integration: Real HTTP Range static server + ShardedPMTilesSource', () => {
  let tempDir: string;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'cesium-pmtiles-test-'));

    const shard0 = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(2, 0, 1), data: new Uint8Array([11, 22, 33]) }],
      metadata: { 'tileset.json': { asset: { version: '1.1' } } },
      tileType: TileType.Custom,
    });
    const shard1 = buildPMTilesBuffer({
      tiles: [{ tileId: zxyToTileId(2, 3, 2), data: new Uint8Array([44, 55, 66]) }],
      tileType: TileType.Custom,
    });

    writeFileSync(join(tempDir, 'buildings_p0.pmtiles'), shard0);
    writeFileSync(join(tempDir, 'buildings_p1.pmtiles'), shard1);
    writeFileSync(
      join(tempDir, 'buildings.shards.json'),
      JSON.stringify({
        version: 1,
        dataset: 'buildings',
        format: 'pmtiles_v3',
        strategy: 'tile_column_modulo',
        shard_count: 2,
        metadata_shard: 0,
        shards: [
          { index: 0, id: 'b0', file: 'buildings_p0.pmtiles' },
          { index: 1, id: 'b1', file: 'buildings_p1.pmtiles' },
        ],
      }),
    );

    server = createServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0]!;
      const filePath = join(tempDir, reqPath);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        res.writeHead(404);
        res.end();
        return;
      }

      const rangeHeader = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', `"${st.size}-${st.mtimeMs}"`);

      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number(match[1]);
        const end = match[2] !== undefined ? Math.min(Number(match[2]), st.size - 1) : st.size - 1;
        if (start >= st.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': end - start + 1,
        });
        createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Length': st.size });
        createReadStream(filePath).pipe(res);
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reads metadata and tiles across shards over real HTTP 206 Range requests', async () => {
    const source = new ShardedPMTilesSource({
      url: `${baseUrl}/buildings.shards.json`,
      yScheme: 'xyz',
      tileFormat: 'glb',
    });

    const tileset = (await source.getMetadataResource('tileset.json')) as { asset: { version: string } };
    expect(tileset.asset.version).toBe('1.1');

    const t0 = await source.getTile(2, 0, 1, 'xyz');
    expect(new Uint8Array(t0!.data)).toEqual(new Uint8Array([11, 22, 33]));

    const t1 = await source.getTile(2, 3, 2, 'xyz');
    expect(new Uint8Array(t1!.data)).toEqual(new Uint8Array([44, 55, 66]));

    const missing = await source.getTile(2, 2, 2, 'xyz');
    expect(missing).toBeNull();
  });
});
