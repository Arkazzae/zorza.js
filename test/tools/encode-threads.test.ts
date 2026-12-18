// Block encoding on worker threads for the pack CLI (tools/pack/encode-threads.ts): the same pack, byte for byte, for
// every thread count and for the in-thread default, and bands of block rows that join to a level's blocks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildPack, type BuildOptions } from '../../src/pack/build.ts';
import { encodeJob, type EncodeJob } from '../../src/pack/texture-variants.ts';
import { bandsOf, encodeThreads } from '../../tools/pack/encode-threads.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { rampPixels as pixels, textureGlb } from '../pack/texture-glb.ts';

const GLB = textureGlb();
const OPTIONS: BuildOptions = { compress: ['bc', 'astc', 'etc2'], astcBlock: [6, 6], codecs: nodeCodecs };

test('bands of whole block rows join to the level\'s blocks, in every family, partial blocks included', () => {
  const rgba = pixels(36, 30, 9);
  for (const [format, channels] of [['bc7-rgba-unorm-srgb', 'rgba'], ['bc5-rg-unorm', 'rgba'], ['etc2-rgba8unorm', 'rgba'], ['eac-rg11unorm', 'rgba'], ['astc-6x6-unorm', 'rg'], ['astc-12x10-unorm-srgb', 'rgba']] as const) {
    const job: EncodeJob = { format, rgba, width: 36, height: 30, channels };
    const whole = encodeJob(job);
    for (const rows of [1, 2, 3]) {
      const parts = bandsOf(job, rows).map(encodeJob);
      const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) { joined.set(p, o); o += p.length; }
      assert.deepEqual(joined, whole, `${format}, ${rows} block rows a band`);
    }
  }
});

test('the same pack for every thread count and for the in-thread default', async () => {
  const reference = buildPack([{ file: 'm.glb', bytes: GLB }], OPTIONS);
  assert.deepEqual(reference.toc.textures.map((t) => t.variants?.length), [3, 3, 3]);
  for (const n of [1, 2, 3, 8]) {
    const threads = encodeThreads(n);
    try {
      const r = buildPack([{ file: 'm.glb', bytes: GLB }], { ...OPTIONS, encode: threads.run });
      assert.equal(Buffer.compare(Buffer.from(r.bytes), Buffer.from(reference.bytes)), 0, `${n} threads`);
    } finally {
      await threads.close();
    }
  }
  assert.throws(() => encodeThreads(0), /^Error: encodeThreads: 0 is not a positive whole number of threads$/);
});

test('an encoder\'s error on a worker thread reaches the caller as it would from the calling thread', async () => {
  // Texels missing from the last rows: the last band's encoder refuses it.
  const job: EncodeJob = { format: 'etc2-rgb8unorm', rgba: pixels(64, 64, 4).subarray(0, 64 * 62 * 4), width: 64, height: 64, channels: 'rgba' };
  const inThread = (() => { try { encodeJob(job); } catch (e) { return e as Error; } return null; })();
  assert.ok(inThread !== null);
  const threads = encodeThreads(3);
  try {
    assert.throws(() => threads.run([job]), (e: Error) => e.constructor === inThread.constructor && /^encodeEtc2Rgb: expected \d+ bytes \(4 per texel of 64 × \d+\), got \d+$/.test(e.message));
    // The workers still encode what is right.
    const right = { ...job, rgba: pixels(64, 64, 4) };
    assert.deepEqual(threads.run([right]), [encodeJob(right)]);
  } finally {
    await threads.close();
  }
});

test('the CLI encodes on --threads threads, with the bytes of buildPack in the calling thread', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zorza-threads-'));
  try {
    await writeFile(join(dir, 'm.glb'), GLB);
    const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'pack.ts');
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: dir });
    const reference = buildPack([{ file: 'm.glb', bytes: GLB }], OPTIONS).bytes;
    for (const n of ['2', '4']) {
      const r = run('m.glb', '--compress', 'bc', '--compress', 'astc', '--compress', 'etc2', '--astc-block', '6x6', '--threads', n, '--out', `t${n}.bin`);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(Buffer.compare(await readFile(join(dir, `t${n}.bin`)), Buffer.from(reference)), 0, `--threads ${n}`);
    }
    const bad = run('m.glb', '--compress', 'bc', '--threads', '0', '--out', 'x.bin');
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /^pack: --threads must be a whole number from 1, got 0\nusage:\n/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A worker module for the cases below, written to `dir`: it speaks the protocol of tools/pack/encode-worker.ts. */
async function failingWorker(dir: string, file: string, body: string): Promise<URL> {
  const path = join(dir, file);
  await writeFile(path, body);
  return pathToFileURL(path);
}

test('a worker that stops, never starts or never answers fails the call within its bound, naming the image and the job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zorza-workers-'));
  // As encode-worker.ts, but it exits in the middle of a job named 'exits' and gives no answer to one named 'silent'.
  const protocol = `import { workerData } from 'node:worker_threads';
const { port, signal, index } = workerData;
process.on('exit', () => { Atomics.store(signal, 1 + index, 2); Atomics.add(signal, 0, 1); Atomics.notify(signal, 0); });
Atomics.store(signal, 1 + index, 1);
port.on('message', ({ job }) => { if (job.name === 'exits') process.exit(3); });
`;
  const job = (name: string): EncodeJob => ({ format: 'bc7-rgba-unorm', rgba: pixels(128, 128, 5), width: 128, height: 128, channels: 'rgba', name, level: 2 });
  const fails = async (worker: URL, name: string, bound: number, message: RegExp, options: { startMs?: number; bandMs?: number } = {}): Promise<void> => {
    const threads = encodeThreads(2, { worker, ...options });
    const start = performance.now();
    try {
      assert.throws(() => threads.run([job(name)]), message);
      const took = performance.now() - start;
      assert.ok(took < bound, `${name}: ${Math.round(took)} ms, bound ${bound} ms`);
    } finally {
      await threads.close();
    }
  };
  try {
    const stops = await failingWorker(dir, 'stops.mjs', protocol);
    await fails(stops, 'exits', 5000,
      /^Error: encodeThreads: the worker thread encoding image 'exits', level 2 \(128 × 128 in bc7-rgba-unorm\), block rows \d+ to \d+ stopped without an answer$/);
    await fails(stops, 'silent', 1500 + 5000, /^Error: encodeThreads: the worker thread encoding image 'silent', level 2 .* gave no answer within 1\.5 s$/, { bandMs: 1500 });
    const broken = await failingWorker(dir, 'broken.mjs', 'export const = ;\n');
    await fails(broken, 'leaf', 1500 + 5000, /^Error: encodeThreads: the worker thread for image 'leaf', level 2 .* did not start within 1\.5 s$/, { startMs: 1500 });
    await fails(pathToFileURL(join(dir, 'missing.mjs')), 'leaf', 1500 + 5000, /did not start within 1\.5 s$/, { startMs: 1500 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A single block row large enough to leave the inline path. Only the first worker gets a band.
const singleBand: EncodeJob = { format: 'bc7-rgba-unorm', rgba: pixels(1024, 4, 5), width: 1024, height: 4, channels: 'rgba' };

test('a synchronous failure starting the second worker terminates the first', async t => {
  const terminate = t.mock.method(Worker.prototype, 'terminate');
  let starts = 0;
  const threads = encodeThreads(2, {
    get worker() { return ++starts === 1 ? new URL('data:text/javascript,void%200') : new URL('node:invalid'); },
  });
  try {
    assert.throws(() => threads.run([singleBand]), { code: 'ERR_INVALID_URL_SCHEME' });
    assert.equal(starts, 2);
    assert.equal(terminate.mock.callCount(), 1);
  } finally {
    await threads.close();
  }
});

test('a reply posted between the empty poll and worker exit survives the wake-up', async t => {
  const worker = new URL('data:text/javascript,' + encodeURIComponent(`
    import { workerData } from 'node:worker_threads';
    const { port, signal } = workerData;
    port.once('message', ({ band }) => {
      Atomics.wait(signal, 0, 0);
      port.postMessage({ band, kind: 'glb', error: 'final refusal' });
      Atomics.store(signal, 1, 2);
      Atomics.notify(signal, 1);
    });
  `));
  // Release the worker only after the first empty poll, and resume the caller only after WORKER_GONE.
  const wait = Atomics.wait;
  t.mock.method(Atomics, 'wait', (signal: Int32Array) => {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    assert.notEqual(wait(signal, 1, 0, 10_000), 'timed-out');
  });
  const threads = encodeThreads(2, { worker });
  try {
    assert.throws(() => threads.run([singleBand]), { name: 'GlbError', message: 'final refusal' });
  } finally {
    await threads.close();
  }
});
