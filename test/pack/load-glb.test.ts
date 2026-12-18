// loadGlb (src/pack/load-glb.ts) in Node, with fakes of what a browser gives it: fetch over a table of files, and a
// global Worker whose pack worker runs servePack in this thread behind a MessageChannel, or that the page refuses (a
// throw from `new Worker`, an `error` event before any answer). The pack equals buildPack's on every path; a refused
// worker falls back to the calling thread with one warning, a refused file (GlbError) never does; every worker loadGlb
// starts is terminated, after a success, an error, an abort and two loads at once; a failed request names the address
// and the status; the download stops at its budget.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { openPack, PackError } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { BUDGET_BYTES_CAP, GlbError } from '../../src/pack/glb.ts';
import { LOAD_GLB_MAX_BYTES, WORKER_PROBE_MS, loadGlb } from '../../src/pack/load-glb.ts';
import { servePack } from '../../src/pack/worker.ts';
import { createPackWorkers, type PackWorkerPort } from '../../src/pack/workers.ts';
import { textureGlb } from './texture-glb.ts';

const GLB = textureGlb();
const BAD = new Uint8Array([1, 2, 3, 4]);

type Mode = 'honest' | 'throw' | 'error-event' | 'silent' | 'hold-build';
/** What every fake worker of a test did. */
const made: FakeWorker[] = [];
let mode: Mode = 'honest';
/** Called with each message a fake worker is sent, before it is delivered. */
let onPost: ((message: unknown) => void) | null = null;

class FakeWorker extends EventTarget {
  readonly url: string;
  readonly options: unknown;
  readonly posted: unknown[] = [];
  terminated = 0;
  readonly #port: MessagePort | null = null;

  constructor(url: URL | string, options?: unknown) {
    super();
    if (mode === 'throw') throw new DOMException('Failed to construct \'Worker\': the script cannot be accessed from this origin', 'SecurityError');
    this.url = String(url);
    this.options = options;
    made.push(this);
    if (mode === 'error-event') {
      // As a refused module load or a CSP violation: an error event, and no answer to anything.
      setTimeout(() => this.dispatchEvent(Object.assign(new Event('error', { cancelable: true }), { message: 'Refused by worker-src' })), 1);
      return;
    }
    if (mode === 'silent') return;
    const { port1, port2 } = new MessageChannel();
    servePack(port2 as unknown as Parameters<typeof servePack>[0]);
    port1.addEventListener('message', (event) => {
      if (this.terminated === 0) this.dispatchEvent(Object.assign(new Event('message'), { data: (event as MessageEvent).data }));
    });
    port1.start();
    this.#port = port1;
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.posted.push(message);
    onPost?.(message);
    // hold-build: a worker that never ends a build, as one packing a very large file.
    if (mode === 'hold-build' && (message as { type?: unknown } | null)?.type === 'build') return;
    if (this.terminated === 0) this.#port?.postMessage(message, transfer as never);
  }

  terminate(): void {
    this.terminated++;
    this.#port?.close();
  }
}

const files = new Map<string, Uint8Array>([['models/crate.glb', GLB], ['models/bad.glb', BAD], ['big.glb', new Uint8Array(4096)]]);
let fetched: string[] = [];
const warnings: string[] = [];
const realFetch = globalThis.fetch, realWarn = console.warn;

beforeEach(() => {
  made.length = 0;
  mode = 'honest';
  onPost = null;
  fetched = [];
  warnings.length = 0;
  (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const at = String(url);
    fetched.push(at);
    init?.signal?.throwIfAborted();
    if (at === 'offline.glb') throw new TypeError('fetch failed');
    if (at === 'declared.glb') return new Response(new Uint8Array(8), { headers: { 'content-length': String(2 ** 40) } });
    const bytes = files.get(at);
    return bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes.slice());
  }) as typeof fetch;
});

afterEach(() => {
  delete (globalThis as { Worker?: unknown }).Worker;
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  // Every worker loadGlb started is stopped once it returns or throws.
  for (const w of made) assert.ok(w.terminated >= 1, `the worker of ${w.url} is stopped`);
});

const want = async () => (await openPack(buildPack([{ file: 'crate.glb', bytes: GLB }]).bytes)).toc;

test('on its own worker: the pack buildPack makes, its module worker from the package entry, no warning', async () => {
  const model = await loadGlb('models/crate.glb');
  assert.deepEqual(model.pack.toc, await want());
  assert.equal(model.name, 'crate');
  assert.ok((await model.pack.content()).meshes.length > 0);
  assert.deepEqual(model.events, []);
  assert.equal(made.length, 1);
  assert.match(made[0].url, /\/src\/pack\/worker\.ts$/);
  assert.deepEqual(made[0].options, { type: 'module' });
  assert.equal(made[0].posted.filter((m) => (m as { type?: unknown } | null)?.type === 'build').length, 1);
  assert.deepEqual(warnings, []);
});

test('a page that refuses the worker by a throw from new Worker: packed on the calling thread, one warning', async () => {
  mode = 'throw';
  const model = await loadGlb('models/crate.glb');
  assert.deepEqual(model.pack.toc, await want());
  assert.equal(made.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /models\/crate\.glb packs on the calling thread/);
  assert.match(warnings[0], /SecurityError|cannot be accessed/);
  assert.match(warnings[0], /createPackWorkers/);
});

test('a page that refuses the worker by an error event: packed on the calling thread, one warning, the worker stopped', async () => {
  mode = 'error-event';
  const model = await loadGlb('models/crate.glb');
  assert.deepEqual(model.pack.toc, await want());
  assert.equal(made.length, 1);
  assert.equal(made[0].terminated >= 1, true);
  assert.equal(made[0].posted.filter((m) => (m as { type?: unknown } | null)?.type === 'build').length, 0, 'no build was sent to the refused worker');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Refused by worker-src/);
});

test('a silent worker stops at the probe deadline while the response body is still open', async t => {
  mode = 'silent';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const probed = new Promise<void>(resolve => { onPost = () => resolve(); });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { body = controller; },
  }));
  const load = loadGlb('models/crate.glb');
  await probed;
  t.mock.timers.tick(WORKER_PROBE_MS - 1);
  assert.equal(made[0].terminated, 0);
  t.mock.timers.tick(1);
  assert.equal(made[0].terminated, 1);
  assert.deepEqual(made[0].posted, [null]);
  body.enqueue(GLB.slice());
  body.close();
  assert.deepEqual((await load).pack.toc, await want());
  assert.equal(made[0].terminated, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /did not answer within/);
});

test('a file the packer refuses is a GlbError from the worker, never packed again on the calling thread', async () => {
  await assert.rejects(loadGlb('models/bad.glb'), (e: unknown) => e instanceof GlbError && /bad\.glb/.test((e as Error).message));
  assert.equal(made.length, 1);
  assert.equal(made[0].posted.filter((m) => (m as { type?: unknown } | null)?.type === 'build').length, 1);
  assert.deepEqual(warnings, [], 'no fallback: the calling thread did not pack it');
  // The same on the calling thread and on the game's pool.
  await assert.rejects(loadGlb('models/bad.glb', { worker: false }), GlbError);
});

test('a failed request names the address and the status, or what failed; no worker is left', async () => {
  await assert.rejects(loadGlb('models/missing.glb'), (e: unknown) => e instanceof PackError && /GET models\/missing\.glb failed with HTTP 404/.test((e as Error).message));
  await assert.rejects(loadGlb('offline.glb'), (e: unknown) => e instanceof PackError && /GET offline\.glb failed: fetch failed/.test((e as Error).message));
  assert.equal(made.length, 0, 'the worker starts only once the response is there');
});

test('the download stops at the budget: a declared length over it, and a body over it', async () => {
  await assert.rejects(loadGlb('declared.glb'), (e: unknown) => e instanceof PackError && new RegExp(`larger than ${LOAD_GLB_MAX_BYTES} bytes`).test((e as Error).message));
  await assert.rejects(loadGlb('big.glb', { pack: { budget: { bytes: 4095 } } }), (e: unknown) => e instanceof PackError && /big\.glb is larger than 4095 bytes/.test((e as Error).message));
  assert.equal(LOAD_GLB_MAX_BYTES, BUDGET_BYTES_CAP);
});

test('two loads at once each stop their own worker; a load given up mid-build stops it at once', async () => {
  const [a, b] = await Promise.all([loadGlb('models/crate.glb'), loadGlb('models/crate.glb')]);
  assert.deepEqual(a.pack.toc, b.pack.toc);
  assert.equal(made.length, 2);
  assert.ok(made.every((w) => w.terminated >= 1));

  mode = 'hold-build';
  const controller = new AbortController();
  onPost = (message) => { if ((message as { type?: unknown } | null)?.type === 'build') setTimeout(() => controller.abort(new Error('the player left')), 5); };
  await assert.rejects(loadGlb('models/crate.glb', { signal: controller.signal }), /the player left/);
  assert.equal(made.length, 3);
  assert.ok(made[2].terminated >= 1, 'stopped when the caller gave up');

  // Given up while the worker has not answered its probe.
  mode = 'silent';
  const early = new AbortController();
  const load = loadGlb('models/crate.glb', { signal: early.signal });
  setTimeout(() => early.abort(new Error('gone')), 5);
  await assert.rejects(load, /gone/);
  assert.ok(made[3].terminated >= 1);
});

test('options: the game\'s pool stays open; false and Node pack on the calling thread; wrong kinds are refused', async () => {
  const { port1, port2 } = new MessageChannel();
  servePack(port2 as unknown as Parameters<typeof servePack>[0]);
  const pool = createPackWorkers([port1 as unknown as PackWorkerPort], { onWorkerError: () => port1.close() });
  try {
    await assert.rejects(loadGlb('models/bad.glb', { worker: pool }), GlbError);
    assert.deepEqual((await loadGlb('models/crate.glb', { worker: pool })).pack.toc, await want());
  } finally {
    pool.dispose();
    port1.close();
  }
  assert.deepEqual((await loadGlb('models/crate.glb', { worker: false })).pack.toc, await want());
  assert.equal(made.length, 0);
  delete (globalThis as { Worker?: unknown }).Worker;
  assert.deepEqual((await loadGlb('models/crate.glb')).pack.toc, await want());
  assert.deepEqual(warnings, []);
  await assert.rejects(loadGlb('models/crate.glb', { worker: 'yes' as never }), /LoadGlbOptions\.worker is neither/);
  await assert.rejects(loadGlb('models/crate.glb', { pack: { encode: () => [] } as never }), /neither encode nor codecs/);
  await assert.rejects(loadGlb('models/crate.glb', null as never), /takes its options as an object/);
  assert.deepEqual(fetched.filter((f) => f === 'models/crate.glb').length, 3, 'a refused option fetches nothing');
});

test('invalid budgets fail before fetch or worker startup', async () => {
  for (const budget of [null, [], 2, { bytes: -1 }, { steps: 1.5 }, { bytes: NaN }, { steps: 2 ** 53 }]) {
    await assert.rejects(loadGlb('big.glb', { pack: { budget: budget as never } }), /PackBuildOptions\.budget/);
  }
  assert.deepEqual(fetched, []);
  assert.equal(made.length, 0);
});

test('the worker and inline build keep the inherited step budget read before fetch', async () => {
  for (const worker of [undefined, false] as const) {
    let reads = 0;
    const pack = Object.create({ get budget() { reads++; return { steps: 0 }; } });
    const load = loadGlb('models/crate.glb', { worker, pack });
    Object.defineProperty(pack, 'budget', { value: {} });
    await assert.rejects(load, GlbError);
    assert.equal(reads, 1);
  }
  assert.deepEqual(warnings, []);
});

test('refusing a stream during a silent probe clears the timer without waiting for cancellation', async (t) => {
  mode = 'silent';
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(2));
      c.enqueue(new Uint8Array(3));
    },
    cancel() {
      cancelled = true;
      return new Promise<void>(() => {});
    },
  }));
  const start = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  await assert.rejects(loadGlb('stream.glb', { pack: { budget: { bytes: 4 } } }), /larger than 4 bytes/);
  assert.ok(cancelled);
  assert.equal(made.length, 1);
  const probe = start.mock.calls.find(call => call.arguments[1] === WORKER_PROBE_MS);
  assert.ok(probe?.result);
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === probe.result));
});
