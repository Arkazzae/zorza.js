// The benchmark's HTTP server: bench/.out at /, bench/.data at /data/, bench/.models at /models/ and the named engine
// trees under /trees/, cross-origin isolated, no caching.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { benchTreeRequest } from '../bench/trees.ts';
import { DATA, engineTrees, MODELS, OUT } from './suite-paths.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png',
  '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream', '.wasm': 'application/wasm', '.css': 'text/css',
};

/** `out` is the folder served at /: bench/.out, or a temporary build. */
export async function startBenchServer(out = OUT): Promise<{ port: number; close(): Promise<void>; bytes(): number }> {
  let bytes = 0;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { path = url.pathname; }
    const tree = path.startsWith('/trees/') ? benchTreeRequest(path, engineTrees, out) : undefined;
    if (tree === null) { res.writeHead(404); res.end(); return; }
    const [root, rel] = tree ? [tree.root, tree.path]
      : path.startsWith('/data/') ? [DATA, path.slice(6)] : path.startsWith('/models/') ? [MODELS, path.slice(8)] : [out, path.slice(1)];
    const file = resolve(root, rel);
    const info = file.startsWith(root + sep) ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) { res.writeHead(path === '/favicon.ico' ? 204 : 404); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': String(info.size),
      'Cache-Control': 'no-store', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    bytes += info.size;
    createReadStream(file).pipe(res);
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', () => ok()));
  return {
    port: (server.address() as { port: number }).port,
    bytes: () => bytes,
    close: () => new Promise<void>(ok => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}
