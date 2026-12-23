// The data server of examples/texture-streaming-experiment: files of one folder, with Range requests, a link of a
// given speed shared by every request, a latency per request and two faults.
//
//   node test/examples/texture-streaming-server.ts --dir <dir> [--port 4401] [--mbit 100] [--latency 30]
//
// --mbit 0 sends at once. A request's query can carry faults: ?corrupt=<offset> flips the byte at that file offset,
// ?missing=<start>-<end> answers any range that touches those bytes short, and cuts a whole download there.

import { createServer, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

const TICK_MS = 5;

export interface DataServer {
  readonly port: number;
  close(): void;
}

export async function startDataServer(dir: string, port: number, mbit: number, latencyMs: number): Promise<DataServer> {
  const files = new Map<string, Buffer>();
  const sending: { res: ServerResponse; body: Buffer; at: number; cut: boolean }[] = [];
  // One link for all: each tick, its bytes are shared between the responses in flight.
  let last = performance.now(), credit = 0;
  const pump = setInterval(() => {
    const now = performance.now();
    credit += (now - last) * mbit * 125;
    last = now;
    if (sending.length === 0) { credit = 0; return; }
    const share = Math.floor(credit / sending.length);
    for (let i = sending.length - 1; i >= 0; i--) {
      const s = sending[i];
      const n = Math.min(share, s.body.length - s.at);
      if (n > 0) s.res.write(s.body.subarray(s.at, s.at += n));
      credit -= n;
      if (s.at === s.body.length || s.res.destroyed) {
        sending.splice(i, 1);
        if (s.cut) s.res.destroy(); else s.res.end();
      }
    }
  }, TICK_MS);

  const server: Server = createServer((req, res) => {
    void (async () => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
      const url = new URL(req.url ?? '/', 'http://x');
      const name = basename(url.pathname);
      let file = files.get(name);
      if (file === undefined) {
        try { file = await readFile(join(dir, name)); } catch { res.writeHead(404).end(); return; }
        files.set(name, file);
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0, end = range ? Math.min(Number(range[2]) + 1, file.length) : file.length;
      let body = file.subarray(start, end), cut = false, sent = end - start;
      const missing = url.searchParams.get('missing')?.split('-').map(Number);
      if (missing !== undefined && start < missing[1] && end > missing[0]) {
        body = file.subarray(start, Math.max(start, missing[0]));
        // A range is answered short, which the reader notices without the browser logging an error.
        if (range) sent = body.length;
        else cut = true;
      }
      const corrupt = url.searchParams.get('corrupt');
      if (corrupt !== null && Number(corrupt) >= start && Number(corrupt) < start + body.length) {
        body = Buffer.from(body);
        body[Number(corrupt) - start] ^= 0xff;
      }
      await new Promise((done) => setTimeout(done, latencyMs));
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': sent,
        ...(range ? { 'Content-Range': `bytes ${start}-${end - 1}/${file.length}` } : {}),
      });
      if (mbit === 0) { if (cut) res.write(body, () => res.destroy()); else res.end(body); return; }
      sending.push({ res, body, at: 0, cut });
    })();
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  const address = server.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : port,
    close() { clearInterval(pump); server.closeAllConnections(); server.close(); },
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: 'string' }, port: { type: 'string', default: '4401' }, mbit: { type: 'string', default: '100' }, latency: { type: 'string', default: '30' } } });
  if (values.dir === undefined) throw new Error('--dir <dir> is required');
  const server = await startDataServer(values.dir, Number(values.port), Number(values.mbit), Number(values.latency));
  console.log(`data on http://127.0.0.1:${server.port}/ at ${values.mbit} Mbit/s, ${values.latency} ms`);
}
