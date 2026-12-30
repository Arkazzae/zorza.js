// fetchPack: a pack read in a worker is the pack fetchPackStream reads, and everything around the worker (refusal,
// failure, abort, the idle stop). The worker here is the real worker module served on a fake Worker whose messages
// are cloned and transferred as a browser's are, so a section that should have moved arrives detached on the far side.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { PACK_FLAG_DEFLATE_TOC, decodePackHeader } from '../../src/asset/pack-format.ts';
import { PackError, fetchPackStream, openPack } from '../../src/asset/pack-reader.ts';
import { FETCH_WORKER_IDLE_MS, fetchPack } from '../../src/asset/fetch-pack.ts';
import { serveFetchPack, type FetchPackScope } from '../../src/asset/fetch-pack-worker.ts';
import { servePack } from '../../src/pack/worker.ts';
import { buildPack, type BuildOptions } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng, grid } from '../pack/fixtures.ts';

function model(name: string, n: number): { file: string; bytes: Uint8Array } {
  const g = new GltfBuilder();
  const src = grid(n);
  const tex = g.texture(g.image(fakePng(128, 128, n), 'image/png', `${name}-albedo`));
  // Sheen is one of the fields the reader registers only for a pack that has them.
  const mat = g.material({
    name: `${name}-mat`, pbrMetallicRoughness: { baseColorTexture: { index: tex } },
    extensions: { KHR_materials_sheen: { sheenColorFactor: [0.5, 0.25, 0.125], sheenRoughnessFactor: 0.5 } },
  });
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3'), TEXCOORD_0: g.accessor(src.uvs, 'VEC2') },
      indices: g.accessor(src.indices, 'SCALAR', { componentType: 5123 }),
      material: mat,
    }],
  });
  g.scene([g.node({ mesh, name })]);
  return { file: `${name}.glb`, bytes: g.glb() };
}

const bytes = buildPack([model('crate', 12), model('mug', 6)], { codecs: nodeCodecs }).bytes;

const workers: FakeWorker[] = [];
/** A module worker: the worker module's handler on one side, the page's listeners on the other. */
class FakeWorker {
  terminated = false;
  private readonly page = new Map<string, ((event: unknown) => void)[]>();
  private serve: ((event: { data: unknown }) => void) | null = null;
  constructor(url?: URL) {
    workers.push(this);
    if (url !== undefined) assert.match(url.pathname, /src\/asset\/fetch-pack-worker\.ts$/);
    const scope: FetchPackScope = {
      addEventListener: (_, listener) => { this.serve = listener; },
      postMessage: (message, transfer) => {
        const data = structuredClone(message, { transfer: transfer ?? [] });
        setImmediate(() => { if (!this.terminated) this.emit('message', { data }); });
      },
    };
    serveFetchPack(scope);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.page.set(type, [...this.page.get(type) ?? [], listener]);
  }
  emit(type: string, event: object): void {
    for (const listener of this.page.get(type) ?? []) listener({ preventDefault() {}, ...event });
  }
  postMessage(message: unknown): void {
    const data = structuredClone(message);
    setImmediate(() => { if (!this.terminated) this.serve!({ data }); });
  }
  terminate(): void {
    this.terminated = true;
  }
}

/** Serves `files` by path, in chunks, with an aborted request erroring as fetch's does. */
const files = new Map<string, Uint8Array>();
let chunk = 4096;
/** While set, the request stops before the last section until it resolves. */
let held: Promise<void> | null = null;
let holdAt = 0;
/** Holds every request before the last section; the result lets them go. */
function hold(): () => void {
  let release!: () => void;
  held = new Promise((resolve) => { release = resolve; });
  return () => { release(); held = null; };
}

const fakeFetch = async (url: string | URL, init?: RequestInit): Promise<Response> => {
  const body = files.get(new URL(url, 'http://host/game/').pathname);
  if (body === undefined) return new Response(null, { status: 404 });
  let pos = 0;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      init?.signal?.throwIfAborted();
      if (pos >= holdAt && held !== null) await held;
      init?.signal?.throwIfAborted();
      if (pos >= body.length) return controller.close();
      controller.enqueue(body.slice(pos, pos + chunk));
      pos += chunk;
    },
  }));
};

const globals = globalThis as unknown as { Worker?: unknown; fetch: unknown; location?: unknown };
const realFetch = globals.fetch;
/** A hang fails the test that hangs, by name. */
const LIMIT = { timeout: 20_000 };

before(async () => {
  holdAt = (await openPack(bytes)).toc.sections.at(-1)!.offset;
  globals.Worker = FakeWorker;
  globals.fetch = fakeFetch;
  globals.location = { href: 'http://host/game/' };
  files.set('/game/level.bin', bytes);
});
after(() => {
  globals.fetch = realFetch;
  delete globals.Worker;
  delete globals.location;
});

test('a pack read in the worker is the pack fetchPackStream reads', LIMIT, async () => {
  const want = await openPack(bytes);
  const seen: number[] = [];
  const progress: number[] = [];
  const pack = await fetchPack('level.bin', {
    onSection: (i) => seen.push(i),
    onProgress: (loaded, total) => { assert.equal(total, bytes.length); progress.push(loaded); },
  });
  assert.equal(workers.length, 1);
  assert.deepEqual(pack.toc, want.toc);
  assert.deepEqual(pack.header, want.header);
  assert.equal(pack.byteLength, bytes.length);
  await pack.done;
  for (let i = 0; i < want.toc.sections.length; i++) assert.deepEqual(await pack.section(i), await want.section(i), `section ${i}`);
  assert.deepEqual(seen.sort((a, b) => a - b), want.toc.sections.map((_, i) => i));
  assert.equal(progress.at(-1), bytes.length);
  const content = await pack.content();
  const expected = await want.content();
  assert.deepEqual(content.materials, expected.materials);
  assert.deepEqual(content.materials[0].sheen?.color, [0.5, 0.25, 0.125]);
  pack.release([0]);
  await assert.rejects(pack.section(0), /was released/);
});

test('packs asked for together share one worker, which stops once it is idle', LIMIT, async () => {
  const packs = await Promise.all(Array.from({ length: 5 }, () => fetchPack('level.bin')));
  await Promise.all(packs.map((p) => p.done));
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  await sleep(FETCH_WORKER_IDLE_MS + 100);
  assert.equal(workers[0].terminated, true);
  await (await fetchPack('level.bin')).done;
  assert.equal(workers.length, 2, 'the next pack starts a new one');
});

test('failures are fetchPackStream\'s', LIMIT, async () => {
  const said = async (load: Promise<unknown>): Promise<string> => load.then(() => 'loaded', (e: unknown) => `${(e as Error).name}: ${(e as Error).message}`);
  assert.equal(await said(fetchPack('none.bin')), await said(fetchPackStream('http://host/game/none.bin')));
  const damaged = bytes.slice();
  const header = await openPack(bytes);
  damaged[header.toc.sections[1].offset] ^= 0xff;
  files.set('/game/damaged.bin', damaged);
  const pack = await fetchPack('damaged.bin');
  await assert.rejects(pack.done, (e: unknown) => e instanceof PackError && /checksum mismatch/.test(e.message));
  await assert.rejects(pack.section(1), PackError);
  files.set('/game/short.bin', bytes.subarray(0, bytes.length - 100));
  await assert.rejects((await fetchPack('short.bin')).done, /stream ended after/);
  // What a callback throws is what the load fails with, as with fetchPackStream.
  const thrown = new Error('mine');
  const mine = await fetchPack('level.bin', { onSection: () => { throw thrown; } });
  await assert.rejects(mine.done, (e) => e === thrown);
  assert.equal((await mine.section(0)).length, header.toc.sections[0].rawLength);
  await assert.rejects(fetchPack('level.bin', { onProgress: () => { throw thrown; } }).then((p) => p.done), (e) => e === thrown);
});

test('release rejects a pending read before the worker delivers the section', LIMIT, async () => {
  chunk = 64;
  const resume = hold();
  try {
    const pack = await fetchPack('level.bin');
    const last = pack.toc.sections.length - 1;
    const pending = pack.section(last);
    pack.release([last]);
    await assert.rejects(pending, /was released/);
    resume();
    await pack.done;
    await assert.rejects(pack.section(last), PackError);
    assert.deepEqual(await pack.section(0), await (await openPack(bytes)).section(0));
  } finally {
    resume();
    chunk = 4096;
  }
});

test('a load given up stops in the worker and rejects with the reason', LIMIT, async () => {
  const early = new AbortController();
  early.abort();
  await assert.rejects(fetchPack('level.bin', { init: { signal: early.signal } }), { name: 'AbortError' });

  chunk = 64;
  const release = hold();
  const stop = new AbortController();
  const reason = new Error('left the level');
  const pack = await fetchPack('level.bin', { init: { signal: stop.signal } });
  const last = pack.toc.sections.length - 1;
  stop.abort(reason);
  await assert.rejects(pack.done, (e) => e === reason);
  await assert.rejects(pack.section(last), (e) => e === reason);
  release();
  chunk = 4096;
  await (await fetchPack('level.bin')).done;
});

/** A worker that never answers its probe: a page that neither runs nor refuses it. */
class SilentWorker extends FakeWorker {
  override postMessage(): void {}
}

test('a load given up or refused before the worker answers settles', LIMIT, async () => {
  const silent = new SilentWorker();
  const stop = new AbortController();
  const load = fetchPack('level.bin', { worker: silent as unknown as Worker, init: { signal: stop.signal } });
  stop.abort();
  await assert.rejects(load, { name: 'AbortError' });
  // The page refuses it after all: a load still waiting for it fails, and the probe's timer is gone.
  const waiting = fetchPack('level.bin', { worker: silent as unknown as Worker });
  silent.emit('error', { message: 'refused' });
  await assert.rejects(waiting, /the worker given does not answer/);
});

test('a load given up while the worker starts still lets it stop', LIMIT, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probe: (() => void) | undefined;
  class SlowWorker extends FakeWorker {
    override postMessage(message: unknown): void {
      if ((message as { zorzaFetch?: number }).zorzaFetch === 0) probe = () => super.postMessage(message);
      else super.postMessage(message);
    }
  }
  globals.Worker = SlowWorker;
  try {
    const module = await import(`../../src/asset/fetch-pack.ts?${'slow'}`) as typeof import('../../src/asset/fetch-pack.ts');
    const stop = new AbortController();
    const load = module.fetchPack('level.bin', { init: { signal: stop.signal } });
    stop.abort();
    await assert.rejects(load, { name: 'AbortError' });
    const worker = workers.at(-1)!;
    probe!();
    await new Promise((resume) => setImmediate(() => setImmediate(resume)));
    assert.equal(worker.terminated, false);
    t.mock.timers.tick(module.FETCH_WORKER_IDLE_MS + 1);
    assert.equal(worker.terminated, true);
  } finally {
    globals.Worker = FakeWorker;
  }
});

test('a request that cannot be sent to the worker ends the load', LIMIT, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const module = await import(`../../src/asset/fetch-pack.ts?${'clone'}`) as typeof import('../../src/asset/fetch-pack.ts');
  await assert.rejects(module.fetchPack('level.bin', { init: { body: new ReadableStream() } }), { name: 'DataCloneError' });
  t.mock.timers.tick(module.FETCH_WORKER_IDLE_MS + 1);
  assert.equal(workers.at(-1)!.terminated, true);
});

test('only the engine\'s own worker has its error taken from the console', LIMIT, async () => {
  for (const [own, worker] of [[false, new SilentWorker()], [true, null]] as const) {
    let taken = false;
    const module = await import(`../../src/asset/fetch-pack.ts?${'error' + own}`) as typeof import('../../src/asset/fetch-pack.ts');
    globals.Worker = SilentWorker;
    const load = module.fetchPack('level.bin', worker === null ? {} : { worker: worker as unknown as Worker });
    const target = worker ?? workers.at(-1)!;
    target.emit('error', { message: 'broken', preventDefault: () => { taken = true; } });
    await load.then((p) => p.done, () => {});
    assert.equal(taken, own);
    globals.Worker = FakeWorker;
  }
});

/** A pack of `count` boxes, each a file of its own with one texture of its own, so that the TOC passes 4 KiB. */
function boxes(prefix: string, count: number, options: BuildOptions = {}) {
  return buildPack(Array.from({ length: count }, (_, i) => model(`${prefix}${i}`, 2 + (i % 3))), { codecs: nodeCodecs, ...options });
}

test('a library and a pack that names it, both with a compressed TOC, read through the worker', LIMIT, async () => {
  const common = boxes('shared', 12);
  const library = { name: 'common.bin', toc: (await openPack(common.bytes)).toc };
  const zone = boxes('shared', 12, { library });
  assert.equal(decodePackHeader(common.bytes).flags, PACK_FLAG_DEFLATE_TOC);
  assert.equal(decodePackHeader(zone.bytes).flags, PACK_FLAG_DEFLATE_TOC);
  assert.ok(zone.toc.textures.some((texture) => texture.library === true));
  files.set('/game/common.bin', common.bytes);
  files.set('/game/zone.bin', zone.bytes);
  const [held, read] = await Promise.all([fetchPack('common.bin'), fetchPack('zone.bin')]);
  await Promise.all([held.done, read.done]);
  assert.deepEqual(read.toc.library, { name: 'common.bin' });
  const content = await read.content(undefined, { library: held });
  const want = await (await openPack(zone.bytes)).content(undefined, { library: await openPack(common.bytes) });
  assert.deepEqual(content.textures, want.textures);
  assert.deepEqual(content.materials, want.materials);
});

test('a worker that fails while it reads fails its packs', LIMIT, async () => {
  const release = hold();
  try {
    const pack = await fetchPack('level.bin');
    const worker = workers.filter((w) => w.constructor === FakeWorker && !w.terminated).at(-1)!;
    worker.emit('error', { message: 'out of memory' });
    await assert.rejects(pack.done, /fetchPack: the worker failed: out of memory/);
    assert.equal(worker.terminated, true);
  } finally {
    release();
  }
});

test('a worker of the game\'s own is used and left running; false reads here', LIMIT, async () => {
  const mine = new FakeWorker();
  const before = workers.length;
  await (await fetchPack('level.bin', { worker: mine as unknown as Worker })).done;
  await (await fetchPack('level.bin', { worker: false })).done;
  assert.equal(workers.length, before);
  assert.equal(mine.terminated, false);
});

for (const [name, Refusing] of [
  ['its constructor throws', class { constructor() { throw new Error('refused by CSP'); } }],
  ['it raises an error', class extends FakeWorker {
    override postMessage(): void { setImmediate(() => this.emit('error', { message: '' })); }
  }],
] as const) {
  test(`a page that refuses the worker reads on the calling thread and warns once: ${name}`, LIMIT, async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    globals.Worker = Refusing;
    // A module of its own: the refusal is remembered for the page.
    const module = await import(`../../src/asset/fetch-pack.ts?${encodeURIComponent(name)}`) as typeof import('../../src/asset/fetch-pack.ts');
    for (let i = 0; i < 2; i++) await (await module.fetchPack('http://host/game/level.bin')).done;
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /could not start its worker/);
    globals.Worker = FakeWorker;
  });
}

test('where there is no Worker, packs are read here without a warning', LIMIT, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  delete globals.Worker;
  const module = await import(`../../src/asset/fetch-pack.ts?${'node'}`) as typeof import('../../src/asset/fetch-pack.ts');
  await (await module.fetchPack('http://host/game/level.bin')).done;
  assert.equal(warn.mock.callCount(), 0);
  globals.Worker = FakeWorker;
});

/** A worker of the game's own that serves both entries and hears the game too: every listener gets every message. */
class SharedWorker {
  readonly heard: unknown[] = [];
  private readonly page = new Set<(event: unknown) => void>();
  private readonly inner: ((event: { data: unknown }) => void)[] = [];
  constructor() {
    const scope = {
      addEventListener: (_: string, listener: (event: { data: unknown }) => void) => { this.inner.push(listener); },
      postMessage: (message: unknown, transfer?: Transferable[]) => {
        const data = structuredClone(message, { transfer: transfer ?? [] });
        setImmediate(() => { this.heard.push(data); for (const listener of this.page) listener({ data }); });
      },
    };
    serveFetchPack(scope);
    servePack(scope);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (type === 'message') this.page.add(listener);
  }
  postMessage(message: unknown): void {
    const data = structuredClone(message);
    setImmediate(() => { for (const listener of this.inner) listener({ data }); });
  }
}

test('a worker shared with the game and the pack builder leaves their messages alone', LIMIT, async () => {
  const worker = new SharedWorker();
  const pack = await fetchPack('level.bin', { worker: worker as unknown as Worker });
  await pack.done;
  const ours = worker.heard.length;
  assert.ok(worker.heard.every((m) => typeof (m as { zorzaFetch?: unknown }).zorzaFetch === 'number'), 'the pack builder stayed silent');
  // The page's side: what the pack builder or the game says to the page is none of fetchPack's.
  for (const data of ['tick', 7, undefined, null, { type: 'x' }, { id: 1, call: 'y' }]) {
    for (const listener of (worker as unknown as { page: Set<(e: unknown) => void> }).page) listener({ data });
  }
  const again = await fetchPack('level.bin', { worker: worker as unknown as Worker });
  await again.done;
  assert.ok(worker.heard.length > ours);
});

test('a message of the game to a worker that serves fetchPack is not taken for a request', LIMIT, async () => {
  const replies: unknown[] = [];
  let serve: ((event: { data: unknown }) => void) | undefined;
  serveFetchPack({ addEventListener: (_, listener) => { serve = listener; }, postMessage: (message) => { replies.push(message); } });
  for (const data of ['tick', 7, undefined, null, { type: 'x' }, { id: 1, call: 'y' }, { zorzaPack: 1, type: 'close', id: 2 }]) serve!({ data });
  await sleep(5);
  assert.deepEqual(replies, []);
});
