// Packing on pack workers (src/pack/workers.ts, src/pack/worker.ts) with real worker threads behind MessageChannel
// ports: the pack buildPack makes, byte for byte, with its warnings and stats, for any number of ports and any band
// size; refusals that arrive as themselves; ports that fail in every way the contract names, reported, with their band
// redone; a build that cannot go on refused with a PackError; dispose; and a program that ends with nothing to wait for.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { packCheckFiles } from '../../bench/gen/pack-in-browser-check.ts';
import { PackError } from '../../src/asset/pack-format.ts';
import { buildPack, preparePack, type PackInput, type PackResult } from '../../src/pack/build.ts';
import { GlbError } from '../../src/pack/glb.ts';
import { PACK_PROTOCOL, shapeWords } from '../../src/pack/protocol.ts';
import { BUILD_BOUND_MS, createPackWorkers, type PackWorkerPort, type PackWorkers, type PackWorkersBuildOptions, type PackWorkersOptions } from '../../src/pack/workers.ts';
import { runProbe } from '../support/probe-process.ts';
import { fakePng, GltfBuilder, grid, simpleGlb } from './fixtures.ts';
import { rgbaPng } from './png-encode.ts';
import type { WorkerMode } from './pack-worker-node.ts';
import { textureGlb } from './texture-glb.ts';

const WORKER = new URL('./pack-worker-node.ts', import.meta.url);
const GLB = textureGlb();
const ONE: PackInput[] = [{ file: 'm.glb', bytes: GLB }];

/** Ports to fresh pack workers, one a mode, once each serves; closed and terminated after the test. */
async function ports(t: TestContext, modes: readonly WorkerMode[]): Promise<PackWorkerPort[]> {
  const out: MessagePort[] = [], workers: Worker[] = [];
  for (const mode of modes) {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(WORKER, { workerData: { port: port2, mode }, transferList: [port2] });
    worker.on('error', () => { /* 'encode-throw' ends its worker with an uncaught error, as the test means it to. */ });
    out.push(port1);
    workers.push(worker);
  }
  t.after(async () => {
    for (const port of out) port.close();
    await Promise.all(workers.map((w) => w.terminate()));
  });
  await Promise.all(workers.map((w) => new Promise((resolve) => w.once('message', resolve))));
  return out as unknown as PackWorkerPort[];
}

/** A pool on fresh workers that records what it reports, disposed after the test. */
async function pool(t: TestContext, modes: readonly WorkerMode[], options: PackWorkersOptions = {}): Promise<{ packer: PackWorkers; failed: [number, Error][] }> {
  const failed: [number, Error][] = [];
  const packer = createPackWorkers(await ports(t, modes), { ...options, onWorkerError: (index, error) => failed.push([index, error]) });
  t.after(() => packer.dispose());
  return { packer, failed };
}

const honest = (n: number): WorkerMode[] => Array.from({ length: n }, () => 'honest');

/** `a` and `b` are the same pack: bytes, table of contents, stats and warnings. */
function same(a: PackResult, b: PackResult, what: string): void {
  assert.ok(Buffer.from(a.bytes).equals(Buffer.from(b.bytes)), `${what}: the packs differ`);
  assert.deepEqual(a.toc, b.toc, what);
  assert.deepEqual(a.stats, b.stats, what);
  assert.deepEqual(a.warnings, b.warnings, what);
}

/** The rejection of `p`. */
async function refusal(p: Promise<unknown>): Promise<Error> {
  try { await p; } catch (e) { return e as Error; }
  assert.fail('no refusal');
}

const check = packCheckFiles().glbs;
const SETS: [string, PackInput[], PackWorkersBuildOptions][] = [
  ['BC', ONE, { compress: ['bc'] }],
  ['ETC2', ONE, { compress: ['etc2'] }],
  ['ASTC 6 × 6 (4 × 4 for the image it does not fit)', ONE, { compress: ['astc'], astcBlock: [6, 6] }],
  ['BC, ASTC 8 × 8 and ETC2', ONE, { compress: ['bc', 'astc', 'etc2'], astcBlock: [8, 8] }],
  ['an impostor, foliage and a door, ETC2', [
    { file: 'room.glb', bytes: check['room.glb'], impostor: { grid: 4, tile: 32 } },
    { file: 'foliage.glb', bytes: check['foliage.glb'] },
    { file: 'door.glb', bytes: check['door.glb'], nodes: ['DoorHinge'] },
  ], { compress: ['etc2'] }],
];
const REFERENCE = SETS.map(([, inputs, options]) => buildPack(inputs, options));

// Ports and band sizes: 4,096 texels leave a short last band in most levels (the 96 × 72 colour image's level 0 is
// bands of 40 and 32 rows in BC, of 42 and 30 in ASTC 6 × 6), which waits with the small levels for a batch; one texel
// makes every block row a band, and every batch bands put together.
for (const [n, bandTexels] of [[1, 4096], [2, 1], [3, undefined], [7, 4096]] as const) {
  test(`${n} port${n > 1 ? 's' : ''}, bands of ${bandTexels ?? 'the default'} texels: buildPack's pack, byte for byte`, async (t) => {
    const { packer, failed } = await pool(t, honest(n), { bandTexels });
    for (let s = 0; s < SETS.length; s++) {
      const [name, inputs, options] = SETS[s];
      same(await packer.build(inputs, options), REFERENCE[s], name);
    }
    assert.deepEqual(failed, []);
  });
}

/**
 * A GLB of one mesh whose primitives each have a material of 12 textures, one a slot (colour, data and normal maps), in
 * turn from `sides`: each texture its own PNG of that size, its texels its own.
 */
function texturesGlb(sides: readonly (readonly [number, number])[]): Uint8Array {
  const g = new GltfBuilder();
  let next = 0;
  const tex = (): { index: number } => {
    const [w, h] = sides[next % sides.length], px = new Uint8Array(w * h * 4);
    for (let i = 0; i < px.length; i++) px[i] = (next * 31 + i * 7) & 255;
    next++;
    return { index: g.texture(g.image(rgbaPng(w, h, px), 'image/png', `t${next}`)) };
  };
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TANGENT: g.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'),
  };
  const primitives = [];
  for (let p = 0; next < sides.length; p++) {
    const material = g.material({
      name: `m${p}`,
      pbrMetallicRoughness: { baseColorTexture: tex(), metallicRoughnessTexture: tex() },
      normalTexture: tex(), occlusionTexture: tex(), emissiveTexture: tex(), emissiveFactor: [1, 1, 1],
      extensions: {
        KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatTexture: tex(), clearcoatRoughnessTexture: tex(), clearcoatNormalTexture: tex() },
        KHR_materials_specular: { specularTexture: tex(), specularColorTexture: tex() },
        KHR_materials_transmission: { transmissionFactor: 1, transmissionTexture: tex() },
        KHR_materials_volume: { thicknessFactor: 1, thicknessTexture: tex() },
      },
    });
    primitives.push({ attributes, material });
  }
  g.scene([g.node({ name: 'n', mesh: g.mesh({ name: 'm', primitives }) })]);
  return g.glb();
}

/** The least budget.bytes, one for every input, with which buildPack takes `inputs`: every charge is made by preparePack. */
function leastBudget(inputs: PackInput[], options: PackWorkersBuildOptions): number {
  const fits = (bytes: number): boolean => {
    try { preparePack(inputs, { ...options, budget: { bytes } }); } catch (e) { if (e instanceof GlbError) return false; throw e; }
    return true;
  };
  let lo = 0, hi = 2 ** 31;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// Thousands of textures too small for a batch, or with no variant at all, and some that fill batches of their own: thin
// ones, whose narrow levels pay for whole blocks, and ones a band past a batch.
const MANY = texturesGlb([
  ...Array.from({ length: 1500 }, () => [1, 1] as const), ...Array.from({ length: 1200 }, () => [4, 4] as const),
  ...Array.from({ length: 96 }, () => [8, 8] as const), ...[[60, 64], [64, 64], [68, 68], [4, 1024], [1024, 4]].flatMap((s) => [s, s, s] as [number, number][]),
]);

test('workers never refuse what buildPack takes: thousands of tiny textures, at the least budget buildPack takes, and one byte less', async (t) => {
  const { packer, failed } = await pool(t, honest(3));
  const { packer: banded } = await pool(t, honest(2), { bandTexels: 1 });
  for (const [name, inputs, options] of [
    ['BC', [{ file: 'many.glb', bytes: MANY }], { compress: ['bc'] }],
    ['BC, ASTC 4 × 4 and ETC2', [{ file: 'many.glb', bytes: MANY }], { compress: ['bc', 'astc', 'etc2'] }],
    ['two inputs, the budget tight on one', [{ file: 'many.glb', bytes: MANY }, { file: 'm.glb', bytes: GLB }], { compress: ['etc2'] }],
  ] as [string, PackInput[], PackWorkersBuildOptions][]) {
    const bytes = leastBudget(inputs, options), at: PackWorkersBuildOptions = { ...options, budget: { bytes } };
    const reference = buildPack(inputs, at);
    t.diagnostic(`${name}: ${reference.stats.textureVariants.length} textures with variants, budget ${bytes} bytes`);
    same(await packer.build(inputs, at), reference, name);
    same(await banded.build(inputs, at), reference, `${name}, bands of one block row`);
    // One byte less: buildPack refuses, and so do the workers, with its GlbError.
    const under: PackWorkersBuildOptions = { ...options, budget: { bytes: bytes - 1 } };
    let expected: Error | undefined;
    try { buildPack(inputs, under); } catch (e) { expected = e as Error; }
    assert.ok(expected instanceof GlbError, name);
    const e = await refusal(packer.build(inputs, under));
    assert.ok(e instanceof GlbError, `${name}: ${e}`);
    assert.equal(e.message, expected.message, name);
  }
  assert.deepEqual(failed, []);
});

test('a builder cannot make the calling thread hold more than the inputs\' budgets: the heap between full collections', async (t) => {
  const r = await runProbe(['--expose-gc', fileURLToPath(new URL('./workers-heap-probe.ts', import.meta.url))]);
  assert.equal(r.status, 0, r.stderr);
  interface Held { name: string; limit: number; batches: number; counted: number; buffers: number; grew: number; heldRefused: string; pastRefused: string; pastReported: string[] }
  interface Tiny { refused: string; reported: string[]; grew: number | null }
  const [astc, many, tiny] = JSON.parse(r.stdout.trim().split('\n').pop()!) as [Held, Held, Tiny];
  for (const { name, limit, batches, counted, buffers, grew, heldRefused, pastRefused, pastReported } of [astc, many]) {
    t.diagnostic(`${name}: ${batches} batches, counted ${counted} of ${limit} bytes, the heap grew ${grew} (${(grew / counted * 100).toFixed(1)}% of the count)`);
    // Every batch held when the heap is measured: at least their buffers, never more than the pool counted.
    assert.ok(grew >= buffers, `${name}: grew ${grew}, below the batches' own ${buffers} bytes: they were not held`);
    assert.ok(grew <= counted && counted <= limit, `${name}: grew ${grew}, counted ${counted}, limit ${limit}`);
    assert.equal(heldRefused, 'pack workers are disposed');
    // One batch more is refused, its cost the count of every batch with it.
    const past = new RegExp(`^pack worker 0 sent batches of ${counted + counted / batches} bytes, past the ${limit} the inputs' budgets allow$`);
    assert.match(pastRefused, /^pack workers lost the worker that held the build: pack worker 0 sent batches of/);
    assert.equal(pastReported.length, 1);
    assert.match(pastReported[0], past);
  }
  assert.equal(tiny.grew, null);
  assert.equal(tiny.refused, 'pack workers lost the worker that held the build: pack worker 0 sent a malformed reply');
  assert.deepEqual(tiny.reported, ['pack worker 0 sent a malformed reply']);
});

test('builds asked for together run one after another and each gives its own pack', async (t) => {
  const { packer } = await pool(t, honest(3));
  const results = await Promise.all(SETS.map(([, inputs, options]) => packer.build(inputs, options)));
  results.forEach((r, s) => same(r, REFERENCE[s], SETS[s][0]));
});

test('transferInputs moves the input bytes: the caller\'s buffers are detached when build() returns, the pack the same', async (t) => {
  const { packer } = await pool(t, honest(2));
  const copied = GLB.slice(), moved = GLB.slice();
  const first = packer.build([{ file: 'm.glb', bytes: copied }], { compress: ['bc'] });
  // Behind the first build, so still waiting, and already moved.
  const second = packer.build([{ file: 'm.glb', bytes: moved }], { compress: ['bc'], transferInputs: true });
  assert.equal(moved.byteLength, 0);
  assert.equal(copied.byteLength, GLB.byteLength);
  same(await first, REFERENCE[0], 'copied');
  same(await second, REFERENCE[0], 'moved');
  assert.ok(Buffer.from(copied).equals(Buffer.from(GLB)), 'the copied bytes are the caller\'s still');
});

test('a refusal of the input arrives as itself, its class and message those of buildPack', async (t) => {
  const { packer, failed } = await pool(t, honest(2));
  const sync = (inputs: PackInput[], options: PackWorkersBuildOptions): Error => {
    try { buildPack(inputs, options); } catch (e) { return e as Error; }
    assert.fail('buildPack took it');
  };
  const cases: [string, PackInput[], PackWorkersBuildOptions][] = [
    ['not a GLB', [{ file: 'x.glb', bytes: new Uint8Array(4) }], {}],
    ['past its budget', ONE, { compress: ['bc'], budget: { bytes: 1000 } }],
    ['a budget that is no number', ONE, { budget: { bytes: -1 } }],
    ['an unknown compression', ONE, { compress: ['pvrtc' as 'bc'] }],
  ];
  for (const [name, inputs, options] of cases) {
    const expected = sync(inputs, options), e = await refusal(packer.build(inputs, options));
    assert.equal(e.constructor, expected.constructor, name);
    assert.equal(e.message, expected.message, name);
    assert.ok(e instanceof PackError, name);
  }
  assert.ok((await refusal(packer.build(cases[0][1], {}))) instanceof GlbError);
  // A PNG the packer cannot decode is a warning, as in buildPack.
  const broken: PackInput[] = [{ file: 'b.glb', bytes: simpleGlb({ ...grid(1), image: fakePng(8, 8) }) }];
  same(await packer.build(broken, { compress: ['bc'] }), buildPack(broken, { compress: ['bc'] }), 'an image that is no PNG');
  assert.deepEqual(failed, []);
});

test('arguments that are no array of PackInput, holes among them, are refused alike by buildPack and the workers', async (t) => {
  const { packer, failed } = await pool(t, honest(1));
  const variant = { image: 'colour', file: 'c.ktx2', bytes: new Uint8Array(8) };
  const volume = { name: 'v', file: 'v.bin', bytes: new Uint8Array(8), width: 1, height: 1, depth: 1 };
  for (const [name, inputs, message] of [
    ['inputs that are no array', 'm.glb', 'a build takes an array of PackInput'],
    ['a hole for an input', [, ONE[0]], 'input 0 is not a PackInput'],
    ['null for an input', [ONE[0], null], 'input 1 is not a PackInput'],
    ['bytes that are no Uint8Array', [{ file: 'm.glb', bytes: [1, 2] }], 'input 0 has bytes that are not a Uint8Array'],
    ['textureVariants that are no array', [{ ...ONE[0], textureVariants: variant }], 'input 0 has textureVariants that are not an array'],
    ['a hole for a texture variant', [{ ...ONE[0], textureVariants: [, variant] }], 'input 0 has a texture variant 0 that is not an object'],
    ['null for a texture variant', [{ ...ONE[0], textureVariants: [null] }], 'input 0 has a texture variant 0 that is not an object'],
    ['a texture variant whose bytes are no Uint8Array', [{ ...ONE[0], textureVariants: [{ ...variant, bytes: 'x' }] }], 'input 0 has a texture variant 0 whose bytes are not a Uint8Array'],
    ['a hole for a volume', [{ ...ONE[0], volumes: [volume, ,] }], 'input 0 has a volume 1 that is not an object'],
    ['volumes that are no array', [{ ...ONE[0], volumes: 7 }], 'input 0 has volumes that are not an array'],
  ] as const) {
    let sync: unknown;
    try { buildPack(inputs as never); } catch (e) { sync = e; }
    assert.ok(sync instanceof PackError && !(sync instanceof GlbError), `${name}: buildPack threw ${String(sync)}`);
    assert.equal(sync.message, message, name);
    const e = await refusal(packer.build(inputs as never));
    assert.ok(e instanceof PackError && !(e instanceof GlbError), `${name}: ${String(e)}`);
    assert.equal(e.message, message, name);
  }
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'after the refusals');
  assert.deepEqual(failed, []);
  const [p] = await ports(t, ['honest']);
  assert.throws(() => createPackWorkers([p], null as never), (e: unknown) => e instanceof PackError && e.message === 'createPackWorkers takes its options as an object');
});

test('an option of the wrong kind is refused alike by buildPack and the workers, and the worker stays in the pool', async (t) => {
  const { packer, failed } = await pool(t, honest(1));
  const values: [string, unknown][] = [
    ['null', null], ['a string', 'bc'], ['a number', 7], ['an object', {}], ['an array-like', { length: 1, 0: 'bc' }], ['a holed array', [, 'bc']],
    ['a BigInt', 1n], ['an object with no prototype', Object.create(null)],
  ];
  const cases: [string, unknown][] = [['options', null], ['options', 'x']];
  for (const key of ['order', 'smallImageBytes', 'nodeAnimation', 'compress', 'astcBlock', 'encode', 'imageFallback', 'codecs', 'budget']) {
    for (const [, value] of values) cases.push([key, { [key]: value }]);
  }
  cases.push(['codecs', { codecs: { inflate: 'x' } }], ['budget', { budget: { bytes: Object.create(null) } }], ['budget', { budget: { steps: -1 } }]);
  for (const [key, options] of cases) {
    const name = `${key}: ${String(options === null ? null : typeof options === 'object' ? JSON.stringify(options, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)) : options)}`;
    let expected: unknown = null, reference: PackResult | null = null;
    try { reference = buildPack(ONE, options as never); } catch (e) { expected = e; }
    // Of these values only a number is an option's kind (smallImageBytes's), and only objects some others' (codecs, budget).
    if (['options', 'order', 'nodeAnimation', 'compress', 'astcBlock', 'encode', 'imageFallback'].includes(key) || (key === 'smallImageBytes' && typeof (options as { smallImageBytes: unknown }).smallImageBytes !== 'number')) {
      assert.ok(expected !== null, `${name}: buildPack took it`);
    }
    if (expected !== null) {
      assert.ok(expected instanceof PackError, `${name}: buildPack threw ${String(expected)}`);
      const e = await refusal(packer.build(ONE, options as never));
      assert.equal(e.constructor, expected.constructor, name);
      assert.equal(e.message, expected.message, name);
    } else if (key === 'encode' || key === 'codecs') {
      // Functions, which stay with buildPack.
      assert.match((await refusal(packer.build(ONE, options as never))).message, /^PackBuildOptions.encode and PackBuildOptions.codecs stay with buildPack/, name);
    } else {
      same(await packer.build(ONE, options as never), reference!, name);
    }
  }
  // The worker refused nothing itself, failed in nothing, and builds the next build.
  assert.deepEqual(failed, []);
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'after the refusals');
  assert.throws(() => buildPack(ONE, { compress: 'bc' as never }), (e: unknown) => e instanceof PackError && !(e instanceof GlbError));
});

test('options the workers cannot take, and arguments that are not a build, are refused with a PackError', async (t) => {
  const { packer } = await pool(t, honest(1));
  for (const [name, inputs, options] of [
    ['encode', ONE, { encode: () => [] }],
    ['codecs', ONE, { codecs: {} }],
    ['inputs that are no array', 'm.glb', {}],
    ['bytes that are no Uint8Array', [{ file: 'm.glb', bytes: [1, 2, 3] }], {}],
    ['a function in the options', ONE, { compress: ['bc'], order: () => 0 }],
  ] as const) {
    const e = await refusal(packer.build(inputs as never, options as never));
    assert.ok(e instanceof PackError && !(e instanceof GlbError), `${name}: ${e}`);
  }
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'after the refusals');
  const [p] = await ports(t, ['honest']);
  assert.throws(() => createPackWorkers([]), PackError);
  assert.throws(() => createPackWorkers([p], { timeoutMs: 0 }), PackError);
  assert.throws(() => createPackWorkers([p], { bandTexels: 0.5 }), PackError);
  assert.throws(() => createPackWorkers([p], { bandTexels: 1.5 }), PackError);
  assert.throws(() => createPackWorkers([p], { onWorkerError: 1 as never }), PackError);
  assert.throws(() => createPackWorkers([p, p]), PackError);
});

// A port that encodes one band wrongly fails and is reported; its band is made again on the builder, and the pack is
// the same. Port 0 builds; the misbehaving port 1 takes the first band while port 0 still cuts.
for (const [mode, what, reported] of [
  ['short-blocks', 'sends blocks one byte short', /^pack worker 1 sent a malformed reply$/],
  ['encode-wrong-id', 'answers another request', /^pack worker 1 sent a malformed reply$/],
  ['encode-error', 'fails with an error that is no refusal', /^pack worker 1 failed: the encoder broke$/],
  ['encode-silent', 'stays silent', /^pack worker 1 did not answer within 2000 ms$/],
  ['encode-exit', 'exits', /^pack worker 1 closed its port$/],
  ['encode-throw', 'throws', /^pack worker 1 closed its port$/],
] as const) {
  test(`a port that ${what} while it encodes a band fails, is reported once, and its band is made again`, async (t) => {
    const { packer, failed } = await pool(t, ['honest', mode, 'honest'], { timeoutMs: 2000 });
    same(await packer.build(SETS[3][1], SETS[3][2]), REFERENCE[3], mode);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(failed.length, 1);
    assert.equal(failed[0][0], 1);
    assert.ok(failed[0][1] instanceof PackError);
    assert.match(failed[0][1].message, reported);
    // The pool goes on without it.
    same(await packer.build(SETS[0][1], SETS[0][2]), REFERENCE[0], `${mode}, again`);
  });
}

// A builder that fails ends the build with a PackError: nothing is encoded on the calling thread.
for (const [mode, what, reported] of [
  ['build-silent', 'stays silent', /^pack worker 0 did not answer within 2000 ms$/],
  ['build-short-band', 'sends a batch one texel short', /^pack worker 0 sent a malformed reply$/],
  ['build-oversize', 'sends more texels than the budget allows', /^pack worker 0 sent batches of \d+ bytes, past the 4194304 the inputs' budgets allow$/],
  ['build-exit', 'exits', /^pack worker 0 closed its port$/],
] as const) {
  test(`a builder that ${what} ends the build with a PackError, and the next build runs on another port`, async (t) => {
    // Bands as large as an image, so that the oversized batch, a whole level, is one a builder may cut.
    const { packer, failed } = await pool(t, [mode, 'honest'], { timeoutMs: 2000, ...(mode === 'build-oversize' ? { bandTexels: 1 << 26 } : {}) });
    const options: PackWorkersBuildOptions = { compress: ['bc'], budget: { bytes: 4 << 20 } };
    const e = await refusal(packer.build(ONE, options));
    assert.ok(e instanceof PackError && !(e instanceof GlbError), String(e));
    assert.match(e.message, /^pack workers lost the worker that held the build: pack worker 0 /);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(failed.length, 1);
    assert.match(failed[0][1].message, reported);
    same(await packer.build(ONE, options), buildPack(ONE, options), `${mode}, after`);
  });
}

test('with no port left a build is refused with a PackError, and so is every build after it', async (t) => {
  const { packer, failed } = await pool(t, ['build-exit']);
  assert.match((await refusal(packer.build(ONE, { compress: ['bc'] }))).message, /^pack workers lost the worker that held the build/);
  const e = await refusal(packer.build(ONE, { compress: ['bc'] }));
  assert.ok(e instanceof PackError);
  assert.equal(e.message, 'no pack worker is left');
  assert.equal(failed.length, 1);
});

test('dispose during a build refuses it, the builds waiting and every build after it', async (t) => {
  // Port 1 never answers its band, with a minute to go: the build is still running when dispose comes.
  const { packer, failed } = await pool(t, ['honest', 'encode-silent'], { timeoutMs: 60_000 });
  const running = packer.build(SETS[3][1], SETS[3][2]), waiting = packer.build(ONE, {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  packer.dispose();
  for (const p of [running, waiting, packer.build(ONE, {})]) {
    const e = await refusal(p);
    assert.ok(e instanceof PackError);
    assert.equal(e.message, 'pack workers are disposed');
  }
  packer.dispose();
  assert.deepEqual(failed, []);
  // Disposed as soon as it is asked: the build request is out, and refused.
  const { packer: other } = await pool(t, honest(1));
  const asked = other.build(ONE, { compress: ['bc'] });
  other.dispose();
  assert.equal((await refusal(asked)).message, 'pack workers are disposed');
});

test('a second build after a success and after a refusal gives the same pack', async (t) => {
  const { packer, failed } = await pool(t, honest(2));
  same(await packer.build(SETS[1][1], SETS[1][2]), REFERENCE[1], 'first');
  assert.ok((await refusal(packer.build([{ file: 'x.glb', bytes: new Uint8Array(4) }], {}))) instanceof GlbError);
  same(await packer.build(SETS[1][1], SETS[1][2]), REFERENCE[1], 'after a refusal');
  same(await packer.build(SETS[2][1], SETS[2][2]), REFERENCE[2], 'another');
  assert.deepEqual(failed, []);
});

test('no timer of the pool keeps a Node program alive: it ends with a build done, or waiting on a silent port', (t) => {
  const pool = fileURLToPath(new URL('../../src/pack/workers.ts', import.meta.url));
  const fixture = fileURLToPath(new URL('./texture-glb.ts', import.meta.url));
  const program = (mode: WorkerMode, finish: string) => `
    import { MessageChannel, Worker } from 'node:worker_threads';
    import { createPackWorkers } from ${JSON.stringify(pool)};
    import { textureGlb } from ${JSON.stringify(fixture)};
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(new URL(${JSON.stringify(WORKER.href)}), { workerData: { port: port2, mode: ${JSON.stringify(mode)} }, transferList: [port2] });
    const packer = createPackWorkers([port1], { timeoutMs: 600_000 });
    const build = packer.build([{ file: 'm.glb', bytes: textureGlb() }], { compress: ['bc'] });
    ${finish}
  `;
  const cases: [string, string][] = [
    // A finished build, its pool never disposed: the program ends once the application lets its worker go.
    [program('honest', `const r = await build; console.log('packed', r.bytes.length); port1.close(); await worker.terminate();`), 'packed'],
    // A build waiting on a port that never answers, with 10 minutes to go: the program ends once the worker is let go.
    [program('build-silent', `build.catch(() => {}); setTimeout(() => { console.log('waiting'); port1.unref(); worker.unref(); }, 200);`), 'waiting'],
  ];
  const dir = mkdtempSync(join(tmpdir(), 'zorza-pack-workers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [k, [code, said]] of cases.entries()) {
    const file = join(dir, `program-${k}.mjs`);
    writeFileSync(file, code);
    const started = performance.now();
    const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^${said}`));
    assert.ok(performance.now() - started < 30_000, `ended after ${Math.round(performance.now() - started)} ms`);
  }
});

test('a failed worker that keeps posting costs the calling thread at most 72 MiB of rss when onWorkerError closes its port', async (t) => {
  // A fresh process: the worker fails at its first reply and then posts 24,708 batches messages of 32 KiB of texels,
  // 772 MiB in all. The pool lets the port go; ending the worker is the application's (onWorkerError).
  const r = await runProbe(['--expose-gc', fileURLToPath(new URL('./workers-drain-probe.ts', import.meta.url)), 'closed']);
  assert.equal(r.status, 0, r.stderr);
  const { messages, before, peak, end, refused } = JSON.parse(r.stdout.trim().split('\n').pop()!) as Record<string, number> & { refused: string };
  const MiB = 2 ** 20;
  t.diagnostic(`${messages} messages: rss ${(before / MiB).toFixed(0)} MiB before, peak +${((peak - before) / MiB).toFixed(0)}, end +${((end - before) / MiB).toFixed(0)} MiB`);
  assert.match(refused, /^pack workers lost the worker that held the build: pack worker 0 sent a malformed reply$/);
  assert.ok(end - before <= 72 * MiB, `rss grew ${((end - before) / MiB).toFixed(0)} MiB, past 72 MiB`);
});

test('a builder that drips the cheapest batches at the default options ends its build within the bound, on a real MessageChannel', async (t) => {
  // Mocked clocks: performance.now gives the deadlines, setInterval runs the watchdog; the messages cross a real channel.
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const TIMEOUT = 120_000, BOUND = BUILD_BOUND_MS;
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  const failed: string[] = [];
  const packer = createPackWorkers([port1 as unknown as PackWorkerPort], { onWorkerError: (_index, error) => failed.push(error.message) });
  t.after(() => packer.dispose());
  // The pool's listener runs first; this one says the reply has been taken.
  let taken: (() => void) | null = null;
  port1.addEventListener('message', () => taken?.());
  const asked = new Promise<number>((resolve) => port2.once('message', (m: { id: number }) => resolve(m.id)));
  const build = packer.build(ONE, { compress: ['bc'] });
  build.catch(() => { /* Read below. */ });
  const id = await asked;
  // Two ASTC 12 × 12 bands of 12 × 336 and 8 × 8: the batch that counts least against the 256 MiB budget, 20,976 bytes.
  const cheapest = (): void => {
    const shapes = shapeWords([{ format: 'astc-12x12-unorm', width: 12, height: 336, channels: 'rgba' }, { format: 'astc-12x12-unorm', width: 8, height: 8, channels: 'rgba' }]);
    const rgba = new Uint8Array((12 * 336 + 64) * 4);
    port2.postMessage({ zorzaPack: PACK_PROTOCOL, type: 'batches', id, batches: [{ shapes, rgba }] }, [shapes.buffer, rgba.buffer]);
  };
  // The clock moves a second at a time, as the watchdog checks: a drip every 119 s, just inside timeoutMs.
  let lived = 0;
  const second = async (): Promise<void> => {
    now += 1000;
    t.mock.timers.tick(1000);
    lived += 1000;
    // onWorkerError is called in a microtask.
    await Promise.resolve();
  };
  while (failed.length === 0 && lived <= BOUND + TIMEOUT) {
    for (let k = 0; k < (TIMEOUT - 1000) / 1000 && failed.length === 0; k++) await second();
    if (failed.length > 0) break;
    const took = new Promise<void>((resolve) => { taken = resolve; });
    cheapest();
    await took;
  }
  t.diagnostic(`the builder held the build ${(lived / 60_000).toFixed(1)} minutes`);
  assert.equal(failed.length, 1, `the builder still held the build after ${(lived / 60_000).toFixed(1)} minutes`);
  assert.ok(lived <= BOUND + 1000, `${lived} ms`);
  assert.equal(failed[0], `pack worker 0 did not prepare its build within ${BOUND} ms`);
  const e = await refusal(build);
  assert.ok(e instanceof PackError, String(e));
  assert.match(e.message, /^pack workers lost the worker that held the build: /);
});

test('a builder that sends a band taller than bandTexels cuts fails, and the honest worker that would encode it stays', async (t) => {
  // One 1024 × 1024 ASTC 4 × 4 band, where bands of 4,096 texels are four block rows of 1,024: on one core it takes far
  // longer than timeoutMs to encode, which would fail the honest worker that took it.
  const { packer, failed } = await pool(t, ['build-tall-band', 'honest'], { bandTexels: 4096, timeoutMs: 3000 });
  const options: PackWorkersBuildOptions = { compress: ['astc'], astcBlock: [4, 4] };
  const e = await refusal(packer.build(ONE, options));
  assert.ok(e instanceof PackError && !(e instanceof GlbError), String(e));
  assert.match(e.message, /^pack workers lost the worker that held the build: pack worker 0 sent a malformed reply$/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(failed.map(([index, error]) => [index, error.message]), [[0, 'pack worker 0 sent a malformed reply']]);
  same(await packer.build(ONE, options), buildPack(ONE, options), 'on the honest worker');
  assert.equal(failed.length, 1);
});

test('a builder that answers every build with an error of no refusal fails once, and the build completes on another port', async (t) => {
  const { packer, failed } = await pool(t, ['build-other', 'honest']);
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'moved to port 1');
  await new Promise((resolve) => setImmediate(resolve));
  // Port 1 prepared what port 0 could not: port 0 was at fault, and fails with its own message.
  assert.deepEqual(failed.map(([index, error]) => [index, error.message]), [[0, 'pack worker 0 failed: the builder broke']]);
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'again');
  assert.equal(failed.length, 1);
  // With no other port nothing shows whose fault it is: the build is refused, and the port stays for the next.
  const { packer: alone, failed: lost } = await pool(t, ['build-other']);
  const e = await refusal(alone.build(ONE, { compress: ['bc'] }));
  assert.ok(e instanceof PackError && !(e instanceof GlbError), String(e));
  assert.equal(e.message, 'pack worker 0 stopped this build with an error that is no refusal, and no other pack worker is left to try it: the builder broke');
  assert.equal((await refusal(alone.build(ONE, { compress: ['bc'] }))).message, e.message);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lost.length, 0);
  // transferInputs moves the inputs however many ports there are: nothing shows either, and the port stays.
  const { packer: moved, failed: movedFailed } = await pool(t, ['build-other', 'honest']);
  const m = await refusal(moved.build([{ file: 'm.glb', bytes: GLB.slice() }], { compress: ['bc'], transferInputs: true }));
  assert.equal(m.message, 'pack worker 0 stopped this build with an error that is no refusal, and its inputs were moved to that worker, so no other can try it: the builder broke');
  same(await moved.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'the next build: port 0 is a suspect, port 1 prepares it');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(movedFailed.map(([index]) => index), [0]);
});

test('a build that makes two builders fail with no refusal is refused, and takes no port with it', async (t) => {
  // Every port fails on poison.glb, as builders would on an input the packer cannot take; the build moves once, then
  // is refused, and both ports stay.
  const { packer, failed } = await pool(t, ['build-poison', 'build-poison', 'build-poison']);
  const poison = packer.build([{ file: 'poison.glb', bytes: GLB }], { compress: ['bc'] });
  const good = [packer.build(ONE, { compress: ['bc'] }), packer.build(ONE, { compress: ['bc'] })];
  const e = await refusal(poison);
  assert.ok(e instanceof PackError && !(e instanceof GlbError), String(e));
  assert.equal(e.message, 'two pack workers failed on this build, the last with: out of memory');
  for (const [k, p] of good.entries()) same(await p, REFERENCE[0], `good build ${k}`);
  // As many poison builds as ports, and more: no port is lost.
  for (let k = 0; k < 4; k++) assert.equal((await refusal(packer.build([{ file: 'poison.glb', bytes: GLB }]))).message, e.message);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(failed, []);
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'after');
  // On one port, a poison build is refused and the port serves the next.
  const { packer: alone, failed: lost } = await pool(t, ['build-poison']);
  assert.match((await refusal(alone.build([{ file: 'poison.glb', bytes: GLB }]))).message, /^pack worker 0 stopped this build/);
  same(await alone.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'one port, after');
  assert.equal(lost.length, 0);
});

test('inputs whose fields are inherited or class getters give the pack buildPack gives, and a getter that throws refuses its build alone', async (t) => {
  const { packer, failed } = await pool(t, honest(2));
  const room = check['room.glb'], door = check['door.glb'], density = Uint8Array.from({ length: 4 * 4 * 2 }, (_, i) => (i * 37) & 255);
  class Volume {
    get name(): string { return 'fog'; }
    get file(): string { return 'fog.raw'; }
    get bytes(): Uint8Array { return density; }
    get width(): number { return 4; }
    get height(): number { return 4; }
    get depth(): number { return 2; }
  }
  class Input {
    get file(): string { return 'room.glb'; }
    get bytes(): Uint8Array { return room; }
    get impostor(): { grid: number; tile: number } { return Object.create({ grid: 4, tile: 32 }); }
    get volumes(): Volume[] { return [new Volume()]; }
  }
  const inherited = Object.create({ file: 'door.glb', bytes: door, nodes: ['DoorHinge'] });
  const inputs = [new Input(), inherited] as unknown as PackInput[];
  const plain: PackInput[] = [
    { file: 'room.glb', bytes: room, impostor: { grid: 4, tile: 32 }, volumes: [{ name: 'fog', file: 'fog.raw', bytes: density, width: 4, height: 4, depth: 2 }] },
    { file: 'door.glb', bytes: door, nodes: ['DoorHinge'] },
  ];
  const reference = buildPack(plain, { compress: ['etc2'] });
  same(buildPack(inputs, { compress: ['etc2'] }), reference, 'buildPack, the same inputs');
  same(await packer.build(inputs, { compress: ['etc2'] }), reference, 'the pool');
  // A getter that throws: its own error, at once, and the pool takes the next build.
  const broke = new RangeError('the getter broke');
  const throwing = Object.create(null, { file: { value: 'm.glb' }, bytes: { get: () => { throw broke; } } });
  assert.equal(await refusal(packer.build([throwing])), broke);
  same(await packer.build(ONE, { compress: ['bc'] }), REFERENCE[0], 'after the getter that threw');
  assert.deepEqual(failed, []);
});

test('a pool made without onWorkerError warns once a program, in the development copy, that failed workers are the application\'s to end', (t) => {
  const pool = fileURLToPath(new URL('../../src/pack/workers.ts', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'zorza-pack-warn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'program.mjs');
  const port = '{ postMessage() {}, addEventListener() {}, removeEventListener() {} }';
  writeFileSync(file, `
    import { createPackWorkers } from ${JSON.stringify(pool)};
    createPackWorkers([${port}], { onWorkerError: () => {} });
    createPackWorkers([${port}]);
    createPackWorkers([${port}]);
  `);
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const warnings = r.stderr.split('\n').filter((line) => line.startsWith('[zorza] createPackWorkers has no onWorkerError'));
  assert.equal(warnings.length, 1, r.stderr);
  assert.match(warnings[0], /stays queued outside the JS heap until its port is closed\. Terminate the worker, or close its port, in onWorkerError\.$/);
});
