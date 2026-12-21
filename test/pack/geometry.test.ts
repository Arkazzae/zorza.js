import assert from 'node:assert/strict';
import { test } from 'node:test';
import { removeDegenerateTriangles, weldVertices } from '../../src/pack/geometry.ts';
import { generateTangents, packInfluences, quantizeStreams } from '../../src/asset/vertex-streams.ts';
import type { QuantRanges, VertexStreams } from '../../src/asset/vertex-streams.ts';
import { emptyErrors, measureQuantization } from '../../src/pack/quant-errors.ts';
import { mulberry32 } from './fixtures.ts';

const RANGES: QuantRanges = { positionOffset: [0, 0, 0], positionScale: [1, 1, 1], uv0Offset: [0, 0], uv0Scale: [1, 1] };

function streamsOf(rows: { p: number[]; n: number[]; t: number[]; uv0: number[]; uv1: number[]; j: number[]; w: number[] }[]): VertexStreams {
  const f = (k: 'p' | 'n' | 't' | 'uv0' | 'uv1') => Float32Array.from(rows.flatMap((r) => r[k]));
  return {
    count: rows.length,
    position: f('p'),
    normal: f('n'),
    tangent: f('t'),
    uv0: f('uv0'),
    uv1: f('uv1'),
    color: null,
    joints: Uint8Array.from(rows.flatMap((r) => r.j)),
    weights: Uint8Array.from(rows.flatMap((r) => r.w)),
  };
}

test('welding merges identical vertices and never merges vertices that differ in any attribute', () => {
  const base = { p: [0.25, 0.5, 0.75], n: [0, 1, 0], t: [1, 0, 0, 1], uv0: [0.5, 0.5], uv1: [0.25, 0.25], j: [1, 2, 0, 0], w: [200, 55, 0, 0] };
  const variants = [
    { ...base, p: [0.26, 0.5, 0.75] },
    { ...base, p: [0.25, 0.51, 0.75] },
    { ...base, p: [0.25, 0.5, 0.76] },
    { ...base, n: [0, 0.999, 0.0447] },
    { ...base, t: [0.999, 0, 0.0447, 1] },
    { ...base, t: [1, 0, 0, -1] }, // bitangent sign only
    { ...base, uv0: [0.51, 0.5] },
    { ...base, uv0: [0.5, 0.51] },
    { ...base, uv1: [0.26, 0.25] },
    { ...base, uv1: [0.25, 0.26] },
    { ...base, j: [1, 3, 0, 0] },
    { ...base, w: [199, 56, 0, 0] },
  ];
  // Every variant twice, the base three times, interleaved.
  const rows = [base, ...variants, base, ...variants, base];
  const s = streamsOf(rows);
  const indices = Uint32Array.from(rows.map((_, i) => i));
  const bytes = quantizeStreams(s, 'skinned', RANGES);
  const w = weldVertices(bytes, 32, indices);
  assert.equal(w.vertexCount, variants.length + 1);
  for (let a = 0; a < rows.length; a++) {
    for (let b = 0; b < rows.length; b++) {
      const sameBytes = bytes.subarray(a * 32, a * 32 + 32).every((v, k) => v === bytes[b * 32 + k]);
      assert.equal(w.indices[a] === w.indices[b], sameBytes, `rows ${a} and ${b}`);
    }
  }
});

test('welding agrees with a byte-string reference on random vertices with many near-duplicates', () => {
  const rand = mulberry32(5);
  const stride = 24;
  const n = 5000;
  const bytes = new Uint8Array(n * stride);
  for (let i = 0; i < bytes.length; i++) bytes[i] = rand() < 0.97 ? 7 : Math.floor(rand() * 4);
  const indices = Uint32Array.from({ length: n }, (_, i) => i);
  const w = weldVertices(bytes, stride, indices);
  const ref = new Map<string, number>();
  for (let v = 0; v < n; v++) {
    const key = bytes.subarray(v * stride, v * stride + stride).join(',');
    if (!ref.has(key)) ref.set(key, ref.size);
    // Same key → same welded vertex, and the welded vertex holds exactly these bytes.
    assert.deepEqual([...w.vertices.subarray(w.indices[v] * stride, w.indices[v] * stride + stride)], [...bytes.subarray(v * stride, v * stride + stride)]);
  }
  assert.equal(w.vertexCount, ref.size);
});

test('degenerate triangles (repeated index or zero quantised area) are dropped', () => {
  const s = streamsOf([
    { p: [0, 0, 0], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [0, 0], uv1: [0, 0], j: [0, 0, 0, 0], w: [255, 0, 0, 0] },
    { p: [1, 0, 0], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [1, 0], uv1: [0, 0], j: [0, 0, 0, 0], w: [255, 0, 0, 0] },
    { p: [0, 1, 0], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [0, 1], uv1: [0, 0], j: [0, 0, 0, 0], w: [255, 0, 0, 0] },
    { p: [0.5, 0, 0], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [0.5, 0], uv1: [0, 0], j: [0, 0, 0, 0], w: [255, 0, 0, 0] }, // on edge 0–1
    { p: [0, 0, 0], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [0.9, 0.9], uv1: [0, 0], j: [0, 0, 0, 0], w: [255, 0, 0, 0] }, // same position as 0
  ]);
  const bytes = quantizeStreams(s, 'static', RANGES).subarray(0);
  const stride = 24;
  const tri = (...v: number[]) => v;
  const indices = Uint32Array.from([...tri(0, 1, 2), ...tri(0, 0, 2), ...tri(0, 3, 1), ...tri(4, 0, 2), ...tri(2, 1, 0)]);
  assert.equal(bytes.length, 5 * stride);
  const r = removeDegenerateTriangles(bytes, stride, indices);
  assert.deepEqual([...r.indices], [0, 1, 2, 2, 1, 0]);
  assert.equal(r.removed, 3);
});

test('skin influences keep the 4 largest, merge repeated joints and sum to exactly 255', () => {
  const rand = mulberry32(9);
  const j = new Uint8Array(4);
  const w = new Uint8Array(4);
  for (let i = 0; i < 5000; i++) {
    const n = 1 + Math.floor(rand() * 8);
    const joints = Array.from({ length: n }, () => Math.floor(rand() * 6));
    const weights = Array.from({ length: n }, () => (rand() < 0.2 ? 0 : rand()));
    const r = packInfluences(joints, weights, j, w, 0);
    const sum = w.reduce((a, b) => a + b, 0);
    assert.equal(sum, 255);
    for (let s = 0; s < 4; s++) if (w[s] === 0) assert.equal(j[s], 0, 'zero-weight slots use joint 0');
    if (!r.unweighted) {
      // Each kept joint carries at least the share of its merged weight within the top 4, ±1.
      const merged = new Map<number, number>();
      joints.forEach((jj, k) => weights[k] > 0 && merged.set(jj, (merged.get(jj) ?? 0) + weights[k]));
      const top = [...merged.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
      const total = top.reduce((a, [, x]) => a + x, 0);
      for (const [joint, weight] of top) {
        const slot = [...j].findIndex((x, s) => x === joint && w[s] > 0);
        const expected = (weight / total) * 255;
        if (expected >= 1) assert.ok(slot >= 0, `joint ${joint} kept`);
        if (slot >= 0) assert.ok(Math.abs(w[slot] - expected) <= 1, `weight ${w[slot]} vs ${expected}`);
      }
    }
  }
  packInfluences([3, 3], [0.5, 0.5], j, w, 0);
  assert.deepEqual([...j], [3, 0, 0, 0]);
  assert.deepEqual([...w], [255, 0, 0, 0]);
  const r = packInfluences([1, 2], [0, 0], j, w, 0);
  assert.ok(r.unweighted);
  assert.deepEqual([...w], [255, 0, 0, 0]);
});

function quad(uvs: number[]): VertexStreams {
  // Unit quad in the XY plane facing +Z, CCW: 0 (0,0) 1 (1,0) 2 (1,1) 3 (0,1).
  return {
    count: 4,
    position: Float32Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
    normal: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    tangent: null,
    uv0: Float32Array.from(uvs),
    uv1: null,
    color: null,
    joints: null,
    weights: null,
  };
}

test('generated tangents follow glTF UVs: +u is the tangent, image-up the bitangent', () => {
  // glTF UV origin is top-left: y = 1 is v = 0.
  const r = generateTangents(quad([0, 1, 1, 1, 1, 0, 0, 0]), Uint32Array.from([0, 1, 2, 0, 2, 3]), true);
  assert.equal(r.generated, 4);
  for (let v = 0; v < 4; v++) {
    const t = r.streams.tangent as Float32Array;
    assert.ok(Math.abs(t[v * 4] - 1) < 1e-6 && Math.abs(t[v * 4 + 1]) < 1e-6 && Math.abs(t[v * 4 + 2]) < 1e-6);
    // bitangent = sign · cross(N, T) = sign · (0, 1, 0) must point to image-up (+Y here).
    assert.equal(t[v * 4 + 3], 1);
  }
  // Mirrored in u: the tangent flips to −X; cross(+Z, −X) = −Y, so the sign must be −1 to keep the bitangent image-up.
  const m = generateTangents(quad([1, 1, 0, 1, 0, 0, 1, 0]), Uint32Array.from([0, 1, 2, 0, 2, 3]), true);
  const t = m.streams.tangent as Float32Array;
  assert.ok(Math.abs(t[0] + 1) < 1e-6);
  assert.equal(t[3], -1, 'mirrored UVs give a negative bitangent sign');
});

test('vertices shared by faces of opposite UV handedness are split only for normal-mapped materials', () => {
  // Two triangles sharing edge 0–2, the second with mirrored u.
  const s: VertexStreams = {
    count: 4,
    position: Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 0]),
    normal: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    tangent: null,
    uv0: Float32Array.from([0, 1, 1, 1, 0, 0, 1, 1]),
    uv1: null,
    color: null,
    joints: null,
    weights: null,
  };
  const idx = Uint32Array.from([0, 1, 2, 0, 2, 3]);
  const split = generateTangents(s, idx, true);
  assert.equal(split.split, 2); // vertices 0 and 2
  assert.equal(split.streams.count, 6);
  const t = split.streams.tangent as Float32Array;
  const signOf = (v: number) => t[v * 4 + 3];
  assert.deepEqual([signOf(split.indices[0]), signOf(split.indices[1]), signOf(split.indices[2])], [1, 1, 1]);
  assert.deepEqual([signOf(split.indices[3]), signOf(split.indices[4]), signOf(split.indices[5])], [-1, -1, -1]);
  const kept = generateTangents(s, idx, false);
  assert.equal(kept.split, 0);
  assert.equal(kept.streams.count, 4);
});

test('primitives without UVs get an arbitrary orthonormal tangent', () => {
  const s = quad([0, 0, 0, 0, 0, 0, 0, 0]);
  s.uv0 = null;
  const r = generateTangents(s, Uint32Array.from([0, 1, 2, 0, 2, 3]), false);
  assert.equal(r.arbitrary, 4);
  const t = r.streams.tangent as Float32Array;
  for (let v = 0; v < 4; v++) {
    assert.ok(Math.abs(Math.hypot(t[v * 4], t[v * 4 + 1], t[v * 4 + 2]) - 1) < 1e-6);
    assert.ok(Math.abs(t[v * 4 + 2]) < 1e-6, 'perpendicular to +Z');
  }
});

test('the packer measures the largest quantisation errors from the bytes', () => {
  // Over [0, 1] a code is a 65535th: 100.25 of them round down by a quarter, 200.5 are half a step from either code.
  const step = 1 / 65535;
  const s = streamsOf([
    { p: [100.25 * step, 0, 1], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [7.25 * step, 3.125 * step], uv1: [1.25, 0], j: [0, 0, 0, 0], w: [255, 0, 0, 0] },
    { p: [0, 0, 0], n: [0, 0, 1], t: [1, 0, 0, 1], uv0: [0, 0], uv1: [0.5 * step, -0.125], j: [0, 0, 0, 0], w: [255, 0, 0, 0] },
  ]);
  const errors = emptyErrors();
  measureQuantization(quantizeStreams(s, 'skinned', RANGES), s, 'skinned', RANGES, errors);
  const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) < 1e-7, `${what}: ${actual}, not ${expected}`);
  near(errors.position, 0.25 * step, 'position');
  near(errors.uv0, 0.25 * step, 'uv0');
  near(errors.uv0Axis[0], 0.25 * step, 'u');
  near(errors.uv0Axis[1], 0.125 * step, 'v');
  near(errors.uv1, 0.25, 'uv1, clamped');
  assert.equal(errors.uv1Clamped, 2);
  // The axes encode exactly; a general direction is off by less than a hundredth of a degree.
  assert.equal(errors.normalDeg, 0);
  assert.equal(errors.tangentDeg, 0);
  const slanted: VertexStreams = { ...s, normal: Float32Array.from([0.36, 0.48, 0.8, 0, 0, 1]), tangent: Float32Array.from([1, 0, 0, 1, 0.48, 0.64, 0.6, 1]), color: Float32Array.from([1.5, 0, 0.5, 1, 0, 0, 0, 1]) };
  const more = emptyErrors();
  measureQuantization(quantizeStreams(slanted, 'skinned', RANGES, true), slanted, 'skinned', RANGES, more, true);
  assert.ok(more.normalDeg > 0 && more.normalDeg < 0.01, `normal ${more.normalDeg}`);
  assert.ok(more.tangentDeg > 0 && more.tangentDeg < 0.01, `tangent ${more.tangentDeg}`);
  near(more.color, 0.5, 'colour, clamped');
  assert.equal(more.colorClamped, 1);
  // With colours in uv.zw there is no uv1 to measure.
  assert.equal(more.uv1, 0);
});
