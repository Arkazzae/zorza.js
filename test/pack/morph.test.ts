// Morph targets through the packer and the reader (ARCHITECTURE.md §8): every accessor form glTF allows for
// a target, sparse storage with and without a base, the node transform baked into the deltas, welding and
// degenerate triangles, default weights, weights clips, the skeleton that carries weights, and bounds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLIP_PATH_WEIGHTS, MORPH_WORDS, SNORM16_MAX, UNORM16_MAX, dequantizeMorphDelta, octDecodeSnorm16,
} from '../../src/asset/pack-format.ts';
import type { PackToc, TocMesh } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, mulberry32, randomUnit } from './fixtures.ts';

type V3 = [number, number, number];

/** Two triangles of a unit quad facing +Z, with UVs; four vertices that differ in position. */
const QUAD = {
  positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  tangents: [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0],
  indices: [0, 1, 2, 0, 2, 3],
};

interface Vertex { p: V3; n: V3; t: V3 }

/** Decoded rest vertices of a pack mesh, and its decoded deltas: delta(v, t) = position, normal, tangent. */
function decode(desc: MeshDesc): { vertices: Vertex[]; delta: (v: number, t: number) => Vertex } {
  const dv = new DataView(desc.vertices.buffer, desc.vertices.byteOffset, desc.vertices.byteLength);
  const stride = desc.layout === 'skinned' ? 32 : 24;
  const vertices: Vertex[] = [];
  for (let v = 0; v < desc.vertexCount; v++) {
    const o = v * stride;
    const p = [0, 1, 2].map((c) => desc.aabbMin[c] + (dv.getUint16(o + c * 2, true) / UNORM16_MAX) * (desc.aabbMax[c] - desc.aabbMin[c])) as V3;
    const n: V3 = [0, 0, 0], t: V3 = [0, 0, 0];
    octDecodeSnorm16(dv.getInt16(o + 8, true), dv.getInt16(o + 10, true), n);
    octDecodeSnorm16(dv.getInt16(o + 12, true), dv.getInt16(o + 14, true), t);
    vertices.push({ p, n, t });
  }
  const m = desc.morph;
  if (!m) throw new Error('the mesh has no morph targets');
  const words = MORPH_WORDS[m.attributes];
  const md = new DataView(m.deltas.buffer, m.deltas.byteOffset, m.deltas.byteLength);
  const delta = (v: number, t: number): Vertex => {
    const o = (t * desc.vertexCount + v) * words * 4;
    const c = (k: number, a: number): number => (k < m.attributes * 3 ? dequantizeMorphDelta(md.getInt16(o + k * 2, true), m.scales[t * 3 + a]) : 0);
    return { p: [c(0, 0), c(1, 0), c(2, 0)], n: [c(3, 1), c(4, 1), c(5, 1)], t: [c(6, 2), c(7, 2), c(8, 2)] };
  };
  return { vertices, delta };
}

async function packed(bytes: Uint8Array, mesh = 0): Promise<{ toc: PackToc; desc: MeshDesc; tm: TocMesh; warnings: string[] }> {
  const r = buildPack([{ file: 'morph.glb', bytes }], { codecs: nodeCodecs });
  const pack = await openPack(r.bytes);
  return { toc: r.toc, desc: await pack.mesh(mesh), tm: r.toc.meshes[mesh], warnings: r.warnings };
}

/** The pack vertex at source position `p` (fixtures keep their rest positions distinct). */
function vertexAt(vs: Vertex[], p: ArrayLike<number>, eps = 1e-4): number {
  const i = vs.findIndex((v) => Math.hypot(v.p[0] - p[0], v.p[1] - p[1], v.p[2] - p[2]) < eps);
  assert.ok(i >= 0, `a packed vertex at ${Array.from(p)}`);
  return i;
}

const add = (a: ArrayLike<number>, b: ArrayLike<number>, w = 1): V3 => [a[0] + w * b[0], a[1] + w * b[1], a[2] + w * b[2]];
const norm = (a: ArrayLike<number>): V3 => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
const angle = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  const x = norm(a), y = norm(b);
  return Math.acos(Math.min(1, Math.max(-1, x[0] * y[0] + x[1] * y[1] + x[2] * y[2])));
};

test('every accessor form of a target: float, normalised and plain bytes and shorts, sparse with and without a base, absent', async () => {
  const g = new GltfBuilder();
  const attributes = {
    POSITION: g.accessor(QUAD.positions, 'VEC3', { minMax: true }),
    NORMAL: g.accessor(QUAD.normals, 'VEC3'),
    TANGENT: g.accessor(QUAD.tangents, 'VEC4'),
    TEXCOORD_0: g.accessor(QUAD.uvs, 'VEC2'),
  };
  const indices = g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 });
  // Expected deltas per target (position, normal, tangent), what each accessor encodes.
  const expect: { p: number[]; n: number[]; t: number[] }[] = [];
  const zeros = new Array(12).fill(0);
  const targets: Record<string, number>[] = [];
  // 0: float position, float normal, float tangent.
  const p0 = [0.1, 0, 0.2, 0, 0.3, 0, -0.2, 0, 0, 0, 0, 0.5];
  const n0 = [0.1, 0, 0, 0, 0.1, 0, 0, 0, 0, -0.1, 0, 0];
  const t0 = [0, 0.2, 0, 0, 0, 0, 0, 0, 0.1, 0, 0, 0];
  targets.push({ POSITION: g.accessor(p0, 'VEC3'), NORMAL: g.accessor(n0, 'VEC3'), TANGENT: g.accessor(t0, 'VEC3') });
  expect.push({ p: p0, n: n0, t: t0 });
  // 1: normalised byte position, normalised short normal, normalised byte tangent.
  const p1 = [127, 0, -127, 0, 64, 0, 0, 0, 0, -64, 0, 0];
  const n1 = [0, 16384, 0, 0, 0, 0, -16384, 0, 0, 0, 0, 0];
  const t1 = [0, 0, 32, 0, 0, 0, 0, 0, 0, 0, -32, 0];
  targets.push({
    POSITION: g.accessor(p1, 'VEC3', { componentType: 5120, normalized: true }),
    NORMAL: g.accessor(n1, 'VEC3', { componentType: 5122, normalized: true }),
    TANGENT: g.accessor(t1, 'VEC3', { componentType: 5120, normalized: true }),
  });
  expect.push({ p: p1.map((v) => Math.max(v / 127, -1)), n: n1.map((v) => v / 32767), t: t1.map((v) => v / 127) });
  // 2: plain shorts (KHR_mesh_quantization), and plain bytes for a second position-only target below.
  const p2 = [3, 0, 0, 0, -2, 0, 0, 0, 1, 0, 0, 0];
  targets.push({ POSITION: g.accessor(p2, 'VEC3', { componentType: 5122 }) });
  expect.push({ p: p2, n: zeros, t: zeros });
  // 3: sparse over a base: vertex 2 replaced.
  const base3 = [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0];
  const s3 = g.accessor(base3, 'VEC3');
  g.json.accessors[s3].sparse = {
    count: 1,
    indices: { bufferView: g.bufferView(new Uint8Array([2, 0, 0, 0])), componentType: 5121 },
    values: { bufferView: g.bufferView(new Uint8Array(new Float32Array([0, 0, -1]).buffer)) },
  };
  targets.push({ POSITION: s3 });
  expect.push({ p: [0.5, 0, 0, 0.5, 0, 0, 0, 0, -1, 0.5, 0, 0], n: zeros, t: zeros });
  // 4: sparse without a base (implicit zeros), uint32 indices; and a normal with no bufferView at all.
  g.json.accessors.push({
    componentType: 5126, count: 4, type: 'VEC3',
    sparse: {
      count: 2,
      indices: { bufferView: g.bufferView(new Uint8Array(new Uint32Array([1, 3]).buffer)), componentType: 5125 },
      values: { bufferView: g.bufferView(new Uint8Array(new Float32Array([0, 0.25, 0, 0, 0, 0.75]).buffer)) },
    },
  });
  g.json.accessors.push({ componentType: 5126, count: 4, type: 'VEC3' });
  const n4 = g.json.accessors.length - 1;
  targets.push({ POSITION: n4 - 1, NORMAL: n4 });
  expect.push({ p: [0, 0, 0, 0, 0.25, 0, 0, 0, 0, 0, 0, 0.75], n: zeros, t: zeros });
  // 5: plain bytes.
  const p5 = [0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0, -4];
  targets.push({ POSITION: g.accessor(p5, 'VEC3', { componentType: 5120 }) });
  expect.push({ p: p5, n: zeros, t: zeros });

  const mesh = g.mesh({ name: 'card', primitives: [{ attributes, indices, targets }] });
  g.scene([g.node({ mesh, name: 'card' })]);
  const { desc, tm, warnings } = await packed(g.glb());
  assert.deepEqual(warnings, []);
  assert.equal(tm.morph?.targets, 6);
  assert.equal(tm.morph?.attributes, 3);
  assert.equal(desc.morph?.targetCount, 6);
  assert.equal(desc.morph?.deltas.length, 6 * desc.vertexCount * MORPH_WORDS[3] * 4);
  const { vertices, delta } = decode(desc);
  for (let src = 0; src < 4; src++) {
    const v = vertexAt(vertices, QUAD.positions.slice(src * 3, src * 3 + 3));
    for (let t = 0; t < 6; t++) {
      const d = delta(v, t), s = tm.morph?.scales as number[];
      for (let c = 0; c < 3; c++) {
        // Half a snorm16 step of the target's scale, plus float rounding.
        const tol = (a: number): number => (0.5 * s[t * 3 + a]) / SNORM16_MAX + 1e-6;
        assert.ok(Math.abs(d.p[c] - expect[t].p[src * 3 + c]) <= tol(0), `target ${t} vertex ${src} position ${c}: ${d.p[c]} vs ${expect[t].p[src * 3 + c]}`);
        assert.ok(Math.abs(d.n[c] - expect[t].n[src * 3 + c]) <= tol(1), `target ${t} vertex ${src} normal ${c}`);
        assert.ok(Math.abs(d.t[c] - expect[t].t[src * 3 + c]) <= tol(2), `target ${t} vertex ${src} tangent ${c}`);
      }
    }
  }
});

test('a node transform (scale 100 and a rotation, or a non-uniform scale) is baked into the deltas as the file means them', async () => {
  const rand = mulberry32(7);
  for (const node of [
    { rotation: [0, 0.7071068, -0.7071068, 0], scale: [100, 100, 100], translation: [1, 2, 3] },
    { rotation: [0.2, 0.3, 0.1, 0.927362], scale: [3, 1, 0.25] },
  ]) {
    const g = new GltfBuilder();
    // Two triangles with random unit normals and perpendicular tangents, and random deltas.
    const positions: number[] = [], normals: number[] = [], tangents: number[] = [];
    const dp: number[] = [], dn: number[] = [], dt: number[] = [];
    for (let v = 0; v < 6; v++) {
      positions.push(v, v * v * 0.1, (v % 3) * 0.3);
      const n = randomUnit(rand);
      const r = randomUnit(rand);
      // Tangent perpendicular to the normal.
      const k = r[0] * n[0] + r[1] * n[1] + r[2] * n[2];
      const t = norm([r[0] - k * n[0], r[1] - k * n[1], r[2] - k * n[2]]);
      normals.push(...n);
      tangents.push(...t, v % 2 ? 1 : -1);
      dp.push(rand() - 0.5, rand() - 0.5, rand() - 0.5);
      dn.push((rand() - 0.5) * 0.6, (rand() - 0.5) * 0.6, (rand() - 0.5) * 0.6);
      dt.push((rand() - 0.5) * 0.6, (rand() - 0.5) * 0.6, (rand() - 0.5) * 0.6);
    }
    const mesh = g.mesh({
      primitives: [{
        attributes: {
          POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(normals, 'VEC3'), TANGENT: g.accessor(tangents, 'VEC4'),
        },
        targets: [{ POSITION: g.accessor(dp, 'VEC3'), NORMAL: g.accessor(dn, 'VEC3'), TANGENT: g.accessor(dt, 'VEC3') }],
      }],
    });
    g.scene([g.node({ mesh, ...node })]);
    const { desc, tm } = await packed(g.glb());
    const { vertices, delta } = decode(desc);
    // The node's matrix M = T · R · S, and its normal matrix.
    const [qx, qy, qz, qw] = node.rotation;
    const R = [
      [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
      [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
      [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
    ];
    const s = node.scale;
    const tr = node.translation ?? [0, 0, 0];
    const M = (v: ArrayLike<number>): V3 => [0, 1, 2].map((r) => R[r][0] * s[0] * v[0] + R[r][1] * s[1] * v[1] + R[r][2] * s[2] * v[2]) as V3;
    const N = (v: ArrayLike<number>): V3 => [0, 1, 2].map((r) => R[r][0] * v[0] / s[0] + R[r][1] * v[1] / s[1] + R[r][2] * v[2] / s[2]) as V3;
    const grid = Math.max(...[0, 1, 2].map((c) => desc.aabbMax[c] - desc.aabbMin[c])) / UNORM16_MAX;
    for (let src = 0; src < 6; src++) {
      const at = add(M(positions.slice(src * 3, src * 3 + 3)), tr);
      const v = vertexAt(vertices, at, grid * 2);
      const d = delta(v, 0);
      for (const w of [0.5, 1, 1.7]) {
        // Position: rest + w·delta against M·(p + w·dp) + T, within the position grid and the delta grid.
        const want = add(at, M(dp.slice(src * 3, src * 3 + 3)), w);
        const got = add(vertices[v].p, d.p, w);
        const tol = grid + (w * (tm.morph?.scales[0] as number)) / SNORM16_MAX + 1e-5 * Math.max(1, Math.hypot(...want));
        for (let c = 0; c < 3; c++) assert.ok(Math.abs(got[c] - want[c]) <= tol, `position ${src} at weight ${w}: ${got} vs ${want}`);
        // Normal and tangent: the directions the shader computes against the file's morphed ones, transformed.
        const nWant = N(add(normals.slice(src * 3, src * 3 + 3), dn.slice(src * 3, src * 3 + 3), w));
        assert.ok(angle(add(vertices[v].n, d.n, w), nWant) < 0.003, `normal ${src} at weight ${w}: ${angle(add(vertices[v].n, d.n, w), nWant)} rad`);
        const tWant = M(add(tangents.slice(src * 4, src * 4 + 3), dt.slice(src * 3, src * 3 + 3), w));
        assert.ok(angle(add(vertices[v].t, d.t, w), tWant) < 0.003, `tangent ${src} at weight ${w}: ${angle(add(vertices[v].t, d.t, w), tWant)} rad`);
      }
    }
  }
});

test('welding keeps vertices that agree at rest but move apart; a triangle flat at rest stays when a target opens it', async () => {
  const build = (sameDeltas: boolean): Uint8Array => {
    const g = new GltfBuilder();
    // Vertex 3 repeats vertex 0 exactly; triangle 0 1 2 and triangle 3 2 4. Triangle 5 6 7 is collinear at rest.
    const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, -1, 1, 0, 2, 0, 0, 3, 0, 0, 4, 0, 0];
    const normals = new Array(8).fill([0, 0, 1]).flat();
    const dp = [0, 0, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, sameDeltas ? 0.1 : -0.3, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];
    const mesh = g.mesh({
      primitives: [{
        attributes: { POSITION: g.accessor(positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(normals, 'VEC3') },
        indices: g.accessor([0, 1, 2, 3, 2, 4, 5, 6, 7], 'SCALAR', { componentType: 5123 }),
        targets: [{ POSITION: g.accessor(dp, 'VEC3') }],
      }],
    });
    g.scene([g.node({ mesh })]);
    return g.glb();
  };
  const apart = await packed(build(false));
  const together = await packed(build(true));
  assert.equal(apart.tm.vertexCount, 8);
  assert.equal(together.tm.vertexCount, 7);
  assert.equal(apart.tm.indexCount, 9, 'the collinear triangle is kept');
  // Without targets the same file drops it, as it always did.
  const g = new GltfBuilder();
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 0, 0, 3, 0, 0, 4, 0, 0], 'VEC3', { minMax: true }) },
      indices: g.accessor([0, 1, 2, 3, 4, 5], 'SCALAR', { componentType: 5123 }),
    }],
  });
  g.scene([g.node({ mesh })]);
  assert.equal(buildPack([{ file: 'flat.glb', bytes: g.glb() }], { codecs: nodeCodecs }).toc.meshes[0].indexCount, 3);
});

/** A quad with two position targets on one node; `extra` adds fields to the mesh, the node and the file. */
function quadWithTargets(extra: { mesh?: any; node?: any; animations?: (g: GltfBuilder) => void; second?: boolean } = {}): Uint8Array {
  const g = new GltfBuilder();
  const attributes = { POSITION: g.accessor(QUAD.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(QUAD.normals, 'VEC3') };
  const indices = g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 });
  const targets = [
    { POSITION: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3') },
    { POSITION: g.accessor([-1, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0], 'VEC3') },
  ];
  const mesh = g.mesh({ name: 'card', primitives: [{ attributes, indices, targets }], ...extra.mesh });
  const nodes = [g.node({ mesh, name: 'card', ...extra.node })];
  if (extra.second) {
    const plain = g.mesh({ name: 'floor', primitives: [{ attributes: { POSITION: g.accessor([5, 0, 0, 6, 0, 0, 5, 1, 0], 'VEC3', { minMax: true }) } }] });
    nodes.push(g.node({ mesh: plain, name: 'floor' }));
  }
  extra.animations?.(g);
  g.scene(nodes);
  return g.glb();
}

test('default weights: the node overrides the mesh, missing ones are 0, a wrong count warns', async () => {
  assert.deepEqual((await packed(quadWithTargets())).tm.morph?.weights, [0, 0]);
  assert.deepEqual((await packed(quadWithTargets({ mesh: { weights: [0.25, 0.5] } }))).tm.morph?.weights, [0.25, 0.5]);
  const both = await packed(quadWithTargets({ mesh: { weights: [0.25, 0.5] }, node: { weights: [0.75, 1] } }));
  assert.deepEqual(both.tm.morph?.weights, [0.75, 1]);
  assert.deepEqual(both.desc.morph?.weights, [0.75, 1]);
  const short = await packed(quadWithTargets({ mesh: { weights: [0.5] } }));
  assert.deepEqual(short.tm.morph?.weights, [0.5, 0]);
  assert.ok(short.warnings.some((w) => /gives 1 morph weights for 2 targets; the missing ones are 0/.test(w)));
  // Without clips nothing animates the weights: no skeleton, no weights range.
  assert.equal(both.tm.morph?.skeleton, -1);
  assert.equal(both.toc.skeletons.length, 0);
  assert.equal(both.toc.models[0].skeleton, -1);
  // Target names from mesh.extras.targetNames, when they fit.
  assert.deepEqual((await packed(quadWithTargets({ mesh: { extras: { targetNames: ['up', 'side'] } } }))).tm.morph?.names, ['up', 'side']);
  assert.equal((await packed(quadWithTargets({ mesh: { extras: { targetNames: ['up'] } } }))).tm.morph?.names, undefined);
});

test('a mesh with targets is a mesh of its own; primitives that disagree on their target count are refused', async () => {
  const r = buildPack([{ file: 'two.glb', bytes: quadWithTargets({ second: true }) }], { codecs: nodeCodecs });
  assert.deepEqual(r.toc.meshes.map((m) => [m.name, m.morph ? m.morph.targets : 0]), [['two#static', 0], ['two#morph:card', 2]]);
  assert.equal(r.toc.sections.filter((s) => s.kind === 'morph').length, 1);
  // The model's box is the rest pose's; the mesh's covers its targets.
  assert.deepEqual(r.toc.models[0].boundsMax.map((v) => +v.toFixed(5)), [6, 1, 0]);
  // (Of the deltas as drawn: −1 at a scale of 2 is −16 383 / 32 767 · 2.)
  assert.ok(r.toc.meshes[1].boundsMax[2] >= 1 && r.toc.meshes[1].boundsMax[1] >= 3 && r.toc.meshes[1].boundsMin[0] <= -1 + 1e-4, `${r.toc.meshes[1].boundsMin} … ${r.toc.meshes[1].boundsMax}`);

  const g = new GltfBuilder();
  const p = g.accessor(QUAD.positions, 'VEC3', { minMax: true });
  const d = g.accessor(new Array(12).fill(0.1), 'VEC3');
  const mesh = g.mesh({ name: 'odd', primitives: [{ attributes: { POSITION: p }, targets: [{ POSITION: d }] }, { attributes: { POSITION: p } }] });
  g.scene([g.node({ mesh })]);
  assert.throws(() => buildPack([{ file: 'odd.glb', bytes: g.glb() }], { codecs: nodeCodecs }), /odd\.glb: meshes\[0\] \('odd'\): its primitives have different numbers of morph targets \(1, 0\)/);
});

/** Times 0, 1, 2 and per key the two weights (×3 for cubic spline: in-tangents, values, out-tangents). */
function weightsAnimation(g: GltfBuilder, name: string, interpolation: string, values: number[], node = 0): void {
  g.animation({
    name,
    samplers: [{ input: g.accessor([0, 1, 2], 'SCALAR', { minMax: true }), output: g.accessor(values, 'SCALAR'), interpolation }],
    channels: [{ sampler: 0, target: { node, path: 'weights' } }],
  });
}

test('morph bounds enclose the deltas applied to rest positions rounded to the pack grid', async () => {
  const g = new GltfBuilder();
  const attributes = { POSITION: g.accessor([-1.6, 0, 0, 1.6, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }) };
  const targets = [{ POSITION: g.accessor([-0.15, 0, 0, 0.15, 0, 0, 0, 0, 0], 'VEC3', { minMax: true }) }];
  const mesh = g.mesh({ primitives: [{ attributes, targets }] });
  g.scene([g.node({ mesh })]);
  weightsAnimation(g, 'wide', 'LINEAR', [-1, 0, 2]);
  const built = buildPack([{ file: 'plate.glb', bytes: g.glb(), positionStep: 1 }], { codecs: nodeCodecs });
  const desc = await (await openPack(built.bytes)).mesh(0);
  const { vertices, delta } = decode(desc);
  // At weight 2 the ends reach ±2.3 from ±2 on the grid, beyond the source's ±1.9.
  assert.deepEqual(vertices.map((v) => v.p[0]).sort((a, b) => a - b), [-2, 0, 2]);
  for (let v = 0; v < vertices.length; v++) {
    for (const weight of [-1, 0, 1, 2]) {
      const [x] = add(vertices[v].p, delta(v, 0).p, weight);
      assert.ok(desc.boundsMin![0] <= x && desc.boundsMax![0] >= x, `vertex ${v} at weight ${weight} reaches ${x}`);
    }
  }
});

test('weights clips (linear, step, cubic spline) are clips of a skeleton made for them, read back with their weight counts', async () => {
  const linear = [0, 1, 0.5, 0.5, 1, 0];
  const step = [1, 0, 0, 1, 0.25, 0.75];
  // Per key: in-tangents (2), values (2), out-tangents (2).
  const cubic = [0, 0, 0, 1, 2, -2, 1, 1, 0.5, 0.5, 0, 0, -3, 3, 1, 0, 0, 0];
  const bytes = quadWithTargets({
    mesh: { weights: [0.5, 0.25] },
    animations: (g) => {
      weightsAnimation(g, 'lin', 'LINEAR', linear);
      weightsAnimation(g, 'step', 'STEP', step);
      weightsAnimation(g, 'cubic', 'CUBICSPLINE', cubic);
    },
  });
  const r = buildPack([{ file: 'anim.glb', bytes }], { codecs: nodeCodecs });
  assert.deepEqual(r.warnings, []);
  const toc = r.toc;
  assert.equal(toc.skeletons.length, 1);
  assert.equal(toc.skeletons[0].name, 'weights');
  assert.equal(toc.skeletons[0].jointCount, 1);
  assert.deepEqual(toc.skeletons[0].morphWeights, [0.5, 0.25]);
  assert.equal(toc.models[0].skeleton, 0);
  assert.equal(toc.meshes[0].layout, 'static');
  assert.equal(toc.meshes[0].skeleton, -1);
  assert.equal(toc.meshes[0].morph?.skeleton, 0);
  assert.equal(toc.meshes[0].morph?.firstWeight, 0);
  const pack = await openPack(r.bytes);
  const sk = await pack.skeleton(0);
  assert.deepEqual([...(sk.morphWeights as Float32Array)], [0.5, 0.25]);
  const expected: [string, number, number[]][] = [['lin', 1, linear], ['step', 0, step], ['cubic', 2, cubic]];
  for (const [i, [name, interp, values]] of expected.entries()) {
    assert.equal(toc.clips[i].name, name);
    assert.equal(toc.clips[i].encoding, 'sampled-f32');
    assert.equal(toc.clips[i].duration, 2);
    const c = await pack.clip(i);
    assert.deepEqual([...c.channelPath], [CLIP_PATH_WEIGHTS]);
    assert.deepEqual([...(c.channelWeights as Uint16Array)], [2]);
    assert.deepEqual([...c.channelJoint], [0]);
    assert.deepEqual([...c.channelInterpolation], [interp]);
    assert.deepEqual([...c.data.subarray(c.trackFirstTime[0], c.trackFirstTime[0] + 3)], [0, 1, 2]);
    assert.deepEqual([...c.data.subarray(c.channelFirstValue[0], c.channelFirstValue[0] + values.length)], values);
  }

  // Bounds cover every weight in [0, 1] and what the clips reach: the cubic spline overshoots 1 on target 0
  // (value 1 with out-tangent 2) and goes below 0 (in-tangent −3 into 0).
  const box = { min: toc.meshes[0].boundsMin, max: toc.meshes[0].boundsMax };
  const d0 = [0, 0, 1], d1 = [[-1, 0, 0], [0, 0, 0], [0, 2, 0], [0, 0, 0]];
  for (let v = 0; v < 4; v++) {
    for (const w0 of [0, 1, 1.2, -0.3]) {
      for (const w1 of [0, 1, -0.3]) {
        const p = add(add(QUAD.positions.slice(v * 3, v * 3 + 3), d0, w0), d1[v], w1);
        for (let c = 0; c < 3; c++) assert.ok(p[c] >= box.min[c] - 1e-6 && p[c] <= box.max[c] + 1e-6, `vertex ${v} at ${w0}, ${w1}: ${p} in ${box.min}…${box.max}`);
      }
    }
  }
  // The model is placed with its rest pose.
  assert.deepEqual(toc.models[0].boundsMax.map((v) => +v.toFixed(5)), [1, 1, 0]);
});

test('a weights channel on a node without targets warns; one on a skinned node is part of the skin\'s clip', async () => {
  const warned = buildPack([{ file: 'w.glb', bytes: quadWithTargets({ second: true, animations: (g) => weightsAnimation(g, 'x', 'LINEAR', [0, 1, 0, 1, 0, 1], 1) }) }], { codecs: nodeCodecs });
  assert.ok(warned.warnings.some((w) => /animates the morph weights of 1 nodes whose meshes have no morph targets; skipped/.test(w)));
  assert.equal(warned.toc.clips.length, 0);

  // A skinned quad whose two joints move and whose target is animated in the same glTF animation.
  const g = new GltfBuilder();
  const attributes = {
    POSITION: g.accessor(QUAD.positions, 'VEC3', { minMax: true }),
    NORMAL: g.accessor(QUAD.normals, 'VEC3'),
    JOINTS_0: g.accessor([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4', { componentType: 5121 }),
    WEIGHTS_0: g.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4'),
  };
  const mesh = g.mesh({
    primitives: [{ attributes, indices: g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 }), targets: [{ POSITION: g.accessor([0, 0, 2, 0, 0, 2, 0, 0, 2, 0, 0, 2], 'VEC3') }] }],
    weights: [0.5],
  });
  const root = g.node({ name: 'root', children: [1] });
  g.node({ name: 'tip', translation: [0, 1, 0] });
  const body = g.node({ name: 'body', mesh, skin: 0 });
  g.skin({ joints: [root, 1] });
  g.animation({
    name: 'wave',
    samplers: [
      { input: g.accessor([0, 1], 'SCALAR', { minMax: true }), output: g.accessor([0, 0, 0, 1, 0, 0.7071068, 0, 0.7071068], 'VEC4') },
      { input: g.accessor([0, 1], 'SCALAR', { minMax: true }), output: g.accessor([0, 1.5], 'SCALAR') },
    ],
    channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }, { sampler: 1, target: { node: body, path: 'weights' } }],
  });
  g.scene([root, body]);
  const r = buildPack([{ file: 'skin.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.deepEqual(r.warnings, []);
  const m = r.toc.meshes[0];
  assert.equal(m.layout, 'skinned');
  assert.equal(m.morph?.skeleton, 0);
  assert.deepEqual(r.toc.skeletons[0].morphWeights, [0.5]);
  assert.equal(r.toc.clips.length, 1);
  const pack = await openPack(r.bytes);
  const c = await pack.clip(0);
  assert.deepEqual([...c.channelPath], [1, CLIP_PATH_WEIGHTS]);
  assert.deepEqual([...(c.channelWeights as Uint16Array)], [0, 1]);
  // The bounds over the clip's poses hold the bind pose moved by the target at its largest weight (1.5).
  assert.ok(m.boundsMax[2] >= 1.5 * 2 - 1e-5, `bounds reach z = 3: ${m.boundsMax}`);
  const desc = await pack.mesh(0);
  assert.equal(desc.morph?.targetCount, 1);
  assert.ok(desc.boundsMax && desc.boundsMax[2] >= 3 - 1e-5, 'the reader gives the renderer the bounds that hold the target');
});

test('in a model with node animation, a morphed node follows its joint and its weights ride on the node skeleton', async () => {
  const g = new GltfBuilder();
  const attributes = { POSITION: g.accessor(QUAD.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(QUAD.normals, 'VEC3') };
  const indices = g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 });
  const card = g.mesh({ primitives: [{ attributes, indices, targets: [{ POSITION: g.accessor(new Array(12).fill(0).map((_, i) => (i % 3 === 2 ? 1 : 0)), 'VEC3') }] }] });
  const box = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([3, 0, 0, 4, 0, 0, 3, 1, 0], 'VEC3', { minMax: true }) } }] });
  const arm = g.node({ name: 'arm', children: [1] });
  const face = g.node({ name: 'face', mesh: card });
  const base = g.node({ name: 'base', mesh: box });
  g.animation({
    name: 'move',
    samplers: [
      { input: g.accessor([0, 1], 'SCALAR', { minMax: true }), output: g.accessor([0, 0, 0, 0, 2, 0], 'VEC3') },
      { input: g.accessor([0, 1], 'SCALAR', { minMax: true }), output: g.accessor([0, 1], 'SCALAR') },
    ],
    channels: [{ sampler: 0, target: { node: arm, path: 'translation' } }, { sampler: 1, target: { node: face, path: 'weights' } }],
  });
  g.scene([arm, base]);
  const r = buildPack([{ file: 'rig.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  assert.deepEqual(r.warnings, []);
  assert.equal(r.toc.skeletons.length, 1);
  assert.equal(r.toc.skeletons[0].name, 'nodes');
  assert.deepEqual(r.toc.skeletons[0].morphWeights, [0]);
  const morphed = r.toc.meshes.find((m) => m.morph) as TocMesh;
  assert.equal(morphed.layout, 'skinned');
  assert.equal(morphed.morph?.skeleton, 0);
  assert.ok(r.toc.meshes.some((m) => !m.morph && m.layout === 'skinned'), 'the rest of the model is the node-animated mesh');
  // The arm lifts the card by 2 while the target pushes it 1 along z: the pose bounds hold both.
  assert.ok(morphed.boundsMax[1] >= 3 - 1e-4 && morphed.boundsMax[2] >= 1 - 1e-4, `${morphed.boundsMax}`);
  const c = await (await openPack(r.bytes)).clip(0);
  assert.deepEqual([...c.channelPath], [0, CLIP_PATH_WEIGHTS]);
});

test('the packed morph section decodes to what the reader gives the renderer, byte for byte', async () => {
  const r = buildPack([{ file: 'q.glb', bytes: quadWithTargets() }], { codecs: nodeCodecs });
  const pack = await openPack(r.bytes);
  const desc = await pack.mesh(0);
  const sec = r.toc.sections[r.toc.meshes[0].morph?.section as number];
  assert.equal(sec.kind, 'morph');
  assert.equal(desc.morph?.deltas.length, sec.rawLength);
  assert.equal(desc.morph?.attributes, 1);
  assert.equal(sec.rawLength, 2 * 4 * MORPH_WORDS[1] * 4);
});

test('a target attribute named after something every object has is ignored like any unknown one', async () => {
  const g = new GltfBuilder();
  const position = g.accessor(QUAD.positions, 'VEC3', { minMax: true });
  const moved = g.accessor(QUAD.positions.map(v => v * 0.5), 'VEC3');
  const mesh = g.mesh({
    primitives: [{
      attributes: { POSITION: position, NORMAL: g.accessor(QUAD.normals, 'VEC3'), TEXCOORD_0: g.accessor(QUAD.uvs, 'VEC2') },
      indices: g.accessor(QUAD.indices, 'SCALAR', { componentType: 5123 }),
      targets: [{ POSITION: moved, constructor: moved, ['__proto__']: moved, toString: moved }],
    }],
  });
  g.scene([g.node({ mesh })]);
  const { desc, warnings } = await packed(g.glb());
  assert.equal(desc.morph?.targetCount, 1);
  assert.equal(desc.morph?.attributes, 1);
  for (const name of ['constructor', '__proto__', 'toString']) assert.ok(warnings.some(w => w.includes(name)), name);
});
