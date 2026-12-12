// A mesh's own vertex attributes through the mesh builder and scene edits: values stay with their vertices through
// the copies a mirrored UV seam makes and the parts a large mesh is split into; names and sizes follow the pack
// format's rules; a scene edit uploads only the vertices whose values changed, seam copies included, and keeps a
// mesh's attributes through a replacement.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh, buildMeshes } from '../../src/asset/mesh-builder.ts';
import { VERTEX_OFFSET_POSITION, dequantizeUnorm16, vertexStrideOf } from '../../src/asset/pack-format.ts';
import { attributeSignature, attributeValues } from '../../src/asset/vertex-attributes.ts';
import type { MeshDesc, SceneContent } from '../../src/scene-contract/content-types.ts';
import { ledgerFromContent } from '../../src/scene/edit-ledger.ts';
import type { EditPlan } from '../../src/scene-contract/edit-plan.ts';
import { createEditQueue, createSceneEditor, publishEdits } from '../../src/scene/edits.ts';

/** A quad whose second triangle (0, 2, 3) is mirrored in UV against the first (0, 1, 2): vertices 0 and 2 get copies. */
const QUAD = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 2, 1] };

/** The dequantised position of each vertex of a mesh. */
function positions(m: MeshDesc): Float32Array {
  const stride = vertexStrideOf(m.layout), view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const out = new Float32Array(m.vertexCount * 3);
  for (let v = 0; v < m.vertexCount; v++) {
    for (let c = 0; c < 3; c++) {
      const q = view.getUint16(v * stride + VERTEX_OFFSET_POSITION + c * 2, true);
      out[v * 3 + c] = dequantizeUnorm16(q, m.aabbMin[c], m.aabbMax[c] - m.aabbMin[c]);
    }
  }
  return out;
}

/** Each vertex's 'here' attribute is its own position, to quantisation (the attribute itself is exact float32). */
function attributeFollowsPosition(m: MeshDesc, label: string): void {
  const here = attributeValues(m, 'here');
  assert.ok(here, `${label}: has 'here'`);
  assert.equal(here.length, m.vertexCount * 3, `${label}: one value for each vertex`);
  const p = positions(m);
  for (let i = 0; i < p.length; i++) {
    const span = m.aabbMax[i % 3] - m.aabbMin[i % 3];
    assert.ok(Math.abs(here[i] - p[i]) <= span / 65535 + 1e-6, `${label}: vertex ${Math.floor(i / 3)} axis ${i % 3}: ${here[i]} vs ${p[i]}`);
  }
}

test('attribute values follow their vertices through the copies a mirrored UV seam makes', () => {
  const m = buildMesh({ ...QUAD, name: 'quad', attributes: [{ name: 'here', size: 3, values: QUAD.positions }, { name: 'bend', size: 1, values: [0.5, 0.25, 1, 0] }] });
  assert.equal(m.vertexCount, 6, 'vertices 0 and 2 are copied for the mirrored triangle');
  attributeFollowsPosition(m, 'quad');
  assert.deepEqual(m.attributes?.map((a) => [a.name, a.size, a.data.byteLength]), [['here', 3, 72], ['bend', 1, 24]]);
  assert.deepEqual([...attributeValues(m, 'bend')!], [0.5, 0.25, 1, 0, 0.5, 1]);
  assert.equal(attributeSignature(m), 'here:3,bend:1');
  // Exactly the values given, as float32.
  const odd = buildMesh({ ...QUAD, name: 'odd', tangents: Array(16).fill(0).map((_, i) => [1, 0, 0, 1][i % 4]), attributes: [{ name: 'w', size: 1, values: [0.1, 1e-30, -3.5e7, 2 ** -20] }] });
  assert.deepEqual([...attributeValues(odd, 'w')!], [Math.fround(0.1), Math.fround(1e-30), -3.5e7, 2 ** -20]);
  // Without attributes the mesh has none, and no key.
  assert.ok(!('attributes' in buildMesh({ ...QUAD, name: 'plain' })));
});

test('a mesh split into parts of at most 65 535 vertices gives each part its vertices\' values', () => {
  const n = 300, positions: number[] = [], indices: number[] = [];
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) positions.push(x, Math.sin(x * 0.1) * Math.cos(z * 0.07), z);
  for (let z = 0; z < n - 1; z++) {
    for (let x = 0; x < n - 1; x++) {
      const v = z * n + x;
      indices.push(v, v + n, v + 1, v + 1, v + n, v + n + 1);
    }
  }
  const parts = buildMeshes({ name: 'terrain', positions, indices, attributes: [{ name: 'here', size: 3, values: positions }] });
  assert.ok(parts.length >= 2, `${parts.length} parts`);
  for (const p of parts) attributeFollowsPosition(p, p.name);
});

test('names and sizes follow the pack format\'s rules; values are counted and finite', () => {
  const fails = (attributes: unknown, message: RegExp): void => {
    assert.throws(() => buildMesh({ ...QUAD, name: 'q', attributes: attributes as never }), message);
  };
  const one = (name: string, size = 1, values: unknown = [0, 0, 0, 0]) => [{ name, size, values }];
  fails(one('2fast'), /buildMesh: mesh 'q': attributes: attribute 0 '2fast' is not a name of 1 to 32 letters, digits and underscores starting with a letter/);
  fails(one('a'.repeat(33)), /is not a name of 1 to 32/);
  fails(one('Normal'), /attribute 0 'Normal' is a built-in vertex input/);
  fails(one('lightmapuv'), /is a built-in vertex input/);
  fails(one('GL_thing'), /starts with gl_ or a_, which shaders reserve/);
  fails(one('a_bend'), /starts with gl_ or a_/);
  fails([...one('bend'), ...one('BEND')], /attribute 'BEND' is named twice/);
  fails(one('bend', 5), /attribute 'bend' has size 5, not 1 to 4 floats/);
  fails(['a', 'b', 'c', 'd', 'e'].map((x) => ({ name: `s${x}`, size: 1, values: [0, 0, 0, 0] })), /has 5 attributes; a mesh has at most 4/);
  fails(one('bend', 1, [0, 0, 0]), /attributes\[0\] \('bend'\) values has 3 numbers, expected 4 \(1 for each of the 4 vertices\)/);
  fails(one('bend', 1, [0, NaN, 0, 0]), /attributes\[0\] \('bend'\) values\[1\] \(vertex 1\) is NaN, not a finite float32/);
  fails(one('bend', 1, null), /attributes\[0\] \('bend'\) has no values/);
  fails('bend', /attributes is not an array/);
  // Four streams of four floats: the most a mesh takes.
  const full = ['p', 'q', 'r', 's'].map((name) => ({ name, size: 4 as const, values: Array(16).fill(1) }));
  assert.equal(buildMesh({ ...QUAD, name: 'q', attributes: full }).attributes?.length, 4);
});

test('a vertex update uploads the runs of each attribute whose values changed, seam copies included', async () => {
  const quad = (bend: number[]): MeshDesc => buildMesh({
    ...QUAD, name: 'flag', mutable: true, ranges: { aabbMin: [0, 0, 0], aabbMax: [1, 1, 0] },
    attributes: [{ name: 'here', size: 3, values: QUAD.positions }, { name: 'bend', size: 1, values: bend }],
  });
  const flat = quad([0, 0, 0, 0]);
  const content: SceneContent = {
    textures: [], materials: [{ name: 'cloth' }], meshes: [flat],
    // The default placement merges; a mesh with attributes is never merged, so its vertices can be updated.
    statics: [{ mesh: 0 }],
  };
  const prepares: EditPlan[] = [];
  const queue = createEditQueue();
  const editor = createSceneEditor(queue, ledgerFromContent(content), {
    prepare(plan) { prepares.push(plan); return Promise.resolve('p'); }, publish() {}, discard() {},
  }, {});
  const e = editor.edit();
  // Vertex 2 changes, and with it its copy (vertex 5); 'here' does not change at all.
  e.updateMesh(0, quad([0, 0, 1, 0]));
  const done = e.commit();
  await new Promise((resolve) => setImmediate(resolve));
  const [u] = prepares[0].updateMeshes;
  assert.deepEqual(u.attributes.map((a) => [a.name, [...a.runs]]), [['here', []], ['bend', [2, 1, 5, 1]]]);
  assert.deepEqual([...u.vertices], [], 'the vertex records are unchanged');
  publishEdits(queue);
  await done;

  // A replacement keeps the attributes' names and sizes.
  const r = editor.edit();
  const other = buildMesh({ ...QUAD, name: 'flag', attributes: [{ name: 'bend', size: 2, values: Array(8).fill(0) }] });
  assert.throws(() => r.replaceMesh(0, other), /the replacement has vertex attributes \[bend:2\], the mesh \[here:3,bend:1\]; a replacement keeps the mesh's attributes/);
  assert.throws(() => r.replaceMesh(0, buildMesh({ ...QUAD, name: 'flag' })), /the replacement has vertex attributes \[\], the mesh \[here:3,bend:1\]/);
  r.abort();
});
