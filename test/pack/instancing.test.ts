// EXT_mesh_gpu_instancing is expanded when packing. Each case is checked two
// ways: against the same scene written as plain nodes (one child node per
// instance), which must give the same pack byte for byte, and against the
// geometry worked out here from the specification (node world · T · R · S),
// so the node path is not the only witness.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { buildPack } from '../../tools/pack/build.ts';
import type { PackResult } from '../../tools/pack/build.ts';
import { parseGlb } from '../../tools/pack/glb.ts';
import { formatStats } from '../../tools/pack/report.ts';
import { GltfBuilder, grid } from './fixtures.ts';

const EXT = 'EXT_mesh_gpu_instancing';
const DEG = 180 / Math.PI;
const FLOAT = 5126, BYTE = 5120, SHORT = 5122;
type V3 = [number, number, number];

interface Trs {
  t?: number[];
  r?: number[];
  s?: number[];
}

// A tetrahedron with three different edge lengths and unshared vertices, so no
// rotation or mirror maps it onto itself and every face has its own normal.
// Faces are counter-clockwise seen from outside.
const CORNERS: V3[] = [[0, 0, 0], [1, 0, 0], [0, 2, 0], [0, 0, 3]];
const FACES = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];
const FACE_NORMALS: V3[] = [[0, 0, -1], [0, -1, 0], [-1, 0, 0], [6 / 7, 3 / 7, 2 / 7]];

function tetra(faces: number[]): { positions: number[]; normals: number[]; uvs: number[]; indices: number[] } {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (const f of faces) {
    for (let k = 0; k < 3; k++) {
      indices.push(positions.length / 3);
      positions.push(...CORNERS[FACES[f][k]]);
      normals.push(...FACE_NORMALS[f]);
      uvs.push((f * 3 + k) / 11, ((f * 3 + k) * 5 % 12) / 11);
    }
  }
  return { positions, normals, uvs, indices };
}

/** The value a reader gets back from one stored component (float32, or a normalised signed integer). */
function stored(v: number, componentType: number): { raw: number; value: number } {
  if (componentType === FLOAT) return { raw: v, value: Math.fround(v) };
  const max = componentType === BYTE ? 127 : 32767;
  const raw = Math.round(v * max);
  return { raw, value: Math.fround(Math.max(raw / max, -1)) };
}

interface SceneSpec {
  /** Transform of the instanced node. */
  node?: Trs;
  /** A parent above it. */
  parent?: Trs;
  /** Instance attributes; a missing one is identity for every instance. */
  translation?: number[][];
  rotation?: number[][];
  rotationType?: number;
  scale?: number[][];
  /** Extra attributes, one scalar per instance (names start with '_'). */
  custom?: Record<string, number[]>;
  /** Two primitives with two materials instead of one. */
  twoPrimitives?: boolean;
  /** A child mesh node under the instanced node. */
  child?: Trs;
}

function instanceCount(spec: SceneSpec): number {
  const lists = [spec.translation, spec.rotation, spec.scale, ...Object.values(spec.custom ?? {})];
  return (lists.find((l) => l !== undefined) as unknown[]).length;
}

/** The TRS of every instance as a reader of the instanced file sees it. */
function instanceTrs(spec: SceneSpec): Trs[] {
  const out: Trs[] = [];
  for (let k = 0; k < instanceCount(spec); k++) {
    const trs: Trs = {};
    if (spec.translation) trs.t = spec.translation[k].map((v) => stored(v, FLOAT).value);
    if (spec.rotation) trs.r = spec.rotation[k].map((v) => stored(v, spec.rotationType ?? FLOAT).value);
    if (spec.scale) trs.s = spec.scale[k].map((v) => stored(v, FLOAT).value);
    out.push(trs);
  }
  return out;
}

function nodeTrs(trs: Trs | undefined): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  if (trs?.t) out.translation = trs.t;
  if (trs?.r) out.rotation = trs.r;
  if (trs?.s) out.scale = trs.s;
  return out;
}

/**
 * The scene of `spec` as a GLB: with the extension ('instanced'), or with one
 * child node per instance named as the packer names instance parts ('plain').
 */
function sceneGlb(spec: SceneSpec, mode: 'instanced' | 'plain', edit?: (g: GltfBuilder, node: any) => void): Uint8Array {
  const g = new GltfBuilder();
  const primitive = (faces: number[], material: number): any => {
    const m = tetra(faces);
    return {
      attributes: { POSITION: g.accessor(m.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(m.normals, 'VEC3'), TEXCOORD_0: g.accessor(m.uvs, 'VEC2') },
      indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }),
      material,
    };
  };
  const red = g.material({ name: 'red', pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } });
  const blue = g.material({ name: 'blue', pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 1] } });
  const mesh = g.mesh({ name: 'tetra', primitives: spec.twoPrimitives ? [primitive([0, 1], red), primitive([2, 3], blue)] : [primitive([0, 1, 2, 3], red)] });
  const children: number[] = [];
  const def: any = { name: 'bolt', ...nodeTrs(spec.node) };
  if (mode === 'instanced') {
    const attributes: Record<string, number> = {};
    const type = spec.rotationType ?? FLOAT;
    if (spec.translation) attributes.TRANSLATION = g.accessor(spec.translation.flat(), 'VEC3');
    if (spec.rotation) attributes.ROTATION = g.accessor(spec.rotation.flat().map((v) => stored(v, type).raw), 'VEC4', { componentType: type, normalized: type !== FLOAT });
    if (spec.scale) attributes.SCALE = g.accessor(spec.scale.flat(), 'VEC3');
    for (const [name, values] of Object.entries(spec.custom ?? {})) attributes[name] = g.accessor(values, 'SCALAR');
    def.mesh = mesh;
    def.extensions = { [EXT]: { attributes } };
    g.json.extensionsUsed = [EXT];
    g.json.extensionsRequired = [EXT];
  } else {
    instanceTrs(spec).forEach((trs, k) => children.push(g.node({ name: `bolt[${k}]`, mesh, ...nodeTrs(trs) })));
  }
  if (spec.child) children.push(g.node({ name: 'washer', mesh, ...nodeTrs(spec.child) }));
  if (children.length) def.children = children;
  const node = g.node(def);
  edit?.(g, g.json.nodes[node]);
  g.scene([spec.parent ? g.node({ name: 'frame', children: [node], ...nodeTrs(spec.parent) }) : node]);
  return g.glb();
}

// The specification, applied to points one transform at a time (no matrices,
// so this shares no code and no formula with the packer).

function rotate(q: number[], v: number[]): V3 {
  const l = Math.hypot(q[0], q[1], q[2], q[3]);
  const [x, y, z, w] = q.map((c) => c / l);
  const cx = y * v[2] - z * v[1], cy = z * v[0] - x * v[2], cz = x * v[1] - y * v[0];
  const dx = y * cz - z * cy, dy = z * cx - x * cz, dz = x * cy - y * cx;
  return [v[0] + 2 * (w * cx + dx), v[1] + 2 * (w * cy + dy), v[2] + 2 * (w * cz + dz)];
}

/** T · R · S on a point. */
function applyPoint(trs: Trs, p: number[]): V3 {
  const s = trs.s ?? [1, 1, 1], t = trs.t ?? [0, 0, 0];
  const r = rotate(trs.r ?? [0, 0, 0, 1], [p[0] * s[0], p[1] * s[1], p[2] * s[2]]);
  return [r[0] + t[0], r[1] + t[1], r[2] + t[2]];
}

/** The inverse transpose of R · S on a normal (not normalised). */
function applyNormal(trs: Trs, n: number[]): V3 {
  const s = trs.s ?? [1, 1, 1];
  return rotate(trs.r ?? [0, 0, 0, 1], [n[0] / s[0], n[1] / s[1], n[2] / s[2]]);
}

interface Triangle {
  p: V3[];
  n: V3;
}

/** Every triangle the scene should show: instance transform first, then the node's, then the parent's. */
function expectedTriangles(spec: SceneSpec): Triangle[] {
  const out: Triangle[] = [];
  const place = (chain: Trs[]): void => {
    const mirrored = chain.reduce((sign, trs) => sign * Math.sign((trs.s ?? [1, 1, 1]).reduce((a, b) => a * b, 1)), 1) < 0;
    FACES.forEach((face, f) => {
      const p = face.map((c) => chain.reduce<number[]>((v, trs) => applyPoint(trs, v), CORNERS[c]) as V3);
      // A mirrored placement turns the face over; the packer swaps two corners to keep it front-facing.
      if (mirrored) [p[1], p[2]] = [p[2], p[1]];
      const n = chain.reduce<number[]>((v, trs) => applyNormal(trs, v), FACE_NORMALS[f]) as V3;
      out.push({ p, n });
    });
  };
  const above = [spec.node ?? {}, spec.parent ?? {}];
  for (const trs of instanceTrs(spec)) place([trs, ...above]);
  if (spec.child) place([spec.child, ...above]);
  return out;
}

const dist = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const angle = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(a[0], a[1], a[2]) * Math.hypot(b[0], b[1], b[2]));
  return Math.acos(Math.min(1, Math.max(-1, c))) * DEG;
};

/** The packed triangles as the renderer decodes them. */
async function packedTriangles(r: PackResult): Promise<{ triangles: { p: V3[]; n: V3[] }[]; tolerance: number }> {
  const content = await (await openPack(r.bytes)).content();
  assert.equal(content.meshes.length, 1);
  const m = content.meshes[0];
  assert.equal(m.layout, 'static');
  const v = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const dv = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  const count = r.toc.meshes[0].indexCount;
  const at = (i: number): number => (m.indexFormat === 'uint16' ? dv.getUint16(i * 2, true) : dv.getUint32(i * 4, true));
  const vec = (a: Float32Array, i: number): V3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];
  const triangles: { p: V3[]; n: V3[] }[] = [];
  for (let i = 0; i < count; i += 3) {
    const idx = [at(i), at(i + 1), at(i + 2)];
    triangles.push({ p: idx.map((k) => vec(v.positions, k)), n: idx.map((k) => vec(v.normals, k)) });
  }
  // Half a step of the 16-bit grid on each axis (the bound the packer documents), plus float32 input rounding.
  const step = Math.max(...[0, 1, 2].map((c) => m.aabbMax[c] - m.aabbMin[c])) / 65535;
  return { triangles, tolerance: (step / 2) * Math.sqrt(3) + 1e-5 };
}

/** The pack holds exactly the expected triangles, each front-facing with the expected normal. */
async function assertGeometry(r: PackResult, spec: SceneSpec): Promise<void> {
  const want = expectedTriangles(spec);
  const { triangles, tolerance } = await packedTriangles(r);
  assert.equal(triangles.length, want.length, 'triangle count (no further copy at the node itself)');
  for (const [k, w] of want.entries()) {
    const hit = triangles.find((t) => [0, 1, 2].some((o) => [0, 1, 2].every((c) => dist(t.p[(c + o) % 3], w.p[c]) <= tolerance)));
    assert.ok(hit, `triangle ${k} at ${w.p.map((p) => p.map((x) => x.toFixed(3)).join(' ')).join(' | ')} (tolerance ${tolerance})`);
    for (const n of hit.n) assert.ok(angle(n, w.n) < 0.02, `normal of triangle ${k}: ${angle(n, w.n)}°`);
  }
  for (const t of triangles) {
    const e1 = [0, 1, 2].map((c) => t.p[1][c] - t.p[0][c]), e2 = [0, 1, 2].map((c) => t.p[2][c] - t.p[0][c]);
    const face = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    assert.ok(face[0] * t.n[0][0] + face[1] * t.n[0][1] + face[2] * t.n[0][2] > 0, 'triangle faces along its normal');
  }
}

/** Packs both forms of the scene, requires identical packs and the expected geometry, and returns the instanced result. */
async function assertExpands(spec: SceneSpec): Promise<PackResult> {
  const instanced = buildPack([{ file: 'bolts.glb', bytes: sceneGlb(spec, 'instanced') }]);
  const plain = buildPack([{ file: 'bolts.glb', bytes: sceneGlb(spec, 'plain') }]);
  // The TOC first: a difference there reads better than a byte offset.
  assert.deepEqual(instanced.toc, plain.toc);
  assert.equal(Buffer.compare(Buffer.from(instanced.bytes), Buffer.from(plain.bytes)), 0, 'same bytes as the scene written as plain nodes');
  await assertGeometry(instanced, spec);
  const count = instanceCount(spec);
  const stats = instanced.stats.assets[0].meshes[0];
  assert.deepEqual([stats.instancedNodes, stats.instances], [1, count]);
  assert.deepEqual([plain.stats.assets[0].meshes[0].instancedNodes, plain.stats.assets[0].meshes[0].instances], [0, 0]);
  return instanced;
}

const S = Math.SQRT1_2;

test('translation only: every instance is a copy of the mesh, and the node itself draws nothing more', async () => {
  const r = await assertExpands({ translation: [[5, 0, 0], [0, 7, 0], [-2.5, 0.25, 11]] });
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.toc.meshes[0].parts.map((p) => [p.name, p.indexCount]), [['bolt[0]', 12], ['bolt[1]', 12], ['bolt[2]', 12]]);
  assert.equal(r.toc.meshes[0].submeshes.length, 1, 'instances share their material, so they stay one draw');
  // One corner by hand: corner (0, 0, 3) of instance 2 lands at (−2.5, 0.25, 14).
  const { triangles, tolerance } = await packedTriangles(r);
  assert.ok(triangles.some((t) => t.p.some((p) => dist(p, [-2.5, 0.25, 14]) <= tolerance)));
  assert.ok(!triangles.some((t) => t.p.some((p) => dist(p, [0, 0, 3]) <= tolerance)), 'no copy at the node');
});

test('rotation: float, normalised SHORT and normalised BYTE quaternions turn the instance', async () => {
  // 90° about Z, 90° about X, and a general rotation whose components do not round to exact integers.
  const rotation = [[0, 0, S, S], [S, 0, 0, S], [0.18257418, 0.36514837, 0.54772256, 0.73029674]];
  const translation = [[4, 0, 0], [0, 4, 0], [0, 0, 4]];
  for (const rotationType of [FLOAT, SHORT, BYTE]) {
    const spec: SceneSpec = { rotation, rotationType, translation };
    const r = await assertExpands(spec);
    // By hand: 90° about Z takes corner (1, 0, 0) to (0, 1, 0); with the translation, (4, 1, 0).
    // Exact in every storage: the two stored components are equal, so normalising restores the quarter turn.
    const { triangles, tolerance } = await packedTriangles(r);
    assert.ok(triangles.some((t) => t.p.some((p) => dist(p, [4, 1, 0]) <= tolerance)), `corner at (4, 1, 0) with component type ${rotationType}`);
  }
  // The integer forms are read as the specification normalises them, not as raw integers.
  const glb = parseGlb(sceneGlb({ rotation, rotationType: SHORT }, 'instanced'), 'q.glb');
  const acc = glb.json.accessors[glb.json.nodes[0].extensions[EXT].attributes.ROTATION];
  assert.deepEqual([acc.componentType, acc.normalized, acc.type], [SHORT, true, 'VEC4']);
});

test('non-uniform scale is applied before the rotation and the translation (T · R · S)', async () => {
  const spec: SceneSpec = { translation: [[1, 2, 3], [-4, 0, 2]], rotation: [[0, S, 0, S], [0.5, 0.5, 0.5, 0.5]], scale: [[1, 2, 3], [0.5, 4, 0.25]] };
  const r = await assertExpands(spec);
  // By hand, instance 0, corner (0, 0, 3): scale → (0, 0, 9); 90° about Y → (9, 0, 0); translate → (10, 2, 3).
  // Rotating before scaling would give (4, 2, 3) instead.
  const { triangles, tolerance } = await packedTriangles(r);
  assert.ok(triangles.some((t) => t.p.some((p) => dist(p, [10, 2, 3]) <= tolerance)));
  assert.ok(!triangles.some((t) => t.p.some((p) => dist(p, [4, 2, 3]) <= tolerance)));
});

test('a mirrored instance keeps its faces front-facing; two mirrors cancel', async () => {
  // Instance 1 mirrors in X, instance 2 in all three axes, instance 0 not at all.
  const spec: SceneSpec = { translation: [[0, 0, 0], [-1, 0, 0], [0, -3, 0]], scale: [[1, 1, 1], [-1, 1, 1], [-2, -1, -0.5]], rotation: [[0, 0, 0, 1], [0, 0, S, S], [0, 0, 0, 1]] };
  await assertExpands(spec);
  // The instances under a node that mirrors too: the mirrored ones now need no flip, the plain one does.
  await assertExpands({ ...spec, node: { s: [1, -1, 1], t: [0, 9, 0] } });
});

test('an instanced node under a transformed parent: parent · node · instance, in that order', async () => {
  const spec: SceneSpec = {
    parent: { t: [10, 0, -5], r: [S, 0, 0, S], s: [2, 1, 0.5] },
    node: { t: [0, 1, 0], r: [0, 0, S, S], s: [1, 3, 1] },
    translation: [[1, 0, 0], [0, 0, 2]],
    rotation: [[0, S, 0, S], [0.5, -0.5, 0.5, 0.5]],
    scale: [[1, 1, 2], [3, 1, 1]],
  };
  const r = await assertExpands(spec);
  // By hand, instance 0, corner (1, 0, 0):
  //   instance: scale (1, 0, 0); 90° about Y → (0, 0, −1); translate → (1, 0, −1)
  //   node:     scale (1, 0, −1); 90° about Z → (0, 1, −1); translate → (0, 2, −1)
  //   parent:   scale (0, 2, −0.5); 90° about X → (0, 0.5, 2); translate → (10, 0.5, −3)
  const { triangles, tolerance } = await packedTriangles(r);
  assert.ok(triangles.some((t) => t.p.some((p) => dist(p, [10, 0.5, -3]) <= tolerance)));
});

test('a missing attribute is identity for every instance', async () => {
  await assertExpands({ scale: [[1, 1, 1], [2, 2, 2]] });
  await assertExpands({ rotation: [[0, 0, 0, 1], [0, 0, 1, 0]], node: { t: [1, 2, 3] } });
  await assertExpands({ translation: [[0, 0, 0]], node: { r: [0, S, 0, S] } });
  // Only a custom attribute: it still says how many instances there are, all at the node's own place.
  const r = await assertExpands({ custom: { _ID: [7, 8] }, node: { t: [1, 0, 0] } });
  assert.equal(r.toc.meshes[0].indexCount, 2 * 12);
});

test('a mesh with several primitives is instanced whole; the node\'s children are not multiplied', async () => {
  const spec: SceneSpec = { twoPrimitives: true, translation: [[0, 0, 0], [5, 0, 0], [0, 0, 5]], node: { s: [2, 2, 2] }, child: { t: [0, -4, 0] } };
  const r = await assertExpands(spec);
  const mesh = r.toc.meshes[0];
  assert.equal(mesh.submeshes.length, 2, 'one draw per material, whatever the instance count');
  // Parts are grouped by material; the child (two primitives of its own) is placed once.
  assert.deepEqual(mesh.parts.map((p) => p.name), ['bolt[0]#0', 'bolt[1]#0', 'bolt[2]#0', 'washer#0', 'bolt[0]#1', 'bolt[1]#1', 'bolt[2]#1', 'washer#1']);
});

test('custom per-instance attributes are ignored with one warning for the file', () => {
  const g = new GltfBuilder();
  const m = tetra([0, 1, 2, 3]);
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(m.positions, 'VEC3'), NORMAL: g.accessor(m.normals, 'VEC3') } }] });
  const instanced = (name: string, custom: Record<string, number>): number =>
    g.node({ name, mesh, extensions: { [EXT]: { attributes: { TRANSLATION: g.accessor([1, 0, 0, 2, 0, 0], 'VEC3'), ...custom } } } });
  const colours = g.accessor([255, 0, 0, 255, 0, 255, 0, 255], 'VEC4', { componentType: 5121, normalized: true });
  const ids = g.accessor([1, 2], 'SCALAR', { componentType: 5123 });
  g.scene([instanced('a', { _COLOR_0: colours }), instanced('b', { _ID: ids, _COLOR_0: colours }), instanced('c', {})]);
  const r = buildPack([{ file: 'custom.glb', bytes: g.glb() }]);
  const about = r.warnings.filter((w) => /per-instance/.test(w));
  assert.deepEqual(about, [`custom.glb: ${EXT} per-instance attributes _COLOR_0, _ID are ignored (only TRANSLATION, ROTATION and SCALE are baked)`]);
  assert.equal(r.toc.meshes[0].indexCount, 6 * 12);
  assert.deepEqual([r.stats.assets[0].meshes[0].instancedNodes, r.stats.assets[0].meshes[0].instances], [3, 6]);
});

test('warnings about the mesh come once for the node, not once per instance', () => {
  const g = new GltfBuilder();
  const m = tetra([0, 1, 2, 3]);
  const attributes = { POSITION: g.accessor(m.positions, 'VEC3'), NORMAL: g.accessor(m.normals, 'VEC3'), COLOR_0: g.accessor(m.positions, 'VEC3') };
  const mesh = g.mesh({ primitives: [{ attributes }] });
  const translation = Array.from({ length: 40 }, (_, k) => [k * 2, 0, 0]).flat();
  const empty = g.node({ name: 'nothing', extensions: { [EXT]: { attributes: { TRANSLATION: g.accessor([0, 0, 0], 'VEC3') } } } });
  g.scene([g.node({ name: 'row', mesh, extensions: { [EXT]: { attributes: { TRANSLATION: g.accessor(translation, 'VEC3') } } } }), empty]);
  const r = buildPack([{ file: 'row.glb', bytes: g.glb() }]);
  assert.deepEqual(r.warnings, [
    "row.glb: meshes[0].primitives[0] ('row') attribute COLOR_0 is ignored",
    `row.glb: node 'nothing' has ${EXT} but no mesh; ignored (the extension defines nothing for such a node)`,
  ]);
  assert.equal(r.toc.meshes[0].parts.length, 40);
});

test('the stats report says what the expanded instances cost', () => {
  const r = buildPack([{ file: 'bolts.glb', bytes: sceneGlb({ translation: [[5, 0, 0], [0, 7, 0], [0, 0, 9]], child: { t: [0, -4, 0] } }, 'instanced') }]);
  const s = r.stats.assets[0].meshes[0];
  const mesh = r.toc.meshes[0];
  // Three of the four parts are instances: 12 unshared vertices of 24 bytes and 12 uint16 indices each.
  assert.deepEqual(s.instanced, {
    parts: 3,
    vertices: 36,
    triangles: 12,
    bytes: 3 * (12 * 24 + 12 * 2),
    tocBytes: mesh.parts.filter((p) => p.name.startsWith('bolt[')).reduce((n, p) => n + JSON.stringify(p).length + 1, 0),
  });
  assert.equal(s.rawBytes, 4 * (12 * 24 + 12 * 2));
  const text = formatStats(r.stats);
  assert.match(text, /instancing: 3 instances of 1 nodes expanded into 3 parts: 12 triangles, 36 vertices, 936 B of vertex and index data before compression \(75\.0% of this mesh\), \d+ B of TOC/);
  const plain = buildPack([{ file: 'bolts.glb', bytes: sceneGlb({ translation: [[5, 0, 0]] }, 'plain') }]);
  assert.doesNotMatch(formatStats(plain.stats), /instancing/);
});

test('what cannot be baked, or breaks the specification, fails with the file and the node named', () => {
  const base: SceneSpec = { translation: [[1, 0, 0], [2, 0, 0]], rotation: [[0, 0, 0, 1], [0, 0, 0, 1]], scale: [[1, 1, 1], [1, 1, 1]] };
  const pack = (edit: (g: GltfBuilder, node: any) => void, spec: SceneSpec = base): PackResult =>
    buildPack([{ file: 'bad.glb', bytes: sceneGlb(spec, 'instanced', edit) }]);
  const attrs = (node: any): Record<string, number> => node.extensions[EXT].attributes;
  // Errors raised while reading an accessor name the accessor first and the node inside it.
  const where = /^bad\.glb: .*nodes\[0\] \('bolt'\) EXT_mesh_gpu_instancing/;
  const fails = (edit: (g: GltfBuilder, node: any) => void, message: RegExp, spec?: SceneSpec): void => {
    assert.throws(() => pack(edit, spec), (e: Error) => {
      assert.match(e.message, where);
      assert.match(e.message, message);
      return true;
    });
  };
  assert.doesNotThrow(() => pack(() => {}));

  // A skinned mesh: the node gets a (valid) skin, so the failure is about instancing and nothing else.
  fails((g, node) => {
    const joint = g.node({ name: 'joint' });
    node.skin = g.skin({ joints: [joint] });
  }, /is on a skinned node; instancing of skinned meshes is not supported/);

  // Counts that disagree, between transform attributes and with a custom one.
  fails((g, node) => { attrs(node).SCALE = g.accessor([1, 1, 1], 'VEC3'); }, /SCALE has 1 elements but TRANSLATION has 2/);
  fails((g, node) => { attrs(node)._ID = g.accessor([1, 2, 3], 'SCALAR'); }, /_ID has 3 elements but TRANSLATION has 2/);

  // Accessor shapes and component types the extension does not allow.
  fails((g, node) => { attrs(node).TRANSLATION = g.accessor([1, 0, 0, 1, 2, 0, 0, 1], 'VEC4'); }, /TRANSLATION\) is VEC4, expected VEC3/);
  fails((g, node) => { attrs(node).ROTATION = g.accessor([0, 0, 1, 0, 0, 1], 'VEC3'); }, /ROTATION\) is VEC3, expected VEC4/);
  fails((g, node) => { attrs(node).TRANSLATION = g.accessor([1, 0, 0, 2, 0, 0], 'VEC3', { componentType: SHORT, normalized: true }); },
    /TRANSLATION is stored as normalized SHORT; the extension allows FLOAT$/);
  fails((g, node) => { attrs(node).SCALE = g.accessor([1, 1, 1, 1, 1, 1], 'VEC3', { componentType: 5121 }); },
    /SCALE is stored as UNSIGNED_BYTE; the extension allows FLOAT$/);
  fails((g, node) => { attrs(node).ROTATION = g.accessor([0, 0, 0, 255, 0, 0, 0, 255], 'VEC4', { componentType: 5121, normalized: true }); },
    /ROTATION is stored as normalized UNSIGNED_BYTE; the extension allows FLOAT, normalized BYTE or normalized SHORT/);
  fails((g, node) => { attrs(node).ROTATION = g.accessor([0, 0, 0, 127, 0, 0, 0, 127], 'VEC4', { componentType: BYTE }); },
    /ROTATION is stored as BYTE; the extension allows/);

  // Values no transform can be made from.
  fails((g, node) => { attrs(node).ROTATION = g.accessor([0, 0, 0, 1, 0, 0, 0, 0], 'VEC4'); }, /ROTATION is a zero quaternion at instance 1/);
  fails((g, node) => { attrs(node).TRANSLATION = g.accessor([1, 0, 0, 2, Number.NaN, 0], 'VEC3'); }, /TRANSLATION has a non-finite value at instance 1/);
  fails((g, node) => { attrs(node).SCALE = g.accessor([1, 1, 1, 1, 1, Number.POSITIVE_INFINITY], 'VEC3'); }, /SCALE has a non-finite value at instance 1/);

  // Malformed extension objects.
  fails((_g, node) => { attrs(node).COLOR_0 = 0; }, /has attribute COLOR_0, which the extension does not define/);
  fails((_g, node) => { node.extensions[EXT].attributes = {}; }, /has no attributes, so the number of instances is unknown/);
  fails((_g, node) => { node.extensions[EXT] = {}; }, /has no attributes object/);
  fails((_g, node) => { node.extensions[EXT] = null; }, /is not an object/);
  fails((_g, node) => { attrs(node).TRANSLATION = 99; }, /TRANSLATION refers to missing accessor 99/);
  fails((_g, node) => { attrs(node)._ID = 99; }, /_ID refers to missing accessor 99/);
  fails((g, node) => {
    attrs(node)._ID = g.accessor([1, 2], 'SCALAR');
    g.json.accessors[attrs(node)._ID].count = 0;
  }, /_ID \(accessors\[\d+\]\) has invalid count 0/);
});

test('an expansion over the vertex limit fails before the copies are made', () => {
  const g = new GltfBuilder();
  const src = grid(255); // 65 536 vertices
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(src.positions, 'VEC3'), NORMAL: g.accessor(src.normals, 'VEC3') }, indices: g.accessor(src.indices, 'SCALAR', { componentType: 5125 }) }] });
  // 1025 instances of 4 bytes each ask for 67 174 400 vertices, just over 2²⁶.
  const rotation = g.accessor(Array.from({ length: 1025 * 4 }, (_, i) => (i % 4 === 3 ? 127 : 0)), 'VEC4', { componentType: BYTE, normalized: true });
  g.scene([g.node({ name: 'field', mesh, extensions: { [EXT]: { attributes: { ROTATION: rotation } } } })]);
  assert.throws(
    () => buildPack([{ file: 'field.glb', bytes: g.glb() }]),
    /field\.glb: EXT_mesh_gpu_instancing expands to over 67108864 vertices \(reached at node 'field' with 1025 instances\)/,
  );

  // A custom attribute is never decoded, so no bytes need to back its count: a few bytes of JSON can
  // claim any number of instances. The claim is held to the same limit, and costs nothing before it.
  const claim = (primitive: (h: GltfBuilder) => any): PackResult => {
    const h = new GltfBuilder();
    const mesh = h.mesh({ primitives: [primitive(h)] });
    const ids = h.accessor([1], 'SCALAR');
    h.json.accessors[ids].count = 1e9;
    h.scene([h.node({ name: 'ghost', mesh, extensions: { [EXT]: { attributes: { _ID: ids } } } })]);
    return buildPack([{ file: 'ghost.glb', bytes: h.glb() }]);
  };
  const m = tetra([0, 1, 2, 3]);
  assert.throws(
    () => claim((h) => ({ attributes: { POSITION: h.accessor(m.positions, 'VEC3'), NORMAL: h.accessor(m.normals, 'VEC3') } })),
    /ghost\.glb: EXT_mesh_gpu_instancing expands to over 67108864 vertices \(reached at node 'ghost' with 1000000000 instances\)/,
  );
  // A mesh with nothing to draw is not visited a thousand million times either.
  const points = claim((h) => ({ attributes: { POSITION: h.accessor(m.positions, 'VEC3') }, mode: 0 }));
  assert.equal(points.toc.meshes.length, 0);
  assert.ok(points.warnings.some((w) => /non-triangle mode 0; skipped/.test(w)));
});
