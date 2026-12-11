/**
 * Smoke tests for the COG decoder against the bundled test files in
 * `examples/COG/` (1024x1024, DEFLATE, 256px tiles, overviews 512/256),
 * served over real HTTP 206 Range requests:
 *   - `test_imagery.cog.tif`    — 8-bit RGB imagery
 *   - `test_terrain.cog.tif`    — Float32 DEM, predictor 1
 *   - `test_terrain_fp.cog.tif` — Float32 DEM, floating-point predictor 3
 *   - `test_imagery_lzw.cog.tif`  — 8-bit RGB, LZW + predictor 2
 *   - `test_terrain_lzw.cog.tif`  — Float32 DEM, LZW + predictor 3
 *   - `test_palette.cog.tif`      — 8-bit paletted (ColorMap tag 320)
 *   - `test_imagery16.cog.tif`    — 16-bit RGB, predictor 2
 *   - `test_s2_{red,green,blue}.cog.tif` — uint16 single-band COGs in UTM
 *     EPSG:32631 (Sentinel-2-shaped layout: DEFLATE + predictor 2, 10 m
 *     pixels, nodata 0 patch at rows/cols 100-110)
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RangeFetcher } from '../src/core/range-fetcher';
import { readCogMetadata, decodeCogTile, decodeCogTileFloat32, decodeCogTileSamples, selectOverview } from '../src/core/cog-decoder';
import { getCogLonLatBounds } from '../src/core/cog-geo';
import {
  CogTileSampleCache,
  composeRasterTile,
  loadSourceTiles,
  prepareRasterSource,
} from '../src/cesium/cog-rasterizer';
import { CogImageryProvider } from '../src/cesium/cog-imagery-provider';
import { PhotometricInterpretation, SampleFormat, TiffCompression } from '../src/core/cog-types';

describe('COG decoder (test_imagery.cog.tif over HTTP Range)', () => {
  let server: Server;
  let baseUrl: string;
  const cogDir = join(process.cwd(), 'examples/COG');

  beforeAll(async () => {
    server = createServer((req, res) => {
      const reqPath = (req.url ?? '/').split('?')[0]!;
      const filePath = join(cogDir, reqPath);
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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('parses metadata, georeferencing and overview chain', async () => {
    const fetcher = new RangeFetcher();
    const meta = await readCogMetadata(`${baseUrl}/test_imagery.cog.tif`, fetcher);
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(1024);
    expect(meta.tileWidth).toBe(256);
    expect(meta.tileLength).toBe(256);
    expect(meta.compression).toBe(TiffCompression.Deflate);
    expect(meta.samplesPerPixel).toBe(3);
    expect(meta.tileOffsets.length).toBe(16);
    expect(meta.pixelScale?.x).toBeCloseTo(0.002, 9);
    expect(meta.origin?.lon).toBeCloseTo(-122.6, 9);
    expect(meta.origin?.lat).toBeCloseTo(37.9, 9);
    expect(meta.overviews?.map((o) => o.width)).toEqual([512, 256]);
    expect(meta.overviews?.map((o) => o.level)).toEqual([1, 2]);
  });

  it('decodes a full-resolution tile via Range + Deflate', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_imagery.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    const tile = await decodeCogTile(url, fetcher, meta, 0, 0);
    expect(tile.sourceWidth).toBe(256);
    expect(tile.sourceHeight).toBe(256);
    expect(tile.rgba.length).toBe(256 * 256 * 4);
    // Synthetic gradient: red band increases with x, so pixel (0,0) red = 0.
    expect(tile.rgba[0]).toBe(0);
    expect(tile.rgba[3]).toBe(255);
  });

  it('selects overviews by desired width', async () => {
    const fetcher = new RangeFetcher();
    const meta = await readCogMetadata(`${baseUrl}/test_imagery.cog.tif`, fetcher);
    expect(selectOverview(meta, 1024)).toBeUndefined();
    // 800px needs the full 1024-wide level: the 512 overview would under-sample.
    expect(selectOverview(meta, 800)).toBeUndefined();
    expect(selectOverview(meta, 300)?.width).toBe(512);
    expect(selectOverview(meta, 100)?.width).toBe(256);
    expect(meta.predictor).toBe(1);
  });

  it('parses Float32 terrain metadata (predictor 1)', async () => {
    const fetcher = new RangeFetcher();
    const meta = await readCogMetadata(`${baseUrl}/test_terrain.cog.tif`, fetcher);
    expect(meta.width).toBe(1024);
    expect(meta.bitsPerSample).toEqual([32]);
    expect(meta.sampleFormat).toEqual([SampleFormat.Float]);
    expect(meta.samplesPerPixel).toBe(1);
    expect(meta.predictor).toBe(1);
    expect(meta.tileOffsets.length).toBe(16);
    expect(meta.overviews?.map((o) => o.width)).toEqual([512, 256]);
  });

  it('decodes Float32 heights via Range + Deflate (predictor 1)', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_terrain.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    const tile = await decodeCogTileFloat32(url, fetcher, meta, 0, 0);
    expect(tile.heights.length).toBe(256 * 256);
    // Synthetic DEM: h(x,y) = 100 + 400*sin(x/80)*cos(y/80).
    expect(tile.heights[0]).toBeCloseTo(100, 3); // (0,0)
    expect(tile.heights[1]).toBeCloseTo(104.9999, 2); // (1,0)
    expect(tile.heights[128]).toBeCloseTo(499.83, 1); // (128,0): sin(1.6)~0.9996
    expect(tile.heights[200 + 100 * 256]).toBeCloseTo(175.48, 1); // (200,100)
  });

  it('decodes Float32 heights with the floating-point predictor (3)', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_terrain_fp.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    expect(meta.predictor).toBe(3);
    const tile = await decodeCogTileFloat32(url, fetcher, meta, 0, 0);
    expect(tile.heights.length).toBe(256 * 256);
    expect(tile.heights[0]).toBeCloseTo(100, 3);
    expect(tile.heights[1]).toBeCloseTo(104.9999, 2);
    expect(tile.heights[200 + 100 * 256]).toBeCloseTo(175.48, 1);
  });

  it('decodes Float32 heights from an overview level', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_terrain.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    const overview = meta.overviews?.[0];
    expect(overview).toBeDefined();
    const tile = await decodeCogTileFloat32(url, fetcher, meta, 0, 0, overview);
    expect(tile.heights.length).toBe(256 * 256);
    // Overview pixel (0,0) is the 2x2 average of full-res (0,0),(1,0),(0,1),(1,1):
    // (100 + 104.9999 + 100 + 104.9991) / 4 ≈ 102.5.
    expect(tile.heights[0]).toBeCloseTo(102.5, 1);
  });

  it('decodes LZW imagery with predictor 2 undo', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_imagery_lzw.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    expect(meta.compression).toBe(TiffCompression.Lzw);
    expect(meta.predictor).toBe(2);
    const tile = await decodeCogTile(url, fetcher, meta, 0, 0);
    expect(tile.rgba.length).toBe(256 * 256 * 4);
    // Synthetic imagery: R = x*255//1024, G = y*255//1024, B = ((x+y)//2) % 256.
    expect(Array.from(tile.rgba.subarray(0, 4))).toEqual([0, 0, 0, 255]); // (0,0)
    const px255 = 255 * 4; // (255,0): R=63, G=0, B=127
    expect(Array.from(tile.rgba.subarray(px255, px255 + 4))).toEqual([63, 0, 127, 255]);
    const pxMid = (128 + 128 * 256) * 4; // (128,128): R=31, G=31, B=128
    expect(Array.from(tile.rgba.subarray(pxMid, pxMid + 4))).toEqual([31, 31, 128, 255]);
  });

  it('decodes LZW Float32 heights with predictor 3 undo', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_terrain_lzw.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    expect(meta.compression).toBe(TiffCompression.Lzw);
    expect(meta.predictor).toBe(3);
    const tile = await decodeCogTileFloat32(url, fetcher, meta, 0, 0);
    expect(tile.heights.length).toBe(256 * 256);
    expect(tile.heights[0]).toBeCloseTo(100, 3);
    expect(tile.heights[200 + 100 * 256]).toBeCloseTo(175.48, 1);
  });

  it('decodes paletted imagery via the TIFF ColorMap (tag 320)', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_palette.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    expect(meta.photometric).toBe(PhotometricInterpretation.Palette);
    expect(meta.samplesPerPixel).toBe(1);
    expect(meta.colorMap?.length).toBe(768);
    // Fixture: horizontal bands of palette indices 10/20/30/40 with colours
    // 10=(0,100,0), 20=(255,200,0), 30=(0,0,255), 40=(255,0,255).
    const top = await decodeCogTile(url, fetcher, meta, 0, 0);
    expect(Array.from(top.rgba.subarray(0, 4))).toEqual([0, 100, 0, 255]); // (0,0) class 10
    const pxMid = (200 * 256 + 10) * 4; // (10,200) class 20
    expect(Array.from(top.rgba.subarray(pxMid, pxMid + 4))).toEqual([255, 200, 0, 255]);
    const bottom = await decodeCogTile(url, fetcher, meta, 0, 256);
    expect(Array.from(bottom.rgba.subarray(0, 4))).toEqual([0, 0, 255, 255]); // (0,256) class 30
    const pxBot = (200 * 256 + 10) * 4; // (10,456) class 40
    expect(Array.from(bottom.rgba.subarray(pxBot, pxBot + 4))).toEqual([255, 0, 255, 255]);
  });

  it('fetches tag arrays located beyond the first 8 KiB window on demand', async () => {
    // Crafted minimal TIFF: the (external) TileOffsets/TileByteCounts arrays
    // and georeferencing tags live at offsets >= 10000, outside the initial
    // 8 KiB header window — the layout of large public COGs such as the
    // 36000x36000 ESA WorldCover files, which previously crashed the parser.
    const bytes = new ArrayBuffer(13000);
    const view = new DataView(bytes);
    view.setUint16(0, 0x4949, true); // "II" little-endian
    view.setUint16(2, 42, true); // TIFF magic
    view.setUint32(4, 16, true); // first IFD offset
    // [tag, type, count, value-or-offset]; types: 3=SHORT, 4=LONG, 12=DOUBLE.
    const entries: [number, number, number, number][] = [
      [256, 4, 1, 512], // ImageWidth
      [257, 4, 1, 512], // ImageLength
      [258, 3, 1, 8], // BitsPerSample (inline)
      [259, 4, 1, 8], // Compression = DEFLATE (inline)
      [262, 4, 1, 3], // Photometric = Palette (inline)
      [277, 3, 1, 1], // SamplesPerPixel (inline)
      [284, 3, 1, 1], // PlanarConfiguration (inline)
      [317, 3, 1, 1], // Predictor (inline)
      [322, 3, 1, 256], // TileWidth (inline)
      [323, 3, 1, 256], // TileLength (inline)
      [324, 4, 4, 10000], // TileOffsets -> external array at 10000
      [325, 4, 4, 10064], // TileByteCounts -> external array at 10064
      [339, 3, 1, 1], // SampleFormat (inline)
      [33550, 12, 3, 10100], // ModelPixelScale -> external doubles at 10100
      [33922, 12, 6, 10200], // ModelTiepoint -> external doubles at 10200
    ];
    view.setUint16(16, entries.length, true);
    entries.forEach(([tag, type, count, valueField], i) => {
      const o = 16 + 2 + i * 12;
      view.setUint16(o, tag, true);
      view.setUint16(o + 2, type, true);
      view.setUint32(o + 4, count, true);
      view.setUint32(o + 8, valueField, true);
    });
    view.setUint32(16 + 2 + entries.length * 12, 0, true); // no overview IFD
    [11000, 11500, 12000, 12500].forEach((v, i) => view.setUint32(10000 + i * 4, v, true));
    [10, 20, 30, 40].forEach((v, i) => view.setUint32(10064 + i * 4, v, true));
    view.setFloat64(10100, 0.001, true);
    view.setFloat64(10108, 0.001, true);
    view.setFloat64(10116, 0, true);
    [0, 0, 0, 2, 48, 0].forEach((v, i) => view.setFloat64(10200 + i * 8, v, true));

    const fetchedRanges: [number, number][] = [];
    const fakeFetcher = {
      fetchRange: async (_url: string, start: bigint, end: bigint) => {
        fetchedRanges.push([Number(start), Number(end)]);
        return { data: bytes.slice(Number(start), Number(end) + 1), status: 206 };
      },
    } as unknown as RangeFetcher;

    const meta = await readCogMetadata('http://fake.example/crafted.tif', fakeFetcher);
    expect(meta.width).toBe(512);
    expect(meta.tileOffsets).toEqual([11000, 11500, 12000, 12500]);
    expect(meta.tileByteCounts).toEqual([10, 20, 30, 40]);
    expect(meta.pixelScale).toEqual({ x: 0.001, y: 0.001, z: 0 });
    expect(meta.origin).toEqual({ lon: 2, lat: 48 });
    // The external arrays must have been fetched with dedicated Range
    // requests beyond the initial 8 KiB window.
    expect(fetchedRanges.some(([start]) => start >= 10000)).toBe(true);
  });

  it('decodes 16-bit RGB COGs (predictor 2, full-range stretch by default)', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_imagery16.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    expect(meta.bitsPerSample).toEqual([16, 16, 16]);
    expect(meta.samplesPerPixel).toBe(3);
    // Fixture planes: R = x*257, G = y*257, B = 32768.
    // Default stretch 65535: (10,20) -> R=2570->10, G=5140->20, B=32768->128.
    const tile = await decodeCogTile(url, fetcher, meta, 0, 0);
    const px = (20 * 256 + 10) * 4;
    expect(Array.from(tile.rgba.subarray(px, px + 4))).toEqual([10, 20, 128, 255]);
    const corner = (255 * 256 + 255) * 4;
    expect(Array.from(tile.rgba.subarray(corner, corner + 4))).toEqual([255, 255, 128, 255]);
    // Raw samples keep full 16-bit precision.
    const raw = await decodeCogTileSamples(url, fetcher, meta, 0, 0);
    expect(raw.data).toBeInstanceOf(Uint16Array);
    const rawData = raw.data as Uint16Array;
    expect(rawData[(20 * 256 + 10) * 3]).toBe(2570);
    expect(rawData[(20 * 256 + 10) * 3 + 1]).toBe(5140);
    // Explicit stretch ceiling applies to the RGBA conversion.
    const stretched = await decodeCogTile(url, fetcher, meta, 0, 0, undefined, {
      uint16StretchMax: 5140,
    });
    expect(stretched.rgba[px]).toBe(128); // 2570/5140*255 = 127.5 -> 128
    expect(stretched.rgba[px + 1]).toBe(255);
  });

  it('parses UTM GeoKeys and decodes uint16 single-band (Sentinel-2-shaped) COGs', async () => {
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_s2_red.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    expect(meta.bitsPerSample).toEqual([16]);
    expect(meta.samplesPerPixel).toBe(1);
    expect(meta.crs?.kind).toBe('transverse-mercator');
    expect(meta.crs?.epsg).toBe(32631);
    expect(meta.crs?.centralMeridianDeg).toBe(3);
    // Native (metres) georeferencing, EPSG:32631 origin of the fixture.
    expect(meta.origin).toEqual({ lon: 450000, lat: 5410000 });
    expect(meta.pixelScale).toEqual({ x: 10, y: 10, z: 0 });
    expect(meta.noDataValue).toBe(0);

    const raw = await decodeCogTileSamples(url, fetcher, meta, 0, 0);
    expect(raw.data).toBeInstanceOf(Uint16Array);
    const data = raw.data as Uint16Array;
    // Fixture formula: red = 500 + x + 2y (predictor 2 must undo exactly).
    expect(data[20 * 256 + 10]).toBe(550);
    expect(data[0]).toBe(500);
    // Nodata patch rows/cols 100-110 is stored as 0.
    expect(data[105 * 256 + 105]).toBe(0);
  });

  it('composes Sentinel-2-shaped bands into RGBA bytes with stretch and nodata transparency', async () => {
    const fetcher = new RangeFetcher();
    const files = [
      `${baseUrl}/test_s2_red.cog.tif`,
      `${baseUrl}/test_s2_green.cog.tif`,
      `${baseUrl}/test_s2_blue.cog.tif`,
    ];
    const metas = await Promise.all(files.map((u) => readCogMetadata(u, fetcher)));
    const sources = files.map((url, i) =>
      prepareRasterSource({ url, metadata: metas[i]! }),
    );
    const cache = new CogTileSampleCache(fetcher);
    const bbox = { minX: 450000, minY: 5404880, maxX: 455120, maxY: 5410000 };
    await Promise.all(sources.map((s) => loadSourceTiles(cache, s, bbox)));

    // Centre of pixel (200,200): native (450000+2005, 5410000-2005).
    // Fixture values: R=1100, G=2100, B=2800 -> stretch 3000 -> 94/179/238.
    const centre = new Float32Array([450000 + 2005, 5410000 - 2005]);
    const rgba = composeRasterTile({
      sources,
      mode: 'bands',
      nativeCoords: centre,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 3000,
    });
    expect(Array.from(rgba)).toEqual([94, 179, 238, 255]);

    // Centre of the nodata patch pixel (105,105) renders transparent.
    const nodata = new Float32Array([450000 + 1055, 5410000 - 1055]);
    const rgbaNodata = composeRasterTile({
      sources,
      mode: 'bands',
      nativeCoords: nodata,
      outputWidth: 1,
      outputHeight: 1,
      uint16StretchMax: 3000,
    });
    expect(Array.from(rgbaNodata)).toEqual([0, 0, 0, 0]);
  });

  it('CogImageryProvider bands mode reads UTM metadata and sets a lon/lat rectangle', async () => {
    // Minimal Cesium stub: the provider only needs these three members for
    // construction/init (requestImage needs real browser APIs and is
    // exercised manually in the demo instead).
    class FakeTilingScheme {
      readonly rectangle = {
        west: -Math.PI,
        south: -1.4849,
        east: Math.PI,
        north: 1.4849,
      };
      tileXYToRectangle(): { west: number; south: number; east: number; north: number } {
        return this.rectangle;
      }
    }
    const rad2deg = 180 / Math.PI;
    const fakeCesium = {
      WebMercatorTilingScheme: FakeTilingScheme,
      Rectangle: {
        fromDegrees: (west: number, south: number, east: number, north: number) => ({
          west: (west * Math.PI) / 180,
          south: (south * Math.PI) / 180,
          east: (east * Math.PI) / 180,
          north: (north * Math.PI) / 180,
        }),
      },
      Event: class {
        addEventListener(): void {}
      },
    } as unknown as typeof import('cesium');
    const provider = new CogImageryProvider({
      redUrl: `${baseUrl}/test_s2_red.cog.tif`,
      greenUrl: `${baseUrl}/test_s2_green.cog.tif`,
      blueUrl: `${baseUrl}/test_s2_blue.cog.tif`,
      uint16StretchMax: 3000,
      cesium: fakeCesium as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
    });
    await provider.readyPromise;
    expect(provider.ready).toBe(true);
    expect(provider.mode).toBe('bands');
    expect(provider.uint16StretchMax).toBe(3000);

    // The Cesium rectangle (radians) must equal the UTM footprint converted
    // to lon/lat by the core projection helpers.
    const redMeta = await readCogMetadata(`${baseUrl}/test_s2_red.cog.tif`, new RangeFetcher());
    const bounds = getCogLonLatBounds(redMeta);
    expect(bounds).toBeDefined();
    expect(provider.rectangle.west * rad2deg).toBeCloseTo(bounds!.west, 6);
    expect(provider.rectangle.east * rad2deg).toBeCloseTo(bounds!.east, 6);
    expect(provider.rectangle.south * rad2deg).toBeCloseTo(bounds!.south, 6);
    expect(provider.rectangle.north * rad2deg).toBeCloseTo(bounds!.north, 6);
    // Sanity: the fixture footprint sits near Paris (GDAL/PROJ: lon
    // 2.319-2.389, lat 48.795-48.841 for this UTM rectangle).
    expect(bounds!.west).toBeGreaterThan(2.3);
    expect(bounds!.east).toBeLessThan(2.4);
    expect(bounds!.south).toBeGreaterThan(48.77);
    expect(bounds!.north).toBeLessThan(48.87);
  });

  it('CogImageryProvider insets the rectangle off exact tile-boundary edges (equator crash regression)', async () => {
    // Regression: test_webp.tif spans lon 0..64 / lat 0..64. A provider
    // rectangle with south exactly 0 crashed Cesium while rendering
    // ("reading 'west'" in rectangleToNativeRectangle): for the terrain
    // tile south of the equator, ImageryLayer clamps to a degenerate
    // zero-height rectangle and Rectangle.intersection returns undefined.
    // The exposed rectangle must therefore sit strictly inside the COG
    // bounds (by ~1e-7 degrees per edge).
    class FakeTilingScheme {
      readonly rectangle = { west: -Math.PI, south: -1.4849, east: Math.PI, north: 1.4849 };
      tileXYToRectangle(): { west: number; south: number; east: number; north: number } {
        return this.rectangle;
      }
    }
    const rad2deg = 180 / Math.PI;
    const fakeCesium = {
      WebMercatorTilingScheme: FakeTilingScheme,
      Rectangle: {
        fromDegrees: (west: number, south: number, east: number, north: number) => ({
          west: (west * Math.PI) / 180,
          south: (south * Math.PI) / 180,
          east: (east * Math.PI) / 180,
          north: (north * Math.PI) / 180,
        }),
      },
      Event: class {
        addEventListener(): void {}
      },
    } as unknown as typeof import('cesium');
    const provider = new CogImageryProvider({
      url: `${baseUrl}/test_webp.tif`,
      cesium: fakeCesium as unknown as typeof import('cesium'),
      rangeFetcher: new RangeFetcher(),
    });
    await provider.readyPromise;
    expect(provider.rectangle.south * rad2deg).toBeGreaterThan(0);
    expect(provider.rectangle.west * rad2deg).toBeGreaterThan(0);
    expect(provider.rectangle.north * rad2deg).toBeLessThan(64);
    expect(provider.rectangle.east * rad2deg).toBeLessThan(64);
    // …but only by the negligible epsilon, not by a visible margin.
    expect(provider.rectangle.south * rad2deg).toBeLessThan(1e-6);
    expect(provider.rectangle.west * rad2deg).toBeLessThan(1e-6);
    expect(64 - provider.rectangle.north * rad2deg).toBeLessThan(1e-6);
    expect(64 - provider.rectangle.east * rad2deg).toBeLessThan(1e-6);
  });

  it('rejects Float32 decoding for multi-band imagery COGs', async () => {
    // decodeCogTileFloat32 now accepts any numeric single-band layout
    // (ints/floats), so the remaining hard rejection is multi-band input.
    const fetcher = new RangeFetcher();
    const url = `${baseUrl}/test_imagery.cog.tif`;
    const meta = await readCogMetadata(url, fetcher);
    await expect(decodeCogTileFloat32(url, fetcher, meta, 0, 0)).rejects.toThrow(/single-band/);
  });
});
