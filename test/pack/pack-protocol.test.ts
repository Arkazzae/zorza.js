// The pack workers' protocol (src/pack/protocol.ts) under hostile messages, on each side. A pack worker (worker.ts,
// served here over a MessageChannel in this thread) answers a request it cannot take with a PackError and serves the
// next one; the client (workers.ts, on a scripted port) fails a port whose reply does not answer its request as the
// protocol says, before it keeps or sizes anything by it.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { PackError } from '../../src/asset/pack-format.ts';
import { buildPack } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { bandRows, PACK_PROTOCOL } from '../../src/pack/protocol.ts';
import { servePack, type PackWorkerScope } from '../../src/pack/worker.ts';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';
import { textureGlb } from './texture-glb.ts';

const GLB = textureGlb();
type Reply = Record<string, unknown>;

/** A pack worker on a MessageChannel: `ask` posts a request and gives the replies up to its last. */
function worker(t: TestContext): { ask(message: unknown, until?: string[], transfer?: ArrayBuffer[]): Promise<Reply[]> } {
  const { port1, port2 } = new MessageChannel();
  servePack(port2 as unknown as PackWorkerScope);
  const replies: Reply[] = [];
  let wake: (() => void) | null = null;
  port1.on('message', (data: Reply) => { replies.push(data); wake?.(); });
  t.after(() => { port1.close(); port2.close(); });
  return {
    async ask(message, until = ['blocks', 'result', 'error'], transfer = []) {
      port1.postMessage(message, transfer);
      const out: Reply[] = [];
      for (;;) {
        while (replies.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        const reply = replies.shift()!;
        out.push(reply);
        if (until.includes(reply.type as string)) return out;
      }
    },
  };
}

const request = (type: string, id: number, fields: Record<string, unknown> = {}): Record<string, unknown> => ({ zorzaPack: PACK_PROTOCOL, type, id, ...fields });
const encode = (id: number, fields: Record<string, unknown> = {}): Record<string, unknown> =>
  request('encode', id, { format: 'bc7-rgba-unorm', width: 4, height: 4, channels: 'rgba', rgba: new Uint8Array(64), ...fields });

/** The refusal `replies` end with: a PackError of the worker, for request `id`. */
function refused(replies: Reply[], id: number, message: RegExp): void {
  const last = replies.at(-1)!;
  assert.equal(last.type, 'error', JSON.stringify(last));
  assert.equal(last.id, id);
  assert.equal(last.kind, 'pack');
  assert.match(last.message as string, message);
}

test('a pack worker refuses a request it cannot take with a PackError, and answers the next one', async (t) => {
  const w = worker(t);
  refused(await w.ask({ zorzaPack: PACK_PROTOCOL + 1, type: 'encode', id: 1 }), 1, /another protocol version/);
  refused(await w.ask(null), -1, /another protocol version/);
  refused(await w.ask(request('nothing', 2)), 2, /does not know/);
  for (const [k, fields] of [
    { rgba: new Uint8Array(60) }, { rgba: [0, 0, 0] }, { format: 'bc9-rgba-unorm' }, { format: '__proto__' }, { format: 'constructor' },
    { width: 0 }, { width: 1.5 }, { width: 16_385, rgba: new Uint8Array(16_385 * 4 * 4) }, { height: -4 }, { channels: 'rgb' },
  ].entries()) {
    refused(await w.ask(encode(10 + k, fields)), 10 + k, /texels do not match its size/);
  }
  const [ok] = await w.ask(encode(30));
  assert.equal(ok.type, 'blocks');
  assert.equal((ok.blocks as Uint8Array).byteLength, 16);
  refused(await w.ask(request('redo', 31, { build: 1, band: 0 })), 31, /holds no such build/);
  refused(await w.ask(request('build', 32, { inputs: [], options: {}, bandTexels: 0 })), 32, /cannot read/);
  refused(await w.ask(request('build', 33, { inputs: 'x', options: {}, bandTexels: 64 })), 33, /cannot read/);
});

test('a pack worker refuses a redo or finish that does not fit the build it holds, and the build ends with it', async (t) => {
  const w = worker(t);
  let id = 100;
  /** A build of the texture GLB in BC: its jobs messages, and the bands' blocks encoded on this worker. */
  const build = async (): Promise<{ build: number; blocks: Uint8Array[] }> => {
    const build = id++;
    const replies = await w.ask(request('build', build, { inputs: [{ file: 'm.glb', bytes: GLB }], options: { compress: ['bc'] }, bandTexels: 4096 }), ['prepared', 'error']);
    assert.equal(replies.at(-1)!.type, 'prepared');
    const blocks: Uint8Array[] = [];
    for (const jobs of replies.slice(0, -1)) {
      for (const job of jobs.jobs as { format: string; width: number; height: number; channels: string; bands: Uint8Array[] }[]) {
        const rows = bandRows(job.format as 'bc7-rgba-unorm', job.width, 4096);
        for (const [b, rgba] of job.bands.entries()) {
          const [reply] = await w.ask(encode(id++, { format: job.format, width: job.width, height: Math.min(rows, job.height - b * rows), channels: job.channels, rgba }));
          blocks.push(reply.blocks as Uint8Array);
        }
      }
    }
    return { build, blocks };
  };

  let b = await build();
  for (const band of [-1, 1.5, b.blocks.length, '0']) {
    refused(await w.ask(request('redo', id, { build: b.build, band })), id++, /did not cut/);
    // The refusal ended the build.
    refused(await w.ask(request('finish', id, { build: b.build, blocks: b.blocks })), id++, /holds no such build/);
    b = await build();
  }
  refused(await w.ask(request('finish', id, { build: b.build + 1, blocks: b.blocks })), id++, /holds no such build/);
  for (const blocks of [b.blocks.slice(1), [...b.blocks, new Uint8Array(16)], [b.blocks[0].subarray(1), ...b.blocks.slice(1)], 'blocks']) {
    b = await build();
    refused(await w.ask(request('finish', id, { build: b.build, blocks })), id++, /blocks of another build/);
  }
  // A redo it can take, then a finish: buildPack's pack. Then the build is over.
  b = await build();
  const [redone] = await w.ask(request('redo', id++, { build: b.build, band: 3 }));
  assert.deepEqual(redone.blocks, b.blocks[3]);
  const [result] = await w.ask(request('finish', id++, { build: b.build, blocks: b.blocks }));
  assert.equal(result.type, 'result');
  assert.ok(Buffer.from(result.bytes as Uint8Array).equals(Buffer.from(buildPack([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }).bytes)));
  refused(await w.ask(request('finish', id, { build: b.build, blocks: b.blocks })), id++, /holds no such build/);
});

/** A port whose replies the test writes. */
class ScriptedPort implements PackWorkerPort {
  readonly sent: Record<string, unknown>[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  postMessage(message: unknown): void { this.sent.push(message as Record<string, unknown>); }
  addEventListener(type: string, listener: (event: never) => void): void {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: never) => void): void { this.#listeners.get(type)?.delete(listener); }
  reply(data: unknown): void { for (const listener of this.#listeners.get('message') ?? []) (listener as (event: { data: unknown }) => void)({ data }); }
  get listening(): boolean { return (this.#listeners.get('message')?.size ?? 0) > 0; }
  last(type: string): Record<string, unknown> { return this.sent.findLast((m) => m.type === type)!; }
}

/** A pool on one scripted port, with a build of `bytes` asked for: the port's first request is that build. */
function scripted(bytes = GLB): { port: ScriptedPort; failed: Error[]; build: Promise<unknown>; id: number } {
  const port = new ScriptedPort(), failed: Error[] = [];
  const packer = createPackWorkers([port], { onWorkerError: (_index, error) => failed.push(error) });
  const build = packer.build([{ file: 'm.glb', bytes }], { compress: ['bc'] });
  build.catch(() => { /* Read by the test. */ });
  return { port, failed, build, id: port.last('build').id as number };
}

/** A BC7 4 × 4 level of a jobs message, its one band `band`. */
const job = (band: Uint8Array = new Uint8Array(64), fields: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ format: 'bc7-rgba-unorm', width: 4, height: 4, channels: 'rgba', bands: [band], ...fields });
const jobs = (id: number, texture: number, list: unknown): Record<string, unknown> => request('jobs', id, { texture, jobs: list });

/** The refusal of `build`, within a second: a build the client did not end would wait forever. */
function refusalOf(build: Promise<unknown>): Promise<Error> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the build was not ended')), 1000); });
  return Promise.race([build.then(() => assert.fail('built'), (e: unknown) => e as Error), late]).finally(() => clearTimeout(timer));
}

async function lost(s: ReturnType<typeof scripted>, reason: RegExp): Promise<void> {
  const e = await refusalOf(s.build);
  assert.ok(e instanceof PackError && !(e instanceof GlbError), String(e));
  assert.match(e.message, /^pack workers lost the worker that held the build: pack worker 0 /);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.failed.length, 1);
  assert.match(s.failed[0].message, reason);
  assert.equal(s.port.listening, false, 'the failed port is let go');
  assert.equal(s.port.sent.at(-1)!.type, 'close');
}

test('the client fails a builder whose jobs, prepared, result or error message does not answer its build', async () => {
  const shared = new Uint8Array(64);
  const cases: [string, (s: ReturnType<typeof scripted>) => unknown][] = [
    ['another texture', (s) => jobs(s.id, 1, [job()])],
    ['jobs that are no array', (s) => jobs(s.id, 0, { length: 1 })],
    ['more jobs than a texture has', (s) => jobs(s.id, 0, Array.from({ length: 136 }, () => job()))],
    ['a format that is a property of every object', (s) => jobs(s.id, 0, [job(undefined, { format: '__proto__' })])],
    ['a side past what the packer decodes', (s) => jobs(s.id, 0, [job(new Uint8Array(4 * 16_385 * 4), { width: 16_385 })])],
    ['a band one texel short', (s) => jobs(s.id, 0, [job(new Uint8Array(60))])],
    ['a band that is part of a larger buffer', (s) => jobs(s.id, 0, [job(new Uint8Array(128).subarray(64))])],
    ['a band that is no Uint8Array', (s) => jobs(s.id, 0, [job(new Uint16Array(32) as never)])],
    ['two bands on one buffer', (s) => jobs(s.id, 0, [job(shared), job(shared)])],
    ['more bands than the level cuts into', (s) => jobs(s.id, 0, [{ ...job(), bands: [new Uint8Array(64), new Uint8Array(64)] }])],
    ['a prepared count that is not the textures sent', (s) => request('prepared', s.id, { textures: 1 })],
    ['a result for a build request', (s) => request('result', s.id, { bytes: new Uint8Array(1), toc: {}, stats: {}, warnings: [] })],
    ['an error whose message is no string', (s) => request('error', s.id, { kind: 'glb', message: 7 })],
    ['an error of no kind', (s) => request('error', s.id, { kind: 'fatal', message: 'x' })],
    ['a reply to another request', (s) => request('prepared', s.id + 1, { textures: 0 })],
    ['a reply of another protocol', (s) => ({ ...request('prepared', s.id, { textures: 0 }), zorzaPack: PACK_PROTOCOL + 1 })],
    ['a reply that is no object', () => 'prepared'],
  ];
  for (const [name, reply] of cases) {
    const s = scripted();
    s.port.reply(reply(s));
    await lost(s, /sent a malformed reply$/).catch((e: Error) => assert.fail(`${name}: ${e.message}`));
  }
});

test('the client fails a builder whose texture messages pass the bound of the inputs, however small each is', async () => {
  // Each image is an entry of the GLB's JSON: a 40-byte input has at most 22 textures.
  const s = scripted(new Uint8Array(40));
  for (let k = 0; k < 23 && !s.port.sent.some((m) => m.type === 'close'); k++) s.port.reply(jobs(s.id, k, []));
  await lost(s, /sent a malformed reply$/);
  const t = scripted(new Uint8Array(40));
  t.port.reply(request('error', t.id, { kind: 'glb', message: 'x.glb: not a GLB' }));
  const e = await refusalOf(t.build);
  assert.ok(e instanceof GlbError);
  assert.equal(e.message, 'x.glb: not a GLB');
  assert.equal(t.failed.length, 0);
});

test('the client sizes a band\'s blocks by its job, sends every band once, and keeps nothing of a reply it does not take', async () => {
  const s = scripted();
  s.port.reply(jobs(s.id, 0, [job(), job(undefined, { format: 'etc2-rgb8unorm' })]));
  s.port.reply(request('prepared', s.id, { textures: 1 }));
  const first = s.port.last('encode');
  assert.equal(first.format, 'bc7-rgba-unorm');
  s.port.reply(request('blocks', first.id as number, { blocks: new Uint8Array(16) }));
  const second = s.port.last('encode');
  assert.equal(second.format, 'etc2-rgb8unorm');
  // An ETC2 RGB 4 × 4 band is 8 bytes of blocks; 16 is the reply's length, not the job's.
  s.port.reply(request('blocks', second.id as number, { blocks: new Uint8Array(16) }));
  await lost(s, /sent a malformed reply$/);
  assert.equal(s.port.sent.filter((m) => m.type === 'encode').length, 2);

  const ok = scripted();
  ok.port.reply(jobs(ok.id, 0, [job()]));
  ok.port.reply(request('prepared', ok.id, { textures: 1 }));
  ok.port.reply(request('blocks', ok.port.last('encode').id as number, { blocks: new Uint8Array(16).fill(7) }));
  const finish = ok.port.last('finish');
  assert.deepEqual(finish.blocks, [new Uint8Array(16).fill(7)]);
  // A reply nothing asked for fails the port, even between requests.
  const bytes = new Uint8Array(5);
  ok.port.reply(request('result', finish.id as number, { bytes, toc: {}, stats: {}, warnings: ['w'] }));
  assert.deepEqual(await ok.build, { bytes, toc: {}, stats: {}, warnings: ['w'] });
  ok.port.reply(request('blocks', 999, { blocks: new Uint8Array(16) }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ok.failed.length, 1);
  assert.match(ok.failed[0].message, /^pack worker 0 sent a malformed reply$/);
});
