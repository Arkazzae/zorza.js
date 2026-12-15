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
import { TEXTURE_BLOCK_FORMATS } from '../../src/asset/texture-variant-formats.ts';
import { BLOCK_FORMAT_INFO } from '../../src/asset/texture-variant-formats.ts';
import {
  BATCH_OVERHEAD_BYTES, bandBlockBytes, bandCount, bandRows, DEFAULT_BAND_TEXELS, MIN_BATCH_TEXELS, PACK_PROTOCOL, shapeWords, SHAPE_WORDS,
} from '../../src/pack/protocol.ts';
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
type BandList = readonly (readonly [string, number, number, ('rgba' | 'rg')?])[];
/** The shapes of `bands`, format by name, as a batch carries them. */
const words = (bands: BandList): Uint32Array<ArrayBuffer> =>
  shapeWords(bands.map(([format, width, height, channels = 'rgba']) => ({ format: format as 'bc7-rgba-unorm', width, height, channels })));
/** One band's shape words as given, whatever they say. */
const raw = (format: number, width: number, height: number, channels = 0): Uint32Array<ArrayBuffer> => new Uint32Array([format, width, height, channels]);
const BC7 = TEXTURE_BLOCK_FORMATS.indexOf('bc7-rgba-unorm');
const encode = (id: number, fields: Record<string, unknown> = {}): Record<string, unknown> =>
  request('encode', id, { shapes: words([['bc7-rgba-unorm', 4, 4]]), rgba: new Uint8Array(64), ...fields });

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
    { rgba: new Uint8Array(60) }, { rgba: [0, 0, 0] }, { shapes: [BC7, 4, 4, 0] }, { shapes: new Int32Array([BC7, 4, 4, 0]) },
    { shapes: raw(TEXTURE_BLOCK_FORMATS.length, 4, 4) }, { shapes: raw(BC7, 0, 4, 0), rgba: new Uint8Array(0) }, { shapes: raw(BC7, 4, 4, 2) },
    { shapes: raw(BC7, 16_385, 4), rgba: new Uint8Array(16_385 * 4 * 4) }, { shapes: new Uint32Array([BC7, 4, 4]) }, { shapes: new Uint32Array(0) },
  ].entries()) {
    refused(await w.ask(encode(10 + k, fields)), 10 + k, /texels do not match its bands/);
  }
  const [ok] = await w.ask(encode(30));
  assert.equal(ok.type, 'blocks');
  assert.equal((ok.blocks as Uint8Array).byteLength, 16);
  // Two bands: a BC7 4 × 4 and an ETC2 RGB 4 × 8, their blocks one after the other.
  const [two] = await w.ask(encode(40, { shapes: words([['bc7-rgba-unorm', 4, 4], ['etc2-rgb8unorm', 4, 8]]), rgba: new Uint8Array(48 * 4) }));
  assert.equal((two.blocks as Uint8Array).byteLength, 16 + 16);
  refused(await w.ask(request('redo', 31, { build: 1, batch: 0 })), 31, /holds no such build/);
  refused(await w.ask(request('build', 32, { inputs: [], options: {}, bandTexels: 0 })), 32, /cannot read/);
  refused(await w.ask(request('build', 33, { inputs: 'x', options: {}, bandTexels: 64 })), 33, /cannot read/);
});

test('a pack worker refuses a redo or finish that does not fit the build it holds, and the build ends with it', async (t) => {
  const w = worker(t);
  let id = 100;
  /** A build of the texture GLB in BC: its batches, each at least MIN_BATCH_TEXELS texels, encoded on this worker. */
  const build = async (): Promise<{ build: number; blocks: Uint8Array[] }> => {
    const build = id++;
    const replies = await w.ask(request('build', build, { inputs: [{ file: 'm.glb', bytes: GLB }], options: { compress: ['bc'] }, bandTexels: 4096 }), ['prepared', 'error']);
    assert.equal(replies.at(-1)!.type, 'prepared');
    const blocks: Uint8Array[] = [];
    for (const message of replies.slice(0, -1)) {
      assert.equal(message.type, 'batches');
      for (const { shapes, rgba } of message.batches as { shapes: Uint32Array; rgba: Uint8Array }[]) {
        let texels = 0;
        for (let i = 0; i < shapes.length; i += SHAPE_WORDS) texels += shapes[i + 1] * shapes[i + 2];
        assert.ok(texels >= MIN_BATCH_TEXELS && rgba.byteLength === texels * 4, `a batch of ${texels} texels`);
        const [reply] = await w.ask(encode(id++, { shapes, rgba }));
        blocks.push(reply.blocks as Uint8Array);
      }
    }
    return { build, blocks };
  };

  let b = await build();
  assert.ok(b.blocks.length >= 4, `${b.blocks.length} batches`);
  for (const batch of [-1, 1.5, b.blocks.length, '0']) {
    refused(await w.ask(request('redo', id, { build: b.build, batch })), id++, /did not make/);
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
  for (let g = 0; g < b.blocks.length; g++) {
    const [redone] = await w.ask(request('redo', id++, { build: b.build, batch: g }));
    assert.deepEqual(redone.blocks, b.blocks[g], `batch ${g}`);
  }
  const [result] = await w.ask(request('finish', id++, { build: b.build, blocks: b.blocks }));
  assert.equal(result.type, 'result');
  assert.ok(Buffer.from(result.bytes as Uint8Array).equals(Buffer.from(buildPack([{ file: 'm.glb', bytes: GLB }], { compress: ['bc'] }).bytes)));
  refused(await w.ask(request('finish', id, { build: b.build, blocks: b.blocks })), id++, /holds no such build/);
});

/** A port whose replies the test writes; its postMessage throws at its `throwAt`-th build request. */
class ScriptedPort implements PackWorkerPort {
  readonly sent: Record<string, unknown>[] = [];
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  readonly #throwAt: number;
  #builds = 0;
  constructor(throwAt = 0) { this.#throwAt = throwAt; }
  postMessage(message: unknown): void {
    if ((message as { type?: unknown }).type === 'build' && ++this.#builds === this.#throwAt) throw new Error('the port cannot take it');
    this.sent.push(message as Record<string, unknown>);
  }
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
function scripted(bytes = GLB, budget?: number): { port: ScriptedPort; failed: Error[]; build: Promise<unknown>; id: number } {
  const port = new ScriptedPort(), failed: Error[] = [];
  const packer = createPackWorkers([port], { onWorkerError: (_index, error) => failed.push(error) });
  const build = packer.build([{ file: 'm.glb', bytes }], { compress: ['bc'], ...(budget === undefined ? {} : { budget: { bytes: budget } }) });
  build.catch(() => { /* Read by the test. */ });
  return { port, failed, build, id: port.last('build').id as number };
}

/** A batch of `bands`, its texels zero or `rgba`: by default one BC7 band of 64 × 64, MIN_BATCH_TEXELS texels. */
const batch = (bands: BandList = [['bc7-rgba-unorm', 64, 64]], rgba?: Uint8Array): Record<string, unknown> =>
  ({ shapes: words(bands), rgba: rgba ?? new Uint8Array(bands.reduce((n, [, w, h]) => n + w * h * 4, 0)) });
const batches = (id: number, list: unknown): Record<string, unknown> => request('batches', id, { batches: list });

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

test('the client fails a builder whose batches, result or error message does not answer its build', async () => {
  const shared = new Uint8Array(MIN_BATCH_TEXELS * 4);
  // 1,024 bands of 2 × 2, their shapes as many bytes as their texels: one buffer can be both.
  const both = new Uint32Array(1024 * SHAPE_WORDS);
  both.set(words(Array.from({ length: 1024 }, () => ['bc7-rgba-unorm', 2, 2] as const)));
  const cases: [string, (s: ReturnType<typeof scripted>) => unknown][] = [
    ['batches that are no array', (s) => batches(s.id, { length: 1 })],
    ['a message of no batch', (s) => batches(s.id, [])],
    ['a batch that is no object', (s) => batches(s.id, [7])],
    ['a batch of fewer texels than a batch holds', (s) => batches(s.id, [batch([['bc7-rgba-unorm', 64, 63]])])],
    ['a format that is no index of the list', (s) => batches(s.id, [{ ...batch(), shapes: raw(TEXTURE_BLOCK_FORMATS.length, 64, 64) }])],
    ['channels that are neither', (s) => batches(s.id, [{ ...batch(), shapes: raw(BC7, 64, 64, 2) }])],
    ['a side past what the packer decodes', (s) => batches(s.id, [batch([['bc7-rgba-unorm', 16_385, 1]])])],
    ['shapes that are no whole number of bands', (s) => batches(s.id, [{ ...batch(), shapes: new Uint32Array([BC7, 64, 64, 0, 0]) }])],
    ['texels one texel short', (s) => batches(s.id, [batch(undefined, new Uint8Array(MIN_BATCH_TEXELS * 4 - 4))])],
    ['texels that are part of a larger buffer', (s) => batches(s.id, [batch(undefined, new Uint8Array(MIN_BATCH_TEXELS * 8).subarray(MIN_BATCH_TEXELS * 4))])],
    ['shapes that are part of a larger buffer', (s) => batches(s.id, [{ ...batch(), shapes: new Uint32Array([0, BC7, 64, 64, 0]).subarray(1) }])],
    ['shapes that are no Uint32Array', (s) => batches(s.id, [{ ...batch(), shapes: new Int32Array([BC7, 64, 64, 0]) }])],
    ['shapes that are a plain array', (s) => batches(s.id, [{ ...batch(), shapes: [BC7, 64, 64, 0] }])],
    ['texels that are no Uint8Array', (s) => batches(s.id, [batch(undefined, new Uint16Array(MIN_BATCH_TEXELS * 2) as never)])],
    ['two batches on one buffer', (s) => batches(s.id, [batch(undefined, shared), batch(undefined, shared)])],
    ['shapes and texels on one buffer', (s) => batches(s.id, [{ shapes: both, rgba: new Uint8Array(both.buffer) }])],
    ['a result for a build request', (s) => request('result', s.id, { bytes: new Uint8Array(1), toc: {}, stats: {}, warnings: [] })],
    ['an error whose message is no string', (s) => request('error', s.id, { kind: 'glb', message: 7 })],
    ['an error of no kind', (s) => request('error', s.id, { kind: 'fatal', message: 'x' })],
    ['a reply to another request', (s) => request('prepared', s.id + 1)],
    ['a reply of another protocol', (s) => ({ ...request('prepared', s.id), zorzaPack: PACK_PROTOCOL + 1 })],
    ['a reply that is no object', () => 'prepared'],
  ];
  for (const [name, reply] of cases) {
    const s = scripted();
    s.port.reply(reply(s));
    await lost(s, /sent a malformed reply$/).catch((e: Error) => assert.fail(`${name}: ${e.message}`));
  }
});

test('the client fails a builder whose batches pass the sum of the inputs\' budgets, over any number of messages', async () => {
  // A BC7 64 × 64 batch costs its texels, shapes and blocks and 4,096 bytes: 16,384 + 16 + 4,096 + 4,096 = 24,592.
  const s = scripted(GLB, 100_000);
  for (let k = 0; k < 4; k++) s.port.reply(batches(s.id, [batch()]));
  assert.equal(s.failed.length, 0);
  s.port.reply(batches(s.id, [batch()]));
  await lost(s, /^pack worker 0 sent batches of 122960 bytes, past the 100000 the inputs' budgets allow$/);
  // One message of five batches is refused whole.
  const t = scripted(GLB, 100_000);
  t.port.reply(batches(t.id, Array.from({ length: 5 }, () => batch())));
  await lost(t, /^pack worker 0 sent batches of 122960 bytes, past the 100000 the inputs' budgets allow$/);
  assert.equal(t.port.sent.filter((m) => m.type === 'encode').length, 0);
  const u = scripted(new Uint8Array(40));
  u.port.reply(request('error', u.id, { kind: 'glb', message: 'x.glb: not a GLB' }));
  const e = await refusalOf(u.build);
  assert.ok(e instanceof GlbError);
  assert.equal(e.message, 'x.glb: not a GLB');
  assert.equal(u.failed.length, 0);
});

test('a builder\'s silence counts from its build request and from each batches message, and work alone re-arms it', async (t) => {
  // Mocked clocks: performance.now gives the deadlines, setInterval runs the watchdog every min(1,000, timeoutMs) ms.
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const start = (budget?: number): { port: ScriptedPort; failed: string[]; build: Promise<unknown>; id: number } => {
    const port = new ScriptedPort(), failed: string[] = [];
    const packer = createPackWorkers([port], { timeoutMs: 100, onWorkerError: (_index, error) => failed.push(error.message) });
    const build = packer.build([{ file: 'm.glb', bytes: GLB }], budget === undefined ? {} : { budget: { bytes: budget } });
    build.catch(() => { /* Read by the test. */ });
    return { port, failed, build, id: port.last('build').id as number };
  };
  const SILENT = 'pack worker 0 did not answer within 100 ms';
  // A builder silent from its request fails at the check that reaches its deadline, not before.
  const quiet = start();
  await advance(99);
  assert.deepEqual(quiet.failed, []);
  await advance(1);
  assert.deepEqual(quiet.failed, [SILENT]);
  assert.match((await refusalOf(quiet.build)).message, /^pack workers lost the worker that held the build: pack worker 0 did not answer/);
  // A batches message re-arms it: its silence counts from there.
  const busy = start();
  await advance(50);
  busy.port.reply(batches(busy.id, [batch()]));
  await advance(50);
  assert.deepEqual(busy.failed, [], 'a batches message re-arms the builder');
  await advance(100);
  assert.deepEqual(busy.failed, [SILENT]);
  // A message that brings no work is refused, so nothing but work re-arms a builder: each batches message brings at
  // least MIN_BATCH_TEXELS texels and costs, at the least, their 16,384 bytes, one shape's 16, 29 blocks of 16 bytes (no
  // footprint covers 4,096 texels with fewer) and BATCH_OVERHEAD_BYTES: 20,960 bytes of the inputs' budgets. A builder
  // that drips the cheapest batch there is just inside timeoutMs, two ASTC 12 × 12 bands of 12 × 336 and 8 × 8 (20,976
  // bytes), holds a build of a 100,000-byte budget for 4 messages and ends at the fifth, within (1 + 4) × 100 ms.
  assert.equal(MIN_BATCH_TEXELS * 4 + 16 + Math.ceil(MIN_BATCH_TEXELS / 144) * 16 + BATCH_OVERHEAD_BYTES, 20_960);
  const cheapest = (): Record<string, unknown> => batch([['astc-12x12-unorm', 12, 336], ['astc-12x12-unorm', 8, 8]]);
  for (const stops of [false, true]) {
    const drip = start(100_000);
    let lived = 0;
    for (let k = 0; k < 5 && drip.failed.length === 0; k++) {
      await advance(90);
      lived += 90;
      if (!stops || k < 4) drip.port.reply(batches(drip.id, [cheapest()]));
    }
    while (drip.failed.length === 0) {
      await advance(10);
      lived += 10;
    }
    assert.deepEqual(drip.failed, [stops ? SILENT : 'pack worker 0 sent batches of 104880 bytes, past the 100000 the inputs\' budgets allow']);
    assert.ok(lived <= (1 + Math.floor(100_000 / 20_960)) * 100, `${lived} ms`);
  }
  const empty = start();
  empty.port.reply(batches(empty.id, []));
  await advance(0);
  assert.deepEqual(empty.failed, ['pack worker 0 sent a malformed reply']);
});

test('the client reads each field of a batches message once: the batch it checks is the batch it sends on', () => {
  // Fields that answer a valid batch at their first read and a far larger one after: a client that read one twice
  // would size, or send, what it never checked.
  const s = scripted(), reads: string[] = [];
  const once = (name: string, first: unknown, later: unknown): PropertyDescriptor => ({
    enumerable: true,
    get: () => { reads.push(name); return reads.filter((n) => n === name).length === 1 ? first : later; },
  });
  const checked = batch(), large = batch([['bc7-rgba-unorm', 2048, 2048]]);
  const item = Object.defineProperties({}, { shapes: once('shapes', checked.shapes, large.shapes), rgba: once('rgba', checked.rgba, large.rgba) });
  const list = new Proxy([item], {
    get: (target, key, receiver) => {
      if (key !== '0' && key !== 'length') return Reflect.get(target, key, receiver);
      reads.push(key);
      return reads.filter((n) => n === key).length === 1 ? Reflect.get(target, key, receiver) : key === 'length' ? 2 : large;
    },
  });
  const message = Object.defineProperties({ zorzaPack: PACK_PROTOCOL, type: 'batches', id: s.id }, { batches: once('batches', list, [large, large]) });
  s.port.reply(message);
  s.port.reply(request('prepared', s.id));
  const sent = s.port.last('encode');
  assert.ok(sent.shapes === checked.shapes && sent.rgba === checked.rgba, 'the batch sent on is the one checked');
  assert.deepEqual(reads.sort(), ['0', 'batches', 'length', 'rgba', 'shapes']);
  assert.equal(s.failed.length, 0);
});

test('the client sizes a batch\'s blocks by its shapes, sends every batch once, and keeps nothing of a reply it does not take', async () => {
  const s = scripted();
  s.port.reply(batches(s.id, [batch(), batch([['etc2-rgb8unorm', 64, 64]])]));
  s.port.reply(request('prepared', s.id));
  const first = s.port.last('encode');
  assert.deepEqual(first.shapes, words([['bc7-rgba-unorm', 64, 64]]));
  s.port.reply(request('blocks', first.id as number, { blocks: new Uint8Array(4096) }));
  const second = s.port.last('encode');
  assert.deepEqual(second.shapes, words([['etc2-rgb8unorm', 64, 64]]));
  // An ETC2 RGB 64 × 64 batch is 2,048 bytes of blocks; 4,096 is the reply's length, not the batch's.
  s.port.reply(request('blocks', second.id as number, { blocks: new Uint8Array(4096) }));
  await lost(s, /sent a malformed reply$/);
  assert.equal(s.port.sent.filter((m) => m.type === 'encode').length, 2);

  const ok = scripted();
  // Two bands in one batch: 64 × 32 of BC7 and of ETC2 RGB, 2,048 and 1,024 bytes of blocks.
  ok.port.reply(batches(ok.id, [batch([['bc7-rgba-unorm', 64, 32], ['etc2-rgb8unorm', 64, 32]])]));
  ok.port.reply(request('prepared', ok.id));
  ok.port.reply(request('blocks', ok.port.last('encode').id as number, { blocks: new Uint8Array(3072).fill(7) }));
  const finish = ok.port.last('finish');
  assert.deepEqual(finish.blocks, [new Uint8Array(3072).fill(7)]);
  // A reply nothing asked for fails the port, even between requests.
  const bytes = new Uint8Array(5);
  ok.port.reply(request('result', finish.id as number, { bytes, toc: {}, stats: {}, warnings: ['w'] }));
  assert.deepEqual(await ok.build, { bytes, toc: {}, stats: {}, warnings: ['w'] });
  ok.port.reply(request('blocks', 999, { blocks: new Uint8Array(16) }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ok.failed.length, 1);
  assert.match(ok.failed[0].message, /^pack worker 0 sent a malformed reply$/);
});

test('what the client counts for an image\'s batches stays far under what its budget charges, for every format, size and band', (t) => {
  // Per format, an image of W × H whose variants the packer makes (level 0 whole blocks of the footprint) is charged 48
  // bytes a texel of level 0 (budget.ts chargeVariants). The client counts each band it is sent at its texels (4 bytes
  // each), its shape and its blocks, and each batch 4,096 bytes more over at least MIN_BATCH_TEXELS texels: at most this
  // much a texel of a band. Bands the builder keeps count nothing; here every band counts.
  const perTexel = 4 + BATCH_OVERHEAD_BYTES / MIN_BATCH_TEXELS;
  const sides: [number, number][] = [];
  for (let w = 4; w <= 96; w += 4) for (let h = 4; h <= 96; h += 4) sides.push([w, h]);
  for (const s of [4, 8, 12, 20, 60]) for (const l of [1020, 1024, 4096, 16_380]) sides.push([s, l], [l, s]);
  sides.push([2048, 2048], [4096, 1024], [120, 120], [144, 144]);
  let worst = 0, where = '';
  for (const format of Object.keys(BLOCK_FORMAT_INFO) as (keyof typeof BLOCK_FORMAT_INFO)[]) {
    const { blockWidth, blockHeight } = BLOCK_FORMAT_INFO[format];
    for (const [W, H] of sides) {
      if (W % blockWidth !== 0 || H % blockHeight !== 0) continue;
      for (const bandTexels of [1, 4096, DEFAULT_BAND_TEXELS]) {
        let counted = 0;
        // Every level of the mip chain, down to 1 × 1 (mips.ts).
        for (let w = W, h = H; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
          const rows = bandRows(format, w, bandTexels);
          for (let b = 0, n = bandCount(h, rows); b < n; b++) {
            const tall = Math.min(rows, h - b * rows);
            counted += w * tall * perTexel + SHAPE_WORDS * 4 + bandBlockBytes(format, w, tall);
          }
          if (w === 1 && h === 1) break;
        }
        if (counted / (W * H) > worst) {
          worst = counted / (W * H);
          where = `${format} ${W} × ${H}, bands of ${bandTexels}`;
        }
      }
    }
  }
  t.diagnostic(`the most a texel of level 0 costs the client: ${worst.toFixed(2)} bytes (${where}); the budget charges 48`);
  assert.ok(worst <= 13, `${worst} bytes a texel (${where})`);
});

test('a port that throws as it is sent a build request ends that build alone: every build settles, and dispose reaches the rest', async () => {
  for (const disposeAt of [null, 'third'] as const) {
    // Port 0 takes the first build and throws at the second; ports 1 and 2 are idle. Four builds are asked for at once.
    const ports = [new ScriptedPort(2), new ScriptedPort(), new ScriptedPort()], failed: [number, Error][] = [];
    const packer = createPackWorkers(ports, { onWorkerError: (index, error) => failed.push([index, error]) });
    const states: string[] = ['pending', 'pending', 'pending', 'pending'];
    const builds = states.map((_, k) => packer.build([{ file: 'm.glb', bytes: GLB }]).then(
      (r) => { states[k] = `built ${r.bytes[0]}`; }, (e: Error) => { states[k] = e.message; }));
    /** Port `p` answers its build request with no batch and its finish with a pack of one byte, `byte`. */
    const serve = async (p: number, byte: number): Promise<void> => {
      ports[p].reply(request('prepared', ports[p].last('build').id as number));
      ports[p].reply(request('result', ports[p].last('finish').id as number, { bytes: new Uint8Array([byte]), toc: {}, stats: {}, warnings: [] }));
      await new Promise((resolve) => setImmediate(resolve));
    };
    await serve(0, 1);
    // The second build went to port 0, which threw: refused. The third went to port 1, and the fourth waits.
    assert.deepEqual(states.slice(0, 2), ['built 1', 'pack workers lost the worker that held the build: pack worker 0 refused a message: the port cannot take it']);
    assert.equal(ports[1].sent.filter((m) => m.type === 'build').length, 1);
    assert.equal(ports[2].sent.filter((m) => m.type === 'build').length, 0, 'no build starts over the one running');
    if (disposeAt === 'third') {
      packer.dispose();
      await Promise.all(builds);
      assert.deepEqual(states.slice(2), ['pack workers are disposed', 'pack workers are disposed']);
    } else {
      await serve(1, 3);
      assert.equal(states[2], 'built 3');
      await serve(1, 4);
      await Promise.all(builds);
      assert.equal(states[3], 'built 4');
    }
    assert.equal(failed.length, 1);
    assert.equal(failed[0][0], 0);
  }
});

test('an error a build, redo or finish request causes on its worker refuses that build alone: the port stays and takes the next', async () => {
  for (const at of ['build', 'redo', 'finish'] as const) {
    const ports = [new ScriptedPort(), new ScriptedPort()], failed: Error[] = [];
    const packer = createPackWorkers(ports, { onWorkerError: (_index, error) => failed.push(error) });
    const first = packer.build([{ file: 'm.glb', bytes: GLB }]);
    first.catch(() => { /* Read below. */ });
    const id = ports[0].last('build').id as number;
    if (at !== 'build') {
      // One batch, on port 1, which fails: the builder is asked to make it again, and then to finish.
      ports[0].reply(batches(id, [batch()]));
      ports[0].reply(request('prepared', id));
      ports[1].reply(request('error', ports[1].last('encode').id as number, { kind: 'other', message: 'broke' }));
      if (at === 'finish') ports[0].reply(request('blocks', ports[0].last('redo').id as number, { blocks: new Uint8Array(4096) }));
    }
    const asked = ports[0].sent.at(-1)!;
    assert.equal(asked.type, at);
    ports[0].reply(request('error', asked.id as number, { kind: 'other', message: 'options.compress?.find is not a function' }));
    const e = await refusalOf(first);
    assert.ok(e instanceof PackError && !(e instanceof GlbError), String(e));
    assert.equal(e.message, 'pack worker 0 failed: options.compress?.find is not a function');
    await new Promise((resolve) => setImmediate(resolve));
    // Only the encode port that failed is reported; port 0 takes the next build.
    assert.deepEqual(failed.map((x) => x.message), at === 'build' ? [] : ['pack worker 1 failed: broke']);
    const next = packer.build([{ file: 'm.glb', bytes: GLB }]);
    next.catch(() => { /* Disposed below. */ });
    assert.equal(ports[0].sent.at(-1)!.type, 'build');
    packer.dispose();
  }
});

test('an onWorkerError that throws reaches the console, not the program: the pool takes the next build', async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
  const ports = [new ScriptedPort(), new ScriptedPort()];
  const packer = createPackWorkers(ports, { onWorkerError: (index) => { throw new RangeError(`the listener of ${index}`); } });
  const first = packer.build([{ file: 'm.glb', bytes: GLB }]);
  ports[0].reply('prepared');
  assert.equal((await refusalOf(first)).message, 'pack workers lost the worker that held the build: pack worker 0 sent a malformed reply');
  await new Promise((resolve) => setImmediate(resolve));
  // Thrown out of its microtask, the error would end the program (here, fail the test as an uncaught exception).
  assert.deepEqual(logged.map(([tag, e]) => [tag, (e as Error).message]), [['[zorza]', 'the listener of 0']]);
  const next = packer.build([{ file: 'm.glb', bytes: GLB }]);
  next.catch(() => { /* Disposed below. */ });
  assert.equal(ports[1].sent.at(-1)!.type, 'build');
  packer.dispose();
});
