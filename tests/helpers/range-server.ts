/**
 * Minimal HTTP Range server for the COG fixtures in `examples/COG/`,
 * shared by the newer test files (older files define their own servers).
 * Serves 206 Partial Content with `Accept-Ranges`/`ETag`/`Content-Range`,
 * exactly what `RangeFetcher` requires.
 */
import { createReadStream, statSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { join } from 'node:path';

export interface CogRangeServer {
  /** Base URL, e.g. `http://127.0.0.1:51234` (append `/test_….tif`). */
  baseUrl: string;
  /** Close the server. */
  close: () => Promise<void>;
}

/** Start the fixture server on an ephemeral port. */
export async function startCogRangeServer(): Promise<CogRangeServer> {
  const cogDir = join(process.cwd(), 'examples/COG');
  const server: Server = createServer((req, res) => {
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
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', `"${st.size}-${st.mtimeMs}"`);
    const rangeHeader = req.headers.range;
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
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
