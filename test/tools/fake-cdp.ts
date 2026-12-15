// A stand-in for a Chrome that listens for remote debugging: GET /json/version and a browser WebSocket that answers
// DevTools commands through a handler. The WebSocket side is a minimal RFC 6455 server (Node has a client only):
// masked client frames with 7-, 16- and 64-bit lengths, unmasked text frames back, ping and close.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';

export interface CdpCommand { id: number; method: string; params: Record<string, any>; sessionId?: string }

export interface Peer {
  /** Sends an event on this connection. */
  emit(method: string, params?: Record<string, unknown>, sessionId?: string): void;
}

/** A reply's result, `{ error }` for a protocol error, or a promise that never settles to leave the command pending. */
export type Handler = (command: CdpCommand, peer: Peer) => Record<string, unknown> | { error: string } | undefined
  | Promise<Record<string, unknown> | { error: string } | undefined>;

export interface FakeCdp {
  port: number;
  /** Every command received, in order. */
  received: CdpCommand[];
  /** Connections opened, and how many are still open. */
  connections: { opened: number; open: number };
  close(): Promise<void>;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
  return Buffer.concat([head, payload]);
}

/** `version`: the /json/version body (null: answer 404); its webSocketDebuggerUrl names `host` (default localhost). */
export async function startFakeCdp(handler: Handler, options: { version?: Record<string, unknown> | null; host?: string } = {}): Promise<FakeCdp> {
  const received: CdpCommand[] = [];
  const connections = { opened: 0, open: 0 };
  const sockets = new Set<Socket>();
  let port = 0;
  const server: Server = createServer((req, res) => {
    if (req.url === '/json/version' && options.version !== null) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(options.version ?? {
        Browser: 'Chrome/131.0.6778.39', 'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://${options.host ?? 'localhost'}:9222/devtools/browser/fake-id`,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket: Socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    connections.opened++;
    connections.open++;
    let closed = false;
    const done = (): void => { if (!closed) { closed = true; connections.open--; sockets.delete(socket); } };
    socket.on('close', done);
    socket.on('error', done);
    const send = (value: unknown): void => { if (!socket.destroyed) socket.write(frame(1, Buffer.from(JSON.stringify(value)))); };
    const peer: Peer = { emit: (method, params = {}, sessionId) => send({ method, params, ...(sessionId ? { sessionId } : {}) }) };
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0] & 15, masked = (buffer[1] & 128) !== 0;
        let length = buffer[1] & 127, offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        if (masked) offset += 4;
        if (buffer.length < offset + length) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        buffer = buffer.subarray(offset + length);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        if (opcode === 8) { socket.end(frame(8, Buffer.alloc(0))); done(); return; }
        if (opcode === 9) { socket.write(frame(10, payload)); continue; }
        if (opcode !== 1) continue;
        const command = JSON.parse(payload.toString('utf8')) as CdpCommand;
        command.params ??= {};
        received.push(command);
        void Promise.resolve(handler(command, peer)).then(reply => {
          if (reply && 'error' in reply && typeof reply.error === 'string') send({ id: command.id, error: { message: reply.error } });
          else send({ id: command.id, result: reply ?? {} });
        });
      }
    });
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', () => ok()));
  port = (server.address() as { port: number }).port;
  return {
    port, received, connections,
    close: () => new Promise<void>(ok => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      server.close(() => ok());
    }),
  };
}

/** Writes an executable `adb` into `dir` that logs each call and answers from a scenario of rules. */
export const ADB_SHIM = `#!/usr/bin/env node
// Test stand-in for adb. ADB_SHIM_SCENARIO names a JSON file of rules { match, after?, before?, stdout?, stderr?, code? }:
// the first rule whose regular expression matches the arguments (joined by spaces) answers, provided some earlier
// call matched \`after\` and none matched \`before\`. Every call is appended to ADB_SHIM_LOG.
const fs = require('node:fs');
const scenario = JSON.parse(fs.readFileSync(process.env.ADB_SHIM_SCENARIO, 'utf8'));
const log = process.env.ADB_SHIM_LOG;
const line = process.argv.slice(2).join(' ');
const prior = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean) : [];
fs.appendFileSync(log, line + '\\n');
for (const rule of scenario.rules) {
  if (!new RegExp(rule.match).test(line)) continue;
  if (rule.after && !prior.some(p => new RegExp(rule.after).test(p))) continue;
  if (rule.before && prior.some(p => new RegExp(rule.before).test(p))) continue;
  if (rule.stdout) process.stdout.write(rule.stdout);
  if (rule.stderr) process.stderr.write(rule.stderr);
  process.exit(rule.code ?? 0);
}
process.stderr.write('adb shim: no rule for ' + line + '\\n');
process.exit(1);
`;
