// Vertex encoding, the procedural generators (winding, tangent sign) and the
// static merge, all on the real quantised layouts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeVertices, encodeVertices, SKINNED_STRIDE, STATIC_STRIDE, vertexBufferLayout } from '../../src/render/vertex-layout.ts';
import { mergeStatics, MERGE_MAX_VERTICES } from '../../src/render/static-merge.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import * as pack from '../../src/asset/pack-format.ts';
import { box, builder, capsule, cylinder, finish, plane, roundedPanel, sphere, torus, type MeshBuilder } from '../../examples/shared/mesh-gen.ts';
import { planStatics } from '../../src/render/static-world.ts';
import * as quat from '../../src/core/math/quat.ts';
import * as vec3 from '../../src/core/math/vec3.ts';

function decodeMesh(m: MeshDesc) {
  return decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
}

function indicesOf(m: MeshDesc): Uint16Array | Uint32Array {
  return m.indexFormat === 'uint32' ? new Uint32Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength / 4) : new Uint16Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength / 2);
}

test('vertex layouts match ARCHITECTURE §5 and the pack format', () => {
  const s = vertexBufferLayout('static'), k = vertexBufferLayout('skinned');
  assert.equal(s.arrayStride, 24);
  assert.equal(k.arrayStride, 32);
  assert.equal(STATIC_STRIDE, pack.STATIC_VERTEX_STRIDE);
  assert.equal(SKINNED_STRIDE, pack.SKINNED_VERTEX_STRIDE);
  const attrs = [...k.attributes];
  for (const a of pack.VERTEX_LAYOUTS.skinned.attributes) {
    const mine = attrs.find(x => x.shaderLocation === a.shaderLocation)!;
    assert.equal(mine.offset, a.offset, a.name);
    assert.equal(mine.format, a.format, a.name);
  }
  assert.deepEqual([...s.attributes].map(a => a.format), ['unorm16x4', 'snorm16x4', 'unorm16x4']);
});

test('encode/decode round trip: positions within half a quantisation step, frames and signs kept', () => {
  const b = builder();
  box(b, 2, 1, 4, 3, 2, 0);
  const m = finish(b, 'box');
  const d = decodeMesh(m);
  for (let i = 0; i < m.vertexCount; i++) {
    for (let k = 0; k < 3; k++) {
      const step = (m.aabbMax[k] - m.aabbMin[k]) / 65535;
      assert.ok(Math.abs(d.positions[i * 3 + k] - b.pos[i * 3 + k]) <= step * 0.5 + 1e-6);
    }
    const n = [d.normals[i * 3], d.normals[i * 3 + 1], d.normals[i * 3 + 2]];
    assert.ok(n[0] * b.nrm[i * 3] + n[1] * b.nrm[i * 3 + 1] + n[2] * b.nrm[i * 3 + 2] > 0.99999);
    assert.equal(d.tangents[i * 4 + 3], b.tan[i * 4 + 3]);
    for (let k = 0; k < 2; k++) assert.ok(Math.abs(d.uv0[i * 2 + k] - b.uv0[i * 2 + k]) < 1e-4);
  }
  // face 0 has mirrored u: both bitangent signs must be present
  const signs = new Set(Array.from({ length: m.vertexCount }, (_, i) => d.tangents[i * 4 + 3]));
  assert.deepEqual([...signs].sort(), [-1, 1]);
  // bitangent sign is stored the way the pack format reads it
  const u16 = new Uint16Array(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength / 2);
  for (let i = 0; i < m.vertexCount; i++) assert.equal(pack.decodeBitangentSign(u16[i * 12 + 3]), b.tan[i * 4 + 3]);
});

test('skinned encoding: joints kept, weights sum to exactly 255', () => {
  const b = builder();
  capsule(b, 0.2, 1.5, 12, 10, true);
  const m = finish(b, 'capsule', { layout: 'skinned' });
  assert.equal(m.vertices.byteLength, m.vertexCount * 32);
  for (let i = 0; i < m.vertexCount; i++) {
    const w = m.vertices.subarray(i * 32 + 28, i * 32 + 32);
    assert.equal(w[0] + w[1] + w[2] + w[3], 255);
    const j = m.vertices.subarray(i * 32 + 24, i * 32 + 28);
    assert.ok(j[0] <= 2 && j[1] <= 2);
  }
});

/** Every non-degenerate triangle is counter-clockwise seen from its vertex normals' side. */
function assertWinding(name: string, b: MeshBuilder): void {
  const P = b.pos, N = b.nrm;
  let checked = 0;
  for (let t = 0; t < b.idx.length; t += 3) {
    const [a, c, d] = [b.idx[t], b.idx[t + 1], b.idx[t + 2]];
    const e1 = [P[c * 3] - P[a * 3], P[c * 3 + 1] - P[a * 3 + 1], P[c * 3 + 2] - P[a * 3 + 2]];
    const e2 = [P[d * 3] - P[a * 3], P[d * 3 + 1] - P[a * 3 + 1], P[d * 3 + 2] - P[a * 3 + 2]];
    const g = vec3.cross(vec3.create(), e1, e2);
    if (vec3.length(g) < 1e-12) continue;
    const n = [0, 1, 2].map(k => N[a * 3 + k] + N[c * 3 + k] + N[d * 3 + k]);
    assert.ok(vec3.dot(g, n) > 0, `${name}: triangle ${t / 3} is clockwise`);
    checked++;
  }
  assert.ok(checked > 0);
}

/** sign · cross(N, T) must point along −∂P/∂v, i.e. towards decreasing v ("image up"). */
function assertTangentSigns(name: string, b: MeshBuilder): void {
  for (let t = 0; t < b.idx.length; t += 3) {
    const ids = [b.idx[t], b.idx[t + 1], b.idx[t + 2]];
    const p = ids.map(i => [b.pos[i * 3], b.pos[i * 3 + 1], b.pos[i * 3 + 2]]);
    const uv = ids.map(i => [b.uv0[i * 2], b.uv0[i * 2 + 1]]);
    const e1 = vec3.sub(vec3.create(), p[1], p[0]), e2 = vec3.sub(vec3.create(), p[2], p[0]);
    const du1 = uv[1][0] - uv[0][0], dv1 = uv[1][1] - uv[0][1], du2 = uv[2][0] - uv[0][0], dv2 = uv[2][1] - uv[0][1];
    const det = du1 * dv2 - du2 * dv1;
    if (Math.abs(det) < 1e-10 || vec3.length(vec3.cross(vec3.create(), e1, e2)) < 1e-10) continue;
    // ∂P/∂v from the triangle
    const dPdv = vec3.scale(vec3.create(), vec3.sub(vec3.create(), vec3.scale(vec3.create(), e2, du1), vec3.scale(vec3.create(), e1, du2)), 1 / det);
    const i = ids[0];
    const n = [b.nrm[i * 3], b.nrm[i * 3 + 1], b.nrm[i * 3 + 2]], tg = [b.tan[i * 4], b.tan[i * 4 + 1], b.tan[i * 4 + 2]];
    const bt = vec3.scale(vec3.create(), vec3.cross(vec3.create(), n, tg), b.tan[i * 4 + 3]);
    assert.ok(vec3.dot(bt, dPdv) < 0, `${name}: triangle ${t / 3} bitangent points along +v`);
  }
}

test('procedural meshes: counter-clockwise winding and glTF tangent signs', () => {
  const shapes: [string, (b: MeshBuilder) => void][] = [
    ['plane', b => plane(b, 2, 2, 3, 3, 2)],
    ['sphere', b => sphere(b, 1, 16, 12)],
    ['torus', b => torus(b, 1, 0.3, 16, 8)],
    ['box mirrored', b => box(b, 1, 2, 3, 2, 1, 0)],
    ['cylinder', b => cylinder(b, 0.5, 1, 16, 2)],
    ['capsule', b => capsule(b, 0.3, 1.5, 12, 12)],
    ['rounded panel', b => roundedPanel(b, 0.6, 0.9, 0.02, 0.05, 3, 0, 1)],
  ];
  for (const [name, make] of shapes) {
    const b = builder();
    make(b);
    assertWinding(name, b);
    assertTangentSigns(name, b);
  }
});

test('large meshes switch to uint32 indices', () => {
  const b = builder();
  sphere(b, 1, 300, 230);
  const m = finish(b, 'big');
  assert.ok(m.vertexCount > 65535);
  assert.equal(m.indexFormat, 'uint32');
  const idx = indicesOf(m);
  assert.ok(Math.max(...idx.subarray(idx.length - 100)) > 65535);
});

test('static merge: singletons merge into world space, repeated meshes stay instanced', () => {
  const mk = (make: (b: MeshBuilder) => void, material: number): MeshDesc => { const b = builder(); make(b); return finish(b, 'm', { material }); };
  const meshes = [
    mk(b => box(b, 1, 1, 1, 1), 0),
    mk(b => sphere(b, 0.5, 8, 6), 0),
    mk(b => torus(b, 0.5, 0.2, 8, 6), 1), // used twice → instanced
    mk(b => sphere(b, 0.5, 8, 6), 2), // blend material → instanced
    mk(b => sphere(b, 0.4, 8, 6), 0),
  ];
  const q = quat.fromAxisAngle(quat.create(), [0, 1, 0], 0.7);
  const statics = [
    { mesh: 0, position: [3, 0, 0], rotation: Array.from(q), scale: 2, lightmap: { atlas: 0, scale: [0.5, 0.5], offset: [0.5, 0] } },
    { mesh: 1, position: [-2, 1, 0], rotation: [0, 0, 0, 1], scale: 1 },
    { mesh: 2, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 },
    { mesh: 2, position: [0, 0, 5], rotation: [0, 0, 0, 1], scale: 1 },
    { mesh: 3, position: [0, 3, 0], rotation: [0, 0, 0, 1], scale: 1 },
    { mesh: 4, position: [0, 0, 9], rotation: [0, 0, 0, 1], scale: 1, materials: [1] },
  ];
  const r = mergeStatics({ meshes, statics, mergeableMaterial: m => m !== 2 });
  assert.deepEqual(r.instanced, [2, 3, 4]);
  // box (lightmapped, atlas 0) and sphere (no lightmap) differ in atlas → two groups; the override puts static 5 in material 1
  assert.equal(r.merged.length, 3);
  assert.deepEqual(r.merged.map(g => g.material).sort(), [0, 0, 1]);
  const boxGroup = r.merged.find(g => g.atlas === 0)!;
  const merged = r.meshes[boxGroup.mesh];
  const d = decodeMesh(merged);
  const src = decodeMesh(meshes[0]);
  // every merged triangle corner equals the transformed source corner (within quantisation);
  // merged vertices are in first-use order, so compare through the index buffers
  const tol = Math.max(...[0, 1, 2].map(k => merged.aabbMax[k] - merged.aabbMin[k])) / 65535 + 2 * 2 / 65535;
  const expected = vec3.create();
  const mi = indicesOf(merged), si = indicesOf(meshes[0]);
  for (let k = 0; k < meshes[0].submeshes[0].indexCount; k++) {
    const i = si[k], j = mi[k];
    vec3.transformQuat(expected, [src.positions[i * 3] * 2, src.positions[i * 3 + 1] * 2, src.positions[i * 3 + 2] * 2], q);
    vec3.add(expected, expected, [3, 0, 0]);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(d.positions[j * 3 + c] - expected[c]) <= tol);
    const n = vec3.transformQuat(vec3.create(), [src.normals[i * 3], src.normals[i * 3 + 1], src.normals[i * 3 + 2]], q);
    assert.ok(vec3.dot(n, [d.normals[j * 3], d.normals[j * 3 + 1], d.normals[j * 3 + 2]]) > 0.9999);
    // lightmap placement baked into uv1
    assert.ok(Math.abs(d.uv1![j * 2] - (src.uv1![i * 2] * 0.5 + 0.5)) < 1e-4);
  }
  assert.equal(merged.submeshes[0].indexCount, meshes[0].submeshes[0].indexCount);
});

test('static merge: meshes above the vertex limit stay instanced', () => {
  const mk = (rings: number): MeshDesc => { const b = builder(); sphere(b, 0.5, 16, rings); return finish(b, 'm', { material: 0 }); };
  const meshes = [mk(6), mk(40), mk(6)];
  const at = (x: number, mesh: number) => ({ mesh, position: [x, 0, 0], rotation: [0, 0, 0, 1], scale: 1 });
  const statics = [at(0, 0), at(1, 1), at(2, 2)];
  const limit = meshes[1].vertexCount - 1;
  assert.ok(meshes[0].vertexCount <= limit && meshes[2].vertexCount <= limit);
  const r = mergeStatics({ meshes, statics, mergeableMaterial: () => true, maxVertices: limit });
  assert.deepEqual(r.instanced, [1]);
  assert.equal(r.merged.length, 1);
  assert.deepEqual(r.merged[0].sources, [0, 2]);
  assert.ok(MERGE_MAX_VERTICES >= 4096);
});

test('static merge: a mesh with vertex attributes of its own stays instanced, an empty list does not count', () => {
  const mk = (): MeshDesc => { const b = builder(); box(b, 1, 1, 1, 1); return finish(b, 'b', { material: 0 }); };
  const plain = mk(), empty = { ...mk(), attributes: [] };
  const bent = { ...mk(), attributes: [{ name: 'bend', size: 1 as const, data: new Uint8Array(plain.vertexCount * 4) }] };
  const at = (x: number, mesh: number) => ({ mesh, position: [x, 0, 0], rotation: [0, 0, 0, 1], scale: 1 });
  const r = mergeStatics({ meshes: [plain, bent, empty], statics: [at(0, 0), at(2, 1), at(4, 2)], mergeableMaterial: () => true });
  assert.deepEqual(r.instanced, [1]);
  assert.deepEqual(r.merged.map(g => g.sources), [[0, 2]]);
});

test('static plan: chunks follow a uniform grid and merging never crosses chunks', () => {
  const mk = (): MeshDesc => { const b = builder(); box(b, 1, 1, 1, 1); return finish(b, 'b', { material: 0 }); };
  const meshes = Array.from({ length: 6 }, mk);
  const at = (x: number, z: number, mesh: number) => ({ mesh, position: [x, 0.5, z], rotation: [0, 0, 0, 1], scale: 1 });
  // two in cell (0,0,0), one in (1,0,0), two in (0,0,−1), one far away
  const statics = [at(1, 1, 0), at(5, 3, 1), at(20, 1, 2), at(2, -3, 3), at(9, -12, 4), at(400, 400, 5)];
  const plan = planStatics(meshes, statics, 16, true, () => true);
  assert.equal(plan.chunkCount, 4);
  const c = Array.from(plan.chunkOfStatic);
  assert.equal(c[0], c[1]);
  assert.equal(c[3], c[4]);
  assert.equal(new Set(c).size, 4);
  assert.deepEqual(plan.instanced, []);
  assert.equal(plan.merged.length, 4); // one merged mesh per chunk (same material)
  for (const g of plan.merged) for (const s of g.sources) assert.equal(plan.chunkOfStatic[s], g.chunk);
  const unmerged = planStatics(meshes, statics, 16, false, () => true);
  assert.deepEqual(unmerged.instanced, [0, 1, 2, 3, 4, 5]);
  assert.equal(unmerged.mergedMeshes.length, 0);
});
