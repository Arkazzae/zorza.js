// Browser check of pack workers (zorzajs/pack createPackWorkers, zorzajs/pack/worker): the page makes four
// workers, hands their ports to the packer and packs the GLBs of examples/pack-in-browser-check on them, in BC, ETC2
// and ASTC 6 × 6; each pack must equal the one buildPack makes in the page, byte for byte, with the same TOC, stats and
// warnings. Also checked: the page's thread keeps running while the workers pack (its longest stall during a worker
// build, against the whole synchronous build); no worker fails; a refusal arrives as the GlbError buildPack throws;
// transferInputs detaches the caller's buffers.
// With an origin (--mode origin) the page starts the worker entry itself as a module worker. In an opaque-origin frame
// (tools/serve.ts --mode opaque, the default) a page can start workers from blob: URLs only, and Chrome refuses a
// module worker from a blob: URL there ("Refused to cross-origin redirects of the top-level worker script"), so each
// worker is a classic blob: script that imports the entry with import() and holds the messages that arrive first.
// Run with
//   node tools/build.ts && node bench/gen/pack-in-browser-check.ts dist/examples/pack-worker-check
//   node tools/shot.ts --page examples/pack-worker-check/index.html
//   node tools/shot.ts --page examples/pack-worker-check/index.html --mode origin
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero. The page needs no GPU.

import { buildPack, GlbError, type PackBuildOptions, type PackInput, type PackResult } from '../../src/pack/index.ts';
import { createPackWorkers } from '../../src/pack/workers.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
Object.assign(globalThis, { __zorza: harness });

const failures: string[] = [];
const check = (ok: boolean, message: string): void => {
  if (!ok) failures.push(message);
};

const WORKERS = 4;

async function fetchBytes(file: string): Promise<Uint8Array> {
  const r = await fetch(file);
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status} (write it with node bench/gen/pack-in-browser-check.ts dist/examples/pack-worker-check)`);
  return new Uint8Array(await r.arrayBuffer());
}

/**
 * A pack worker the page owns: the entry itself, or where the origin is opaque a classic blob: script that imports it.
 * The entry serves on import; until then the script holds the messages that arrive and hands them on in order, and a
 * failed import is raised as the worker's error.
 */
function packWorker(): Worker {
  const entry = new URL('../../src/pack/worker.ts', import.meta.url);
  if (self.origin !== 'null') return new Worker(entry, { type: 'module' });
  const source = `const held = [], hold = (event) => held.push(event.data);
addEventListener('message', hold);
import(${JSON.stringify(entry.href)}).then(() => {
  removeEventListener('message', hold);
  for (const data of held) dispatchEvent(new MessageEvent('message', { data }));
}, (error) => setTimeout(() => { throw error; }));`;
  return new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The longest time the page's thread went without running a task while `work` ran, in ms. */
async function longestStall<T>(work: () => Promise<T>): Promise<{ value: T; stallMs: number }> {
  let last = performance.now(), worst = 0, running = true;
  const channel = new MessageChannel();
  channel.port1.onmessage = (): void => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
    if (running) channel.port2.postMessage(0);
  };
  channel.port2.postMessage(0);
  try {
    return { value: await work(), stallMs: worst };
  } finally {
    running = false;
    channel.port1.close();
  }
}

async function main(): Promise<void> {
  const spec = JSON.parse(new TextDecoder().decode(await fetchBytes('inputs.json'))) as { inputs: Omit<PackInput, 'bytes'>[]; options: PackBuildOptions };
  const files = await Promise.all(spec.inputs.map((i) => fetchBytes(i.file)));
  const inputs: PackInput[] = spec.inputs.map((input, k) => ({ ...input, bytes: files[k] }));

  const workers = Array.from({ length: WORKERS }, packWorker), workerErrors: string[] = [];
  const packer = createPackWorkers(workers, { onWorkerError: (index, error) => workerErrors.push(`worker ${index}: ${error.message}`) });
  const runs: Record<string, unknown>[] = [];
  try {
    for (const [name, options] of [
      ['bc', spec.options],
      ['etc2', { ...spec.options, compress: ['etc2'] }],
      ['astc 6x6', { ...spec.options, compress: ['astc'], astcBlock: [6, 6] }],
    ] as [string, PackBuildOptions][]) {
      let started = performance.now();
      const sync = buildPack(inputs, options);
      const syncMs = performance.now() - started;
      started = performance.now();
      const { value: built, stallMs } = await longestStall(() => packer.build(inputs, options));
      const workerMs = performance.now() - started;
      check(sameBytes(built.bytes, sync.bytes), `${name}: the workers' pack differs from buildPack's (${built.bytes.length} and ${sync.bytes.length} bytes)`);
      check(same(built.toc, sync.toc), `${name}: the TOCs differ`);
      check(same(built.stats, sync.stats), `${name}: the stats differ`);
      check(same(built.warnings, sync.warnings), `${name}: warnings ${JSON.stringify(built.warnings)}, buildPack's ${JSON.stringify(sync.warnings)}`);
      check((sync.toc.textures ?? []).some((t) => (t.variants ?? []).length > 0), `${name}: no texture has a variant`);
      // The whole synchronous build is one stall; a stall a quarter of it or 250 ms means the page waited on the pack.
      check(stallMs < Math.max(250, syncMs / 4), `${name}: the page's thread stalled ${Math.round(stallMs)} ms during the worker build (the synchronous build took ${Math.round(syncMs)} ms)`);
      runs.push({ name, bytes: built.bytes.length, syncMs: Math.round(syncMs), workerMs: Math.round(workerMs), stallMs: Math.round(stallMs) });
    }

    // A refusal arrives as itself.
    const bad = [{ file: 'x.glb', bytes: new Uint8Array(4) }];
    let expected: Error | null = null, got: Error | null = null;
    try { buildPack(bad); } catch (e) { expected = e as Error; }
    try { await packer.build(bad); } catch (e) { got = e as Error; }
    check(got instanceof GlbError && got.message === expected?.message, `a refusal arrived as ${String(got)}, buildPack threw ${String(expected)}`);

    // transferInputs moves the bytes: the caller's buffer is detached once build() returns.
    const moved = files[0].slice();
    const pending = packer.build([{ ...inputs[0], bytes: moved }], { ...spec.options, transferInputs: true });
    check(moved.byteLength === 0, 'transferInputs left the caller\'s bytes in place');
    const one: PackResult = await pending;
    check(sameBytes(one.bytes, buildPack([inputs[0]], spec.options).bytes), 'the pack of moved inputs differs');
  } finally {
    packer.dispose();
    for (const worker of workers) worker.terminate();
  }
  check(workerErrors.length === 0, `workers failed: ${workerErrors.join('; ')}`);

  harness.stats = {
    origin: self.origin === 'null' ? 'opaque' : 'own', workers: WORKERS, runs,
    checks: failures.length === 0 ? 'pass' : failures,
  };
  const out = document.getElementById('out');
  if (out) out.textContent = JSON.stringify(harness.stats, null, 2);
  if (failures.length > 0) harness.error = failures.join('; ');
  harness.ready = true;
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  harness.ready = true;
}).finally(() => {
  // The harness waits for frames to advance.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
