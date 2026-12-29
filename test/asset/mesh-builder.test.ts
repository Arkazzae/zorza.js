// buildMesh and buildMeshes (src/asset/mesh-builder.ts): round trip within the quantisers' documented error,
// every validation error, flat meshes, smooth normals, generated tangents, colours, submeshes and the split above
// 65 535 vertices.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh, buildMeshes, type MeshInput } from '../../src/asset/mesh-builder.ts';
import { UNORM16_MAX, octDecodeSnorm16 } from '../../src/asset/pack-format.ts';
import {
  fixNormals, gatherStreams, generateTangents, packInfluences, quantRangesOf, quantizeStreams, type VertexStreams,
} from '../../src/asset/vertex-streams.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { mulberry32 } from '../pack/fixtures.ts';

const DEG = 180 / Math.PI;
const f32 = Math.fround;

function angle(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(a[0], a[1], a[2]) * Math.hypot(b[0], b[1], b[2]));
  return Math.acos(Math.min(1, Math.max(-1, c))) * DEG;
}

function u16(m: MeshDesc): Uint16Array {
  return new Uint16Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength / 2);
}

/** A UV sphere of separate rows, with every attribute, in an off-centre box. */
function sphere(seg: number, seed: number) {
  const rand = mulberry32(seed);
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], tangents: number[] = [];
  const colors: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let j = 0; j <= seg; j++) {
    for (let i = 0; i <= seg; i++) {
      const th = 0.05 + (j / seg) * (Math.PI - 0.1), ph = (i / seg) * Math.PI * 2;
      const n = [Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph)];
      positions.push(3 + n[0] * 1.7, -2 + n[1] * 0.9, 10 + n[2] * 2.3);
      normals.push(n[0] * 3, n[1] * 3, n[2] * 3);
      tangents.push(Math.cos(ph), 0.1 * rand(), -Math.sin(ph), i % 5 === 0 ? -1 : 1);
      uvs.push((i / seg) * 4 - 1, j / seg);
      colors.push(rand(), rand(), rand(), 1);
      joints.push(j % 4, (j + 1) % 4, 7, 9);
      weights.push(1 + rand(), rand(), rand() * 0.25, 0);
    }
  }
  const row = seg + 1;
  for (let j = 0; j < seg; j++) {
    for (let i = 0; i < seg; i++) {
      const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return { positions, normals, uvs, tangents, colors, joints, weights, indices };
}

test('round trip: positions, uv0, normals, tangents, colours and weights come back within the quantisers\' error', () => {
  const s = sphere(24, 1);
  const m = buildMesh({ name: 'ball', ...s });
  assert.equal(m.layout, 'skinned');
  assert.equal(m.vertexCount, s.positions.length / 3);
  assert.equal(m.indexFormat, 'uint16');
  assert.equal(m.vertexColors, true);
  assert.deepEqual(Array.from(u16(m)), s.indices);
  assert.deepEqual(m.submeshes, [{ firstIndex: 0, indexCount: s.indices.length, material: 0 }]);
  const d = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const n = m.vertexCount;
  // Half a step of each range, plus the float32 rounding of the input and of the decode.
  const posTol = [0, 1, 2].map((k) => (m.aabbMax[k] - m.aabbMin[k]) / (2 * UNORM16_MAX) + 4e-6);
  const uvTol = [0, 1].map((k) => (m.uvMax[k] - m.uvMin[k]) / (2 * UNORM16_MAX) + 1e-6);
  const dv = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const jj = new Uint8Array(4), ww = new Uint8Array(4);
  for (let v = 0; v < n; v++) {
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(d.positions[v * 3 + k] - f32(s.positions[v * 3 + k])) <= posTol[k], `position ${v}.${k}`);
    for (let k = 0; k < 2; k++) assert.ok(Math.abs(d.uv0[v * 2 + k] - f32(s.uvs[v * 2 + k])) <= uvTol[k], `uv0 ${v}.${k}`);
    const nIn = s.normals.slice(v * 3, v * 3 + 3);
    assert.ok(angle(d.normals.subarray(v * 3, v * 3 + 3), nIn) < 0.005, `normal ${v}`);
    // The tangent comes back orthonormalised against the normal, with its sign.
    const t = s.tangents.slice(v * 4, v * 4 + 3), dot = (t[0] * nIn[0] + t[1] * nIn[1] + t[2] * nIn[2]) / 9;
    const ortho = [t[0] - nIn[0] * dot, t[1] - nIn[1] * dot, t[2] - nIn[2] * dot];
    assert.ok(angle(d.tangents.subarray(v * 4, v * 4 + 3), ortho) < 0.005, `tangent ${v}`);
    assert.equal(d.tangents[v * 4 + 3], s.tangents[v * 4 + 3] < 0 ? -1 : 1, `sign ${v}`);
    for (let k = 0; k < 4; k++) assert.equal(dv.getUint8(v * 32 + 20 + k), Math.round(f32(s.colors[v * 4 + k]) * 255), `colour ${v}.${k}`);
    // Weights: the packer's influences, ordered by weight and summing to 255.
    const wIn = s.weights.slice(v * 4, v * 4 + 4).map(f32), jIn = s.joints.slice(v * 4, v * 4 + 4).map((j, k) => (wIn[k] > 0 ? j : 0));
    packInfluences(jIn, wIn, jj, ww, 0);
    for (let k = 0; k < 4; k++) {
      assert.equal(dv.getUint8(v * 32 + 24 + k), jj[k], `joint ${v}.${k}`);
      assert.equal(dv.getUint8(v * 32 + 28 + k), ww[k], `weight ${v}.${k}`);
    }
    const total = ww[0] + ww[1] + ww[2] + ww[3];
    assert.equal(total, 255);
    for (let k = 0; k < 4; k++) {
      if (ww[k] === 0) continue;
      const exact = (wIn[s.joints.slice(v * 4, v * 4 + 4).indexOf(jj[k])] / (wIn[0] + wIn[1] + wIn[2] + wIn[3])) * 255;
      assert.ok(Math.abs(ww[k] - exact) < 1, `weight ${v}.${k}: ${ww[k]} for ${exact}`);
    }
  }
});

test('a flat mesh (one axis of zero range) quantises that axis to code 0 and decodes it exactly', () => {
  const m = buildMesh({
    name: 'floor', positions: [-2, 0.75, -1, 2, 0.75, -1, 2, 0.75, 3, -2, 0.75, 3], indices: [0, 2, 1, 0, 3, 2],
    normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  });
  assert.equal(m.aabbMin[1], 0.75);
  assert.equal(m.aabbMax[1], 0.75);
  const d = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const dv = new DataView(m.vertices.buffer);
  for (let v = 0; v < 4; v++) {
    assert.equal(dv.getUint16(v * 24 + 2, true), 0);
    assert.equal(d.positions[v * 3 + 1], 0.75);
  }
  // A mesh without uvs has a zero uv0 range and stores 0.
  const bare = buildMesh({ name: 'bare', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  assert.deepEqual([...Array.from(bare.uvMin), ...Array.from(bare.uvMax)], [0, 0, 0, 0]);
});

test('missing normals are smooth: the area-weighted mean over the triangles that use a vertex', () => {
  // A box of 8 shared corners, two triangles a face: a corner's normal is the sum of the cross products of the
  // triangles at it (each twice its triangle's area), so it points outward between the faces.
  const positions = [0, 0, 0, 2, 0, 0, 2, 1, 0, 0, 1, 0, 0, 0, 1, 2, 0, 1, 2, 1, 1, 0, 1, 1];
  const indices = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];
  const m = buildMesh({ name: 'box', positions, indices });
  const d = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const sum = new Float64Array(24);
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]].map((v) => positions.slice(v * 3, v * 3 + 3));
    const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], f = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]];
    for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) sum[indices[t + k] * 3 + i] += n[i];
  }
  for (let v = 0; v < 8; v++) {
    assert.ok(angle(d.normals.subarray(v * 3, v * 3 + 3), sum.subarray(v * 3, v * 3 + 3)) < 0.005, `corner ${v}`);
    const out = [0, 1, 2].map((k) => positions[v * 3 + k] - [1, 0.5, 0.5][k]);
    assert.ok(d.normals[v * 3] * out[0] + d.normals[v * 3 + 1] * out[1] + d.normals[v * 3 + 2] * out[2] > 0, `corner ${v} points out`);
  }
  // The same as the packer's repair of zero normals; a vertex no triangle uses gets +Y.
  const lonely = buildMesh({ name: 'lonely', positions: [...positions, 5, 5, 5], indices });
  const dl = decodeVertices(lonely.layout, lonely.vertices, lonely.vertexCount, lonely.aabbMin, lonely.aabbMax, lonely.uvMin, lonely.uvMax);
  assert.ok(angle(dl.normals.subarray(24, 27), [0, 1, 0]) < 0.005);
  const s: VertexStreams = {
    count: 9, position: Float32Array.from([...positions, 5, 5, 5]), normal: new Float32Array(27), tangent: null, uv0: null, uv1: null,
    color: null, joints: null, weights: null,
  };
  fixNormals(s, Uint32Array.from(indices));
  const t = generateTangents(s, Uint32Array.from(indices), true);
  assert.deepEqual(lonely.vertices, quantizeStreams(t.streams, 'static', quantRangesOf([t.streams])));
});

test('missing tangents are generated as the packer generates them, splitting a vertex at a mirrored UV seam', () => {
  // Two triangles that share the edge 1–2, the second with u mirrored: vertices 1 and 2 are used with both
  // handednesses, so each gets a copy, appended after the four input vertices.
  const input: MeshInput = {
    name: 'seam', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 1, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 2, 1, 3],
  };
  const plain = buildMesh(input);
  assert.equal(plain.vertexCount, 4);
  const mirrored = buildMesh({ ...input, uvs: [0, 1, 1, 1, 0, 0, -1, 0] });
  assert.ok(mirrored.vertexCount > 4);
  // The input's vertices keep their place: only appended vertices are new.
  const a = new Uint8Array(mirrored.vertices.subarray(0, 4 * 24)), stride = 24;
  for (let v = 0; v < 4; v++) {
    assert.deepEqual(a.subarray(v * stride, v * stride + 6), plain.vertices.subarray(v * stride, v * stride + 6), `position ${v}`);
  }
  const d = decodeVertices('static', mirrored.vertices, mirrored.vertexCount, mirrored.aabbMin, mirrored.aabbMax, mirrored.uvMin, mirrored.uvMax);
  const signs = new Set<number>();
  for (let v = 0; v < mirrored.vertexCount; v++) signs.add(d.tangents[v * 4 + 3]);
  assert.deepEqual([...signs].sort(), [-1, 1]);
  // Without uvs there is nothing to derive a tangent from: any perpendicular, as the packer does.
  const none = buildMesh({ ...input, uvs: undefined });
  const dn = decodeVertices('static', none.vertices, 4, none.aabbMin, none.aabbMax, none.uvMin, none.uvMax);
  for (let v = 0; v < 4; v++) assert.ok(Math.abs(dn.tangents[v * 4 + 2]) < 1e-4, `tangent ${v} lies in the plane`);
});

test('colours: Uint8Array bytes are stored as they are, floats in [0, 1] rounded; uv.zw holds them', () => {
  const count = 256;
  const positions: number[] = [], indices: number[] = [];
  for (let v = 0; v < count; v++) positions.push(v, (v * 7) % 13, (v * 3) % 5);
  for (let v = 0; v + 2 < count; v += 3) indices.push(v, v + 1, v + 2);
  const bytes = new Uint8Array(count * 4);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + (i >> 2)) & 255;
  for (const colors of [bytes, new Uint8ClampedArray(bytes)]) {
    const m = buildMesh({ name: 'bytes', positions, indices, colors });
    assert.equal(m.vertexColors, true);
    for (let v = 0; v < count; v++) assert.deepEqual(m.vertices.subarray(v * 24 + 20, v * 24 + 24), bytes.subarray(v * 4, v * 4 + 4), `vertex ${v}`);
  }
  const floats = Array.from(bytes, (b) => b / 255);
  floats[0] = 0.3; // rounds to 77 (76.5)
  const m = buildMesh({ name: 'floats', positions, indices, colors: floats });
  assert.equal(m.vertices[20], Math.round(f32(0.3) * 255));
  for (let i = 1; i < bytes.length; i++) assert.equal(m.vertices[(i >> 2) * 24 + 20 + (i & 3)], bytes[i]);
  // No colours: no flag, and uv.zw holds the lightmap UV (or 0).
  const lm = buildMesh({ name: 'lightmapped', positions, indices, lightmapUvs: Array.from({ length: count * 2 }, (_, i) => (i % 3) / 2) });
  assert.equal(lm.vertexColors, undefined);
  assert.equal(new DataView(lm.vertices.buffer).getUint16(24 + 20, true), UNORM16_MAX);
});

test('submeshes are kept as given; without them one range is drawn with `material`', () => {
  const s = sphere(6, 2);
  const tris = s.indices.length;
  const submeshes = [{ firstIndex: 0, indexCount: 36, material: 3 }, { firstIndex: 36, indexCount: tris - 72, material: 0 }, { firstIndex: tris - 36, indexCount: 36, material: 3 }];
  const m = buildMesh({ name: 'parts', positions: s.positions, indices: s.indices, submeshes });
  assert.deepEqual(m.submeshes, submeshes);
  assert.notEqual(m.submeshes, submeshes);
  const one = buildMesh({ name: 'one', positions: s.positions, indices: s.indices, material: 5 });
  assert.deepEqual(one.submeshes, [{ firstIndex: 0, indexCount: tris, material: 5 }]);
  assert.equal(one.indicesChecked, true);
});

/** A (n+1)² grid in the XZ plane, two submeshes (left and right halves), every vertex shared by its quads. */
function bigGrid(n: number) {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push(i * 0.01 - 1, Math.sin(i * 0.05) * 0.1, j * 0.01); uvs.push(i / n, j / n); }
  const left: number[] = [], right: number[] = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      (i < n / 2 ? left : right).push(a, c, b, b, c, d);
    }
  }
  for (const k of left) indices.push(k);
  for (const k of right) indices.push(k);
  return { positions, uvs, indices, submeshes: [{ firstIndex: 0, indexCount: left.length, material: 1 }, { firstIndex: left.length, indexCount: right.length, material: 2 }] };
}

test('more than 65 535 vertices: buildMesh fails and says to use buildMeshes, which splits with shared ranges', () => {
  const g = bigGrid(260); // 68 121 vertices
  const input: MeshInput = { name: 'field', positions: g.positions, uvs: g.uvs, indices: g.indices, submeshes: g.submeshes, normals: g.positions.map((_, i) => (i % 3 === 1 ? 1 : 0)) };
  assert.throws(() => buildMesh(input), (e: Error) => e.name === 'EngineError' && /'field' has 68121 vertices/.test(e.message) && /buildMeshes/.test(e.message));
  const parts = buildMeshes(input);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map((p) => p.name), ['field/0', 'field/1']);
  // The whole input, quantised once: every part's vertex records are these, so seams are byte-identical.
  const count = g.positions.length / 3;
  const s: VertexStreams = {
    count, position: Float32Array.from(g.positions), normal: Float32Array.from(input.normals as number[]), tangent: null,
    uv0: Float32Array.from(g.uvs), uv1: null, color: null, joints: null, weights: null,
  };
  fixNormals(s, Uint32Array.from(g.indices));
  const t = generateTangents(s, Uint32Array.from(g.indices), true);
  const ranges = quantRangesOf([t.streams]);
  const whole = quantizeStreams(t.streams, 'static', ranges);
  let at = 0;
  const seen = new Map<number, number>();
  const materials: number[] = [];
  for (const p of parts) {
    assert.ok(p.vertexCount <= 65535);
    assert.equal(p.indexFormat, 'uint16');
    assert.deepEqual(Array.from(p.aabbMin), ranges.positionOffset);
    assert.deepEqual([0, 1, 2].map((k) => p.aabbMax[k] - p.aabbMin[k]), ranges.positionScale);
    assert.deepEqual(Array.from(p.uvMin), ranges.uv0Offset);
    assert.equal(p.boundsMin, undefined);
    const idx = u16(p);
    for (const sm of p.submeshes) {
      materials.push(sm.material);
      for (let k = sm.firstIndex; k < sm.firstIndex + sm.indexCount; k++) {
        const src = g.indices[at++];
        assert.deepEqual(p.vertices.subarray(idx[k] * 24, idx[k] * 24 + 24), whole.subarray(src * 24, src * 24 + 24), `index ${at - 1}`);
        seen.set(src, (seen.get(src) ?? 0) | (1 << parts.indexOf(p)));
      }
    }
  }
  assert.equal(at, g.indices.length);
  assert.deepEqual(materials, [1, 2, 2]);
  // Some vertices are in both parts (the seam), and they hold the same bytes in both (checked above).
  assert.ok([...seen.values()].filter((b) => b === 3).length > 0);
  // wideIndices keeps it one mesh, with uint32 indices and the same vertex bytes as the parts.
  const wide = buildMesh({ ...input, wideIndices: true });
  assert.equal(wide.indexFormat, 'uint32');
  assert.equal(wide.vertexCount, count);
  assert.deepEqual(wide.vertices, whole);
  assert.deepEqual(Array.from(new Uint32Array(wide.indices.buffer, wide.indices.byteOffset, wide.indices.byteLength / 4)), g.indices);
  assert.deepEqual(wide.submeshes, g.submeshes);
  // Vertices that tangent generation adds count: 65 535 vertices whose uv0 is mirrored down the middle column
  // become 65 535 + 257, and the message says where they came from.
  const mirror: number[] = [], mirrorUv: number[] = [], mirrorIdx: number[] = [];
  for (let j = 0; j < 257; j++) for (let i = 0; i < 255; i++) { mirror.push(i, 0, j); mirrorUv.push(Math.abs(i - 127) / 127, j / 256); }
  for (let j = 0; j < 256; j++) {
    for (let i = 0; i < 254; i++) {
      const a = j * 255 + i, b = a + 1, c = a + 255, d = c + 1;
      mirrorIdx.push(a, c, b, b, c, d);
    }
  }
  const seam: MeshInput = { name: 'seam', positions: mirror, uvs: mirrorUv, indices: mirrorIdx, normals: mirror.map((_, i) => (i % 3 === 1 ? 1 : 0)) };
  assert.throws(() => buildMesh(seam), (e: Error) => /'seam' has 65792 vertices \(257 of them added by tangent generation at mirrored UV seams\)/.test(e.message));
  assert.equal(buildMeshes(seam).reduce((n, p) => n + p.vertexCount, 0) >= 65792, true);
  // At or under the limit the indices stay uint16 with or without it, and buildMeshes gives buildMesh's mesh.
  const small = { name: 'small', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };
  assert.deepEqual(buildMeshes(small), [buildMesh(small)]);
  assert.deepEqual(buildMesh({ ...small, wideIndices: true }), buildMesh(small));
});

/** Asserts that `input` fails with an EngineError naming the mesh and matching `field`. */
function fails(input: Partial<MeshInput> & Record<string, unknown>, field: RegExp, fn: (i: MeshInput) => unknown = buildMesh): void {
  const base: MeshInput = { name: 'thing', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], indices: [0, 1, 2, 2, 1, 3] };
  assert.throws(() => fn({ ...base, ...input } as MeshInput), (e: Error) => {
    assert.equal(e.name, 'EngineError');
    assert.match(e.message, /'thing'|needs a name/);
    assert.match(e.message, field);
    return true;
  });
}

test('every invalid input fails at build, naming the mesh and the field', () => {
  const four = (n: number, v = 0.5) => Array.from({ length: 4 * n }, () => v);
  // Names and shapes.
  fails({ name: '' }, /needs a name/);
  fails({ positions: [0, 0, 0, 1, 0] }, /positions has 5 numbers/);
  fails({ positions: [] }, /positions has 0 numbers/);
  fails({ indices: [0, 1] }, /indices has 2 entries/);
  // Array lengths that do not match the vertex count.
  fails({ normals: [0, 1, 0] }, /normals has 3 numbers, expected 12/);
  fails({ uvs: [0, 0, 1] }, /uvs has 3 numbers, expected 8/);
  fails({ tangents: four(3) }, /tangents has 12 numbers, expected 16/);
  fails({ lightmapUvs: [0, 0] }, /lightmapUvs has 2 numbers/);
  fails({ colors: four(5) }, /colors has 20 numbers/);
  fails({ joints: four(3, 0), weights: four(4) }, /joints has 12 numbers/);
  fails({ joints: four(4, 0), weights: four(2) }, /weights has 8 numbers/);
  // Values that are not finite (in float32: 1e39 is Infinity).
  fails({ positions: [0, 0, 0, 1, NaN, 0, 0, 1, 0, 1, 1, 0] }, /positions\[4\] \(vertex 1\) is NaN/);
  fails({ uvs: [0, 0, Infinity, 0, 0, 1, 1, 1] }, /uvs\[2\]/);
  fails({ normals: [0, 1e39, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0] }, /normals\[1\] \(vertex 0\) is 1e\+39, not a finite float32/);
  fails({ weights: [NaN, 1, 0, 0, ...four(3)], joints: four(4, 0) }, /weights\[0\]/);
  fails({ positions: [-3e38, 0, 0, 3e38, 0, 0, 0, 1, 0, 1, 1, 0] }, /positions span more than a float32 holds on axis x/);
  // Indices.
  fails({ indices: [0, 1, 4, 2, 1, 3] }, /indices\[2\] is 4, not a vertex/);
  fails({ indices: [0, 1, -1, 2, 1, 3] }, /indices\[2\] is -1/);
  fails({ indices: [0, 1.5, 2, 2, 1, 3] }, /indices\[1\] is 1.5/);
  // Directions.
  fails({ normals: [0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1] }, /normals of vertex 1 has zero length/);
  fails({ normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], tangents: [1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1] }, /tangents of vertex 1 is zero or parallel/);
  fails({ normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], tangents: [1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 2, 1, 1, 0, 0, 1] }, /tangents of vertex 2 is zero or parallel/);
  // Colours and lightmap UVs.
  fails({ colors: four(4), lightmapUvs: [0, 0, 1, 0, 0, 1, 1, 1] }, /colors and lightmapUvs both given/);
  fails({ colors: [0, 0, 0, 1, 0.5, 1.2, 0, 1, ...four(2)] }, /colors\[5\] \(vertex 1\) is 1\.2\d*, outside \[0, 1\]; pass a Uint8Array/);
  fails({ colors: [0, 0, 0, 1, 0.5, 255, 0, 1, ...four(2)] }, /colors\[5\]/);
  fails({ lightmapUvs: [0, 0, 1, 0, 0, 1.5, 1, 1] }, /lightmapUvs\[5\] \(vertex 2\) is 1.5, outside \[0, 1\]/);
  // Skin.
  fails({ joints: four(4, 0) }, /joints and weights come together/);
  fails({ weights: four(4) }, /joints and weights come together/);
  fails({ joints: [0, 1, 2, 256, ...four(3, 0)], weights: four(4) }, /joints\[3\] \(vertex 0\) is 256/);
  fails({ joints: [0, 1, 2, 0.5, ...four(3, 0)], weights: four(4) }, /joints\[3\] \(vertex 0\) is 0.5/);
  fails({ joints: four(4, 0), weights: [1, 0, 0, 0, 1, -0.5, 0, 0, ...four(2)] }, /weights\[5\] \(vertex 1\) is -0.5, negative/);
  fails({ joints: four(4, 0), weights: [1, 0, 0, 0, 0, 0, 0, 0, ...four(2)] }, /weights of vertex 1 are all 0/);
  // Submeshes and materials.
  fails({ submeshes: [{ firstIndex: 1, indexCount: 3, material: 0 }] }, /submeshes\[0\]\.firstIndex is 1/);
  fails({ submeshes: [{ firstIndex: 0, indexCount: 4, material: 0 }] }, /submeshes\[0\]\.indexCount is 4/);
  fails({ submeshes: [{ firstIndex: 3, indexCount: 6, material: 0 }] }, /submeshes\[0\] covers indices 3 to 8, past the 6 indices/);
  fails({ submeshes: [{ firstIndex: 0, indexCount: 6, material: -1 }] }, /submeshes\[0\]\.material is -1/);
  fails({ submeshes: [] }, /submeshes is empty/);
  fails({ material: 1.5 }, /material is 1.5/);
  fails({ material: 0, submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }] }, /submeshes or material, not both/);
  fails({ wideIndices: 1 as unknown as boolean }, /wideIndices is 1, not a boolean/);
  fails({ wideIndices: true }, /wideIndices is for buildMesh/, buildMeshes);
  assert.equal(buildMeshes({ name: 'thing', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], wideIndices: false }).length, 1);
  // buildMeshes validates the same way and names itself.
  fails({ uvs: [0] }, /^buildMeshes: mesh 'thing': uvs has 1 numbers/, buildMeshes);
});

test('a run of one direction is quantised as its vertices are one by one', () => {
  // Runs of equal normals and tangents, their ends (one component apart, -0 against 0) and every optional stream.
  const directions = [[0, 0, 1], [0, -0, 1], [1, 0, 0], [0.6, 0.8, 0], [0.6, 0.8, 1e-3], [-0.36, 0.48, -0.8]];
  const runs = [0, 0, 0, 1, 0, 2, 2, 3, 3, 4, 4, 5, 5, 5];
  const count = runs.length;
  const random = mulberry32(7);
  const floats = (n: number): Float32Array => Float32Array.from({ length: n }, () => random());
  for (const [skinned, colors, tangents] of [[false, false, true], [true, true, true], [false, true, false], [true, false, false]]) {
    const s: VertexStreams = {
      count, position: floats(count * 3), normal: Float32Array.from(runs.flatMap((r) => directions[r])),
      // The tangent runs break where the normal runs do not.
      tangent: tangents ? Float32Array.from(runs.flatMap((r, v) => [...directions[v === 7 ? 5 : r], v % 2 ? 1 : -1])) : null,
      uv0: floats(count * 2), uv1: floats(count * 2), color: colors ? floats(count * 4) : null,
      joints: skinned ? Uint8Array.from({ length: count * 4 }, (_, i) => i % 7) : null,
      weights: skinned ? Uint8Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 255)) : null,
    };
    const layout = skinned ? 'skinned' : 'static', ranges = quantRangesOf([s]);
    const whole = quantizeStreams(s, layout, ranges, colors);
    // A vertex on its own has no vertex before it: every code is computed.
    const alone = runs.flatMap((_, v) => [...quantizeStreams(gatherStreams(s, [v]), layout, ranges, colors)]);
    assert.deepEqual([...whole], alone);
  }
});

test('random streams with runs of repeated directions are quantised as their vertices are one by one', () => {
  const random = mulberry32(21);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const floats = (n: number, from: number, span: number): Float32Array => Float32Array.from({ length: n }, () => from + span * random());
  for (let round = 0; round < 200; round++) {
    const count = 1 + Math.floor(random() * 40);
    // Few directions, some on the axes with signed zeros, so that runs and near repeats are common.
    const directions = Array.from({ length: 3 }, () => random() < 0.4
      ? pick([[1, 0, 0], [0, -1, 0], [-0, 0, -1], [0, -0, 1]])
      : [random() - 0.5, random() - 0.5, random() - 0.5]);
    const normals: number[][] = [], tangents: number[][] = [];
    for (let v = 0; v < count; v++) {
      normals.push(v > 0 && random() < 0.6 ? normals[v - 1] : pick(directions));
      tangents.push([...(v > 0 && random() < 0.6 ? tangents[v - 1].slice(0, 3) : pick(directions)), pick([-1, 1])]);
    }
    const skinned = random() < 0.4, colors = random() < 0.3;
    const s: VertexStreams = {
      count, position: floats(count * 3, -3, 6), normal: Float32Array.from(normals.flat()),
      tangent: random() < 0.7 ? Float32Array.from(tangents.flat()) : null,
      uv0: random() < 0.7 ? floats(count * 2, -2, 4) : null, uv1: random() < 0.5 ? floats(count * 2, -0.2, 1.4) : null,
      color: colors && random() < 0.8 ? floats(count * 4, -0.2, 1.4) : null,
      joints: skinned ? Uint8Array.from({ length: count * 4 }, () => Math.floor(random() * 32)) : null,
      weights: skinned ? Uint8Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 255)) : null,
    };
    const layout = skinned ? 'skinned' : 'static', ranges = quantRangesOf([s]);
    const alone = Array.from({ length: count }, (_, v) => [...quantizeStreams(gatherStreams(s, [v]), layout, ranges, colors)]);
    assert.deepEqual([...quantizeStreams(s, layout, ranges, colors)], alone.flat(), `round ${round}`);
  }
});

test('tangents without UVs are those of UVs that are all one point', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const normal = new Float32Array([0, 0, 1, 1, 0, 0, 0, -0.6, 0.8, -1, 0, 0]);
  const streams = (uv0: Float32Array | null): VertexStreams => ({
    count: 4, position: positions, normal, tangent: null, uv0, uv1: null, color: null, joints: null, weights: null,
  });
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  for (const split of [true, false]) {
    const none = generateTangents(streams(null), indices, split), flat = generateTangents(streams(new Float32Array(8)), indices, split);
    assert.deepEqual(none.streams.tangent, flat.streams.tangent);
    assert.deepEqual([none.indices, none.generated, none.arbitrary, none.split], [indices, 0, 4, 0]);
  }
});

test('pick reaches the mesh as given: \'posed\' is what lets a mesh that bends be picked', () => {
  const bent: MeshInput = {
    name: 'arm', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2],
    joints: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0], weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
  };
  for (const pick of [true, 'posed'] as const) {
    assert.equal(buildMesh({ ...bent, pick }).pick, pick);
    assert.equal(buildMeshes({ ...bent, pick })[0].pick, pick);
  }
  assert.equal(buildMesh(bent).pick, undefined);
});
