// Each input file's budget (BuildOptions.budget, glb.ts chargeBytes and chargeSteps): the reviewer's three files that
// asked for gigabytes from a few hundred bytes are refused before the work, in bounded memory and time measured in a
// process of their own (budget-probe.ts); legitimate files that need much for their size pack inside the defaults; the
// option replaces the defaults either way; and every file is charged on its own.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPack } from '../../src/pack/build.ts';
import { BUDGET_BYTES_FLOOR, GlbError, defaultBudget, parseGlb, readFloatAccessor } from '../../src/pack/glb.ts';
import { PackError } from '../../src/asset/pack-format.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { flatTexture, meshoptFile } from './budget-probe.ts';
import { GltfBuilder, grid } from './fixtures.ts';

const PROBE = fileURLToPath(new URL('./budget-probe.ts', import.meta.url));

interface ProbeResult { result: string; name?: string; message?: string; input: number; ms: number; growthMB: number }
function probe(kind: string, n: number): ProbeResult {
  const r = spawnSync(process.execPath, [PROBE, kind, String(n)], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, `${kind} ${n}: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as ProbeResult;
}

test('a sparse accessor without a view cannot claim 2^26 vertices from 516 bytes: refused before it is read', () => {
  // Before the budget: 3,145,728 vertices took 804 MB and 3.4 s; 2^26 extrapolates to 15 GB and 75 s.
  const r = probe('sparseNoView', 2 ** 26);
  assert.ok(r.input < 600, `${r.input} bytes`);
  assert.equal(r.name, 'GlbError', r.message);
  assert.match(r.message!, /^x\.glb: placing the scene's meshes needs \d+ bytes, bringing the file's total to \d+, over its budget of 268435456 bytes \(PackBuildOptions\.budget\.bytes\)$/);
  assert.ok(r.growthMB < 64 && r.ms < 1000, `${r.growthMB} MB, ${r.ms} ms`);
  // The reviewer's own size is refused the same way.
  const small = probe('sparseNoView', 3_145_728);
  assert.equal(small.name, 'GlbError', small.message);
  assert.ok(small.growthMB < 64 && small.ms < 1000, `${small.growthMB} MB, ${small.ms} ms`);
});

test('EXT_mesh_gpu_instancing with a custom attribute claiming 262,144 instances is refused at its first instance', () => {
  // Before the budget: 728 bytes took 13.7 s and 490 MB, and wrote a 19.6 MB pack.
  const r = probe('instancesByCustom', 262_144);
  assert.equal(r.input, 728);
  assert.equal(r.name, 'GlbError', r.message);
  assert.match(r.message!, /^x\.glb: expanding 262144 instances of nodes\[0\] \('node0'\) \(EXT_mesh_gpu_instancing\) needs \d+ bytes, bringing the file's total to \d+, over its budget of 268435456 bytes/);
  assert.ok(r.growthMB < 64 && r.ms < 1000, `${r.growthMB} MB, ${r.ms} ms`);
});

test('4,096 plain nodes sharing one 1,000-vertex mesh are refused before any is extracted', () => {
  // Before the budget: 202 KB took 66 s (83 s under load) and 550 MB.
  const r = probe('nodeFanout', 4096);
  assert.equal(r.name, 'GlbError', r.message);
  assert.match(r.message!, /^x\.glb: placing the scene's meshes needs \d+ bytes, bringing the file's total to \d+, over its budget of \d+ bytes/);
  assert.ok(r.growthMB < 64 && r.ms < 1500, `${r.growthMB} MB, ${r.ms} ms`);
});

test('legitimate files that need much for their size pack inside the default budget', () => {
  // A 1,024² texture of one colour (about 10 KB of PNG) with its BC7 variant: the decode, the mip chain and the blocks.
  assert.ok(buildPack([{ file: 'flat.glb', bytes: flatTexture(1024) }], { compress: ['bc'], codecs: nodeCodecs }).bytes.length > 0);
  // One sphere-sized mesh placed by 100 nodes, as MetalRoughSpheresNoTextures places one sphere's accessors 102 times.
  assert.ok(buildPack([{ file: 'spheres.glb', bytes: placedGrid(70, 100) }], { codecs: nodeCodecs }).bytes.length > 0);
  // An impostor with its variants on a tiny model: atlases the size of the option, not of the file.
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3'), nor = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nor } }] }) })]);
  assert.ok(buildPack([{ file: 'tri.glb', bytes: g.glb(), impostor: { grid: 8, tile: 64 } }], { compress: ['bc'], codecs: nodeCodecs }).bytes.length > 0);
});

/** A grid of (n + 1)² vertices placed by `nodes` nodes, each with a mesh of its own that names the same accessors. */
function placedGrid(n: number, nodes: number): Uint8Array {
  const g = new GltfBuilder(), m = grid(n);
  const attributes = { POSITION: g.accessor(m.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(m.normals, 'VEC3') };
  const indices = g.accessor(m.indices, 'SCALAR', { componentType: 5125 });
  const roots: number[] = [];
  for (let k = 0; k < nodes; k++) roots.push(g.node({ mesh: g.mesh({ primitives: [{ attributes, indices }] }), translation: [k * 2, 0, 0] }));
  g.scene(roots);
  return g.glb();
}

/** A fan of `n` vertices around vertex 0: its cache order rescores vertex 0's triangles after every one, n² steps. */
function fan(n: number, name = 'fan'): Uint8Array {
  const g = new GltfBuilder();
  g.json.asset.extras = { name };
  const p: number[] = [0, 0, 0], idx: number[] = [];
  for (let i = 1; i < n; i++) p.push(Math.cos(i / n * 6.28), Math.sin(i / n * 6.28), 0);
  for (let i = 1; i + 1 < n; i++) idx.push(0, i, i + 1);
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(p, 'VEC3') }, indices: g.accessor(idx, 'SCALAR', { componentType: 5125 }) }] }) })]);
  return g.glb();
}

test('BuildOptions.budget replaces the defaults, raising or lowering them', () => {
  // Raised: an impostor of a tiny model whose grid rasterises more supersamples than the default steps of a small file.
  const tri = fan(3);
  const grid = 16, tile = 64, steps = grid * grid * (tile * 3) ** 2;
  assert.ok(steps > defaultBudget(tri.length).steps);
  const impostor = { grid, tile };
  assert.throws(() => buildPack([{ file: 'tri.glb', bytes: tri, impostor }], { codecs: nodeCodecs }),
    (e: unknown) => e instanceof GlbError && /^tri\.glb: impostor 16x64 needs \d+ steps, bringing the file's total to \d+, over its budget of 8388608 steps \(PackBuildOptions\.budget\.steps\)$/.test(e.message));
  assert.ok(buildPack([{ file: 'tri.glb', bytes: tri, impostor }], { codecs: nodeCodecs, budget: { steps: 2 * steps } }).bytes.length > 0);
  // Lowered: a triangle's own accessor is more than one byte.
  assert.throws(() => buildPack([{ file: 'tri.glb', bytes: tri }], { codecs: nodeCodecs, budget: { bytes: 1 } }), /^GlbError: tri\.glb: .* needs \d+ bytes, bringing the file's total to \d+, over its budget of 1 bytes/);
  // The defaults grow with the file between their floor and cap.
  assert.deepEqual(defaultBudget(0), { bytes: BUDGET_BYTES_FLOOR, steps: 2 ** 23 });
  assert.deepEqual(defaultBudget(2 ** 20), { bytes: 2 ** 30, steps: 2 ** 30 });
  assert.deepEqual(defaultBudget(2 ** 30), { bytes: 2 ** 31, steps: 2 ** 30 });
});

test('every input file has a budget of its own', () => {
  const one = fan(200);
  // The smallest bytes budget the file packs within, by bisection.
  let lo = 1, hi = 2 ** 30;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    try { buildPack([{ file: 'a.glb', bytes: one }], { codecs: nodeCodecs, budget: { bytes: mid } }); hi = mid; } catch { lo = mid + 1; }
  }
  // Two such files under the same budget each: one shared counter would refuse the second.
  const two = buildPack([{ file: 'a.glb', bytes: one }, { file: 'b.glb', bytes: fan(200, 'other') }], { codecs: nodeCodecs, budget: { bytes: lo } });
  assert.equal(two.toc.models.length, 2);
  assert.throws(() => buildPack([{ file: 'a.glb', bytes: one }], { codecs: nodeCodecs, budget: { bytes: lo - 1 } }), GlbError);
});

test('a budget option that is not a non-negative integer is refused before any input is read', () => {
  const junk = new Uint8Array([1, 2, 3]);
  for (const budget of [{ bytes: -1 }, { bytes: 1.5 }, { steps: Number.NaN }, { steps: 2 ** 60 }, { bytes: '5' as unknown as number }]) {
    assert.throws(() => buildPack([{ file: 'x.glb', bytes: junk }], { budget }),
      (e: unknown) => e instanceof PackError && !(e instanceof GlbError) && /^PackBuildOptions\.budget\.(bytes|steps) .* is not a non-negative integer$/.test((e as Error).message), JSON.stringify(budget));
  }
});

test('plain nodes that share a mesh are held to the vertex limit instances have, whatever the budget', () => {
  // 67,200 nodes of one 999-vertex mesh bake past 2^26 vertices (MAX_EXPANDED_VERTICES), refused before any is extracted.
  const g = new GltfBuilder();
  const p: number[] = [];
  for (let i = 0; i < 999; i++) p.push(Math.cos(i), Math.sin(i), i * 1e-3);
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(p, 'VEC3') } }] });
  const roots: number[] = [];
  for (let k = 0; k < 67200; k++) roots.push(g.node({ mesh }));
  g.scene(roots);
  const bytes = g.glb(), t0 = performance.now();
  assert.throws(() => buildPack([{ file: 'many.glb', bytes }], { codecs: nodeCodecs, budget: { bytes: Number.MAX_SAFE_INTEGER, steps: Number.MAX_SAFE_INTEGER } }),
    /^GlbError: many\.glb: its nodes place meshes of over 67108864 vertices in all \(reached at node '67176'\); the packer bakes every placement into the mesh$/);
  assert.ok(performance.now() - t0 < 3000, `${Math.round(performance.now() - t0)} ms`);
});

test('a meshopt stream is decoded and charged once for every view that names it the same way', () => {
  const glb = parseGlb(meshoptFile(3), 'm.glb');
  readFloatAccessor(glb, 0, 'first view', ['VEC3']);
  const once = glb.budget.bytes;
  assert.ok(once >= 4 * 2 ** 20, `${once} bytes after one view`);
  readFloatAccessor(glb, 1, 'second view', ['VEC3']);
  readFloatAccessor(glb, 2, 'third view', ['VEC3']);
  // Each later view costs its accessor's read (3 vertices) and not another 4 MiB decode.
  assert.equal(glb.budget.bytes - once, 2 * 3 * 3 * 4);
  // A view that names the stream with another stride is decoded and charged again.
  const other = parseGlb(meshoptFile(2), 'n.glb');
  other.json.bufferViews[1].extensions.KHR_meshopt_compression.byteStride = 8;
  other.json.bufferViews[1].extensions.KHR_meshopt_compression.count = 2 ** 19;
  readFloatAccessor(other, 0, 'first view', ['VEC3']);
  const first = other.budget.bytes;
  readFloatAccessor(other, 1, 'second view', ['VEC3']);
  assert.ok(other.budget.bytes - first >= 4 * 2 ** 20, `${other.budget.bytes - first} bytes for the second view`);
});

test('a pack lists at most 1,000 distinct warnings, and says how many more there were', () => {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  const prims: unknown[] = [{ attributes: { POSITION: pos } }];
  // Each primitive of mode 7 is skipped with a warning of its own.
  for (let i = 0; i < 1500; i++) prims.push({ attributes: { POSITION: pos }, mode: 7 });
  g.scene([g.node({ mesh: g.mesh({ primitives: prims }) })]);
  const r = buildPack([{ file: 'w.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.equal(r.warnings.length, 1001);
  assert.equal(new Set(r.warnings).size, 1001);
  assert.equal(r.warnings[1000], '500 more warnings are not listed; the first 1000 are');
});

test('the first 1,000 different warnings stay ordered and repeats of omitted warnings count as occurrences', () => {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos } }] }) })]);
  const first = Array.from({ length: 998 }, (_, i) => `TEST_${i}`);
  // Check exact string equality even for similar names, before and after the list fills.
  first.push('TEST_Aa', 'TEST_BB');
  g.json.extensionsUsed = [first[0], ...first, first.at(-1), 'TEST_omitted', first[0], 'TEST_omitted', 'TEST_later'];
  const { warnings } = buildPack([{ file: 'w.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.deepEqual(warnings, [...first.map((name) => `w.glb: ignores extension ${name}`),
    '3 more warnings are not listed; the first 1000 are']);
});
