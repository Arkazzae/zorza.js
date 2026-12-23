// Marching Cubes and the editable chunks of `zorzajs/marching-cubes`. Expected values are worked out from analytic
// surfaces, Euler's formula, the face rule and the engine's vertex decode, not from the code under test.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CASES, EDGES, FACES, chunkMeshInput, chunkRanges, createFieldChunk, editFieldChunks, marchingCubes, sampleField, type FieldChunk,
} from '../../src/asset/marching-cubes.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { Geometry } from '../../src/asset/primitives.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

/** A fixed sequence of numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = Math.imul(state, 1664525) + 1013904223 >>> 0;
    return state / 2 ** 32;
  };
}

const vertex = (g: Geometry, i: number): number[] => [g.positions[i * 3], g.positions[i * 3 + 1], g.positions[i * 3 + 2]];
const key = (g: Geometry, i: number): string => Array.from(new Uint32Array(g.positions.buffer, g.positions.byteOffset + i * 12, 3)).join();

/**
 * Every directed edge occurs once and its reverse once. `id` names a vertex: its index, or its position bits to
 * weld the vertices separate chunks keep apart. Returns the Euler characteristic V - E + F.
 */
function closedManifold(g: Geometry, id: (i: number) => string | number = (i) => i): number {
  const edges = new Set<string>(), used = new Set<string | number>();
  for (let i = 0; i < g.indices.length; i += 3) {
    const t = [id(g.indices[i]), id(g.indices[i + 1]), id(g.indices[i + 2])];
    assert.equal(new Set(t).size, 3, 'a triangle repeats a vertex');
    for (let k = 0; k < 3; k++) {
      const edge = `${t[k]}>${t[(k + 1) % 3]}`;
      assert.ok(!edges.has(edge), `edge ${edge} used twice in one direction`);
      edges.add(edge);
      used.add(t[k]);
    }
  }
  for (const edge of edges) assert.ok(edges.has(edge.split('>').reverse().join('>')), `edge ${edge} has no neighbour`);
  return used.size - edges.size / 2 + g.indices.length / 3;
}

function signedVolume(g: Geometry): number {
  let six = 0;
  for (let i = 0; i < g.indices.length; i += 3) {
    const [a, b, c] = [vertex(g, g.indices[i]), vertex(g, g.indices[i + 1]), vertex(g, g.indices[i + 2])];
    six += a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }
  return six / 6;
}

const sphereDistance = (p: number[], r: number): number => Math.abs(Math.hypot(...p) - r);


test('the case table draws on each face exactly the segments of the face rule', () => {
  for (let mask = 0; mask < 256; mask++) {
    const inside = (c: number): boolean => (mask >> c & 1) === 1;
    const directed = new Set<string>();
    for (let i = 0; i < CASES[mask].length; i += 3) for (let k = 0; k < 3; k++) directed.add(`${CASES[mask][i + k]},${CASES[mask][i + (k + 1) % 3]}`);
    for (const face of FACES) {
      const onFace = (e: number): boolean => EDGES[e].every((c) => face.includes(c));
      // The triangle edges in this face that no other triangle of the cell closes.
      const drawn = [...directed].filter((s) => s.split(',').every((e) => onFace(Number(e))));
      // By the rule: each run of inside corners is cut off from the side that enters it to the side that leaves it.
      const expected: string[] = [];
      const side = (k: number): number => EDGES.findIndex((e) => e.includes(face[k % 4]) && e.includes(face[(k + 1) % 4]));
      for (let k = 0; k < 4; k++) {
        if (inside(face[k]) || !inside(face[(k + 1) % 4])) continue;
        let end = k + 1;
        while (inside(face[(end + 1) % 4])) end++;
        expected.push(`${side(k)},${side(end)}`);
      }
      assert.deepEqual(drawn.sort(), expected.sort(), `case ${mask}, face ${face}`);
    }
    // Only edges with one inside end carry vertices, and each of them does.
    const crossed = EDGES.flatMap(([a, b], e) => inside(a) !== inside(b) ? [e] : []);
    assert.deepEqual([...new Set(CASES[mask])].sort((a, b) => a - b), crossed);
  }
});

const CELLS = [24, 24, 24] as const, H = 0.125, ORIGIN = [-1.5, -1.5, -1.5] as const;
const field = (f: (x: number, y: number, z: number) => number) => marchingCubes(sampleField(f, CELLS, H, ORIGIN), { maxTriangles: 1e6 });
const ball = (cx: number, r: number) => (x: number, y: number, z: number): number => r - Math.hypot(x - cx, y, z);

test('sphere, torus and touching blobs are closed, outward and of the right Euler characteristic', () => {
  const sphere = field(ball(0, 1));
  assert.equal(closedManifold(sphere), 2);
  // Linear interpolation of a distance field is off by at most h^2 / 8r, here 0.002.
  for (let i = 0; i < sphere.positions.length / 3; i++) {
    const p = vertex(sphere, i), r = Math.hypot(...p);
    assert.ok(sphereDistance(p, 1) < 0.003, `${r}`);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(sphere.normals[i * 3 + k] - p[k] / r) < 0.01);
  }
  assert.ok(Math.abs(signedVolume(sphere) / (4 / 3 * Math.PI) - 1) < 0.02);
  const torus = field((x, y, z) => 0.3 - Math.hypot(Math.hypot(x, z) - 0.9, y));
  assert.equal(closedManifold(torus), 0);
  assert.ok(Math.abs(signedVolume(torus) / (2 * Math.PI ** 2 * 0.9 * 0.3 ** 2) - 1) < 0.05);
  const merged = field((x, y, z) => Math.max(ball(-0.55, 0.6)(x, y, z), ball(0.55, 0.6)(x, y, z)));
  assert.equal(closedManifold(merged), 2);
  const apart = field((x, y, z) => Math.max(ball(-0.7, 0.5)(x, y, z), ball(0.7, 0.5)(x, y, z)));
  assert.equal(closedManifold(apart), 4);
  // Two inside samples across a face diagonal: the rule keeps them apart, two octahedra.
  const values = new Float64Array(5 * 5 * 3).fill(-1);
  values[1 + 5 * (1 + 5)] = values[2 + 5 * (2 + 5)] = 1;
  const diagonal = marchingCubes({ values, dims: [5, 5, 3], spacing: 1 }, { maxTriangles: 100 });
  assert.equal(diagonal.indices.length / 3, 16);
  assert.equal(closedManifold(diagonal), 4);
});

test('all 4096 patterns of two neighbouring cells stay closed', () => {
  for (let pattern = 1; pattern < 4096; pattern++) {
    const values = new Float64Array(5 * 4 * 4).fill(-1);
    for (let i = 0; i < 12; i++) if (pattern >> i & 1) values[1 + i % 3 + 5 * (1 + (i / 3 & 1) + 4 * (1 + (i / 6 | 0)))] = 1;
    const g = marchingCubes({ values, dims: [5, 4, 4], spacing: 1 }, { maxTriangles: 1000 });
    closedManifold(g);
    assert.ok(signedVolume(g) > 0, `pattern ${pattern}`);
  }
});

test('random fields with ambiguous faces stay closed', () => {
  let ambiguous = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const next = random(seed), n = 10;
    // Every third seed uses three levels, so that many samples equal the iso value.
    const values = Float64Array.from({ length: n ** 3 }, (_, i) => {
      const onBox = [i % n, (i / n | 0) % n, i / n / n | 0].some((c) => c === 0 || c === n - 1);
      return onBox ? -1 : seed % 3 ? next() * 2 - 1 : Math.floor(next() * 3) - 1;
    });
    const at = (p: number[]): boolean => values[p[0] + n * (p[1] + n * p[2])] > 0;
    for (let axis = 0; axis < 3; axis++) for (let i = 0; i < n ** 3; i++) {
      const p = [i % n, (i / n | 0) % n, i / n / n | 0];
      const b = (axis + 1) % 3, c = (axis + 2) % 3;
      if (p[b] === n - 1 || p[c] === n - 1) continue;
      const q = (db: number, dc: number): boolean => { const r = p.slice(); r[b] += db; r[c] += dc; return at(r); };
      if (q(0, 0) === q(1, 1) && q(1, 0) === q(0, 1) && q(0, 0) !== q(1, 0)) ambiguous++;
    }
    const g = marchingCubes({ values, dims: [n, n, n], spacing: 0.5 }, { maxTriangles: 1e5 });
    closedManifold(g);
    assert.ok(signedVolume(g) > 0, `seed ${seed}`);
    for (let i = 0; i < g.normals.length; i += 3) assert.ok(Math.abs(Math.hypot(g.normals[i], g.normals[i + 1], g.normals[i + 2]) - 1) < 1e-6);
    buildMesh({ name: 'random', ...g });
  }
  assert.ok(ambiguous > 1000, `${ambiguous} ambiguous faces`);
});

test('a zero gradient takes the normal of the surrounding triangles', () => {
  // Along x the samples alternate, so every central difference is zero: the vertices at x = 1.5 and 2.5, between two
  // interior samples, get no direction from the gradient.
  const row = [-1, 1, -1, 1, -1];
  const values = Float64Array.from({ length: 45 }, (_, i) => row[i % 5]);
  const g = marchingCubes({ values, dims: [5, 3, 3], spacing: 1 }, { maxTriangles: 100 });
  assert.equal(g.indices.length / 3, 32);
  // Each inside layer x = 1 and x = 3 is a slab open at the box, its two faces looking along -x and +x.
  for (let i = 0; i < g.positions.length / 3; i++) {
    const x = g.positions[i * 3], side = Math.floor(x) % 2 ? 1 : -1;
    assert.deepEqual(Array.from(g.normals.subarray(i * 3, i * 3 + 3), (n) => n + 0), [side, 0, 0]);
  }
});

test('samples near the largest number keep their normals and their crossings', () => {
  // A plane: inside below x = 1.5, so every crossing is half way between two samples and every normal is +x.
  for (const big of [1e200, Number.MAX_VALUE]) {
    const values = Float64Array.from({ length: 36 }, (_, i) => i % 4 < 2 ? big : -big);
    const g = marchingCubes({ values, dims: [4, 3, 3], spacing: 1 }, { maxTriangles: 100 });
    assert.equal(g.indices.length / 3, 8);
    for (let i = 0; i < g.positions.length / 3; i++) {
      assert.equal(g.positions[i * 3], 1.5);
      assert.deepEqual(Array.from(g.normals.subarray(i * 3, i * 3 + 3), (n) => n + 0), [1, 0, 0]);
    }
    buildMesh({ name: 'huge', ...g });
  }
});

test('Marching Cubes limits and bad input are refused', () => {
  const sphere = sampleField(ball(0, 1), CELLS, H, ORIGIN);
  const count = marchingCubes(sphere, { maxTriangles: 1e6 }).indices.length / 3;
  assert.throws(() => marchingCubes(sphere, { maxTriangles: count - 1 }), new RegExp(`needs ${count} triangles, maxTriangles is ${count - 1}`));
  assert.equal(marchingCubes(sphere, { maxTriangles: count }).indices.length, count * 3);
  const flat = { values: new Float64Array(8), dims: [2, 2, 2] as const, spacing: 1 };
  assert.equal(marchingCubes(flat, { maxTriangles: 1 }).indices.length, 0);
  assert.throws(() => marchingCubes({ ...flat, values: new Float64Array(7) }, { maxTriangles: 1 }), /values needs 8/);
  assert.throws(() => marchingCubes({ ...flat, spacing: 0 }, { maxTriangles: 1 }), /spacing/);
  assert.throws(() => marchingCubes({ ...flat, margin: 1 }, { maxTriangles: 1 }), /at least 4/);
  assert.throws(() => marchingCubes({ ...flat, values: [0, 0, 0, NaN, 0, 0, 0, 0] }, { maxTriangles: 1 }), /values\[3\] is not finite/);
  assert.throws(() => marchingCubes(flat, { maxTriangles: 0 }), /maxTriangles/);
  assert.throws(() => marchingCubes({ ...flat, dims: [1024, 1024, 128] }, { maxTriangles: 1 }), /exceed/);
  const vertices = marchingCubes(sphere, { maxTriangles: 1e6 }).positions.length / 3;
  assert.throws(() => marchingCubes(sphere, { maxTriangles: count, maxVertices: vertices - 1, name: 'ball' }), new RegExp(`'ball': needs ${vertices} vertices, maxVertices is ${vertices - 1}`));
  assert.equal(marchingCubes(sphere, { maxTriangles: count, maxVertices: vertices }).positions.length, vertices * 3);
});

// The position of every vertex as the vertex shader computes it from the stored bytes and the record's float32 offset
// and scale: offset + unorm16 * scale, each step rounded to float32, or with the multiply and add fused.
function decoded(mesh: MeshDesc, fused: boolean): { position: number[]; frame: number[] }[] {
  const view = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  const offset = Array.from(mesh.aabbMin, Math.fround), scale = [0, 1, 2].map((k) => Math.fround(mesh.aabbMax[k] - mesh.aabbMin[k]));
  return Array.from({ length: mesh.vertexCount }, (_, i) => ({
    position: [0, 1, 2].map((k) => {
      const n = Math.fround(view.getUint16(i * 24 + k * 2, true) / 65535);
      return Math.fround(offset[k] + (fused ? n * scale[k] : Math.fround(n * scale[k])));
    }),
    // The normal and tangent words.
    frame: [view.getUint32(i * 24 + 8, true), view.getUint32(i * 24 + 12, true)],
  }));
}

// The vertices a chunk's mesh has on the face of its box across `axis`: position and frame words, sorted. Which vertices
// those are is read from the same field meshed at the origin, where float32 rounds no crossing onto a face.
function onFace(chunk: FieldChunk, mesh: MeshDesc, axis: number, side: 0 | 1, fused: boolean): string[] {
  const local = marchingCubes({ ...chunk.field, offset: [0, 0, 0] }, CHUNK), all = decoded(mesh, fused);
  assert.equal(all.length, local.positions.length / 3);
  return all.filter((_, i) => local.positions[i * 3 + axis] === side * chunk.cells * chunk.step)
    .map((v) => `${v.position.join()} ${v.frame.join()}`).sort();
}

/** A value per lattice point, the same whoever asks: -1 to 1 from a hash of the point. */
const noise = (seed: number, step: number) => (x: number, y: number, z: number): number => {
  let h = Math.imul(x / step | 0, 374761393) ^ Math.imul(y / step | 0, 668265263) ^ Math.imul(z / step | 0, 1274126177) ^ seed;
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 31 - 1;
};

const CHUNK = { maxTriangles: 1e6 };

test('every shared point of neighbouring chunks decodes to one float32 position, near and far', () => {
  // [cells, step, chunk]: at the origin, with negative coordinates, 4 and 100 km out, and at the last chunk allowed.
  const places: [number, number, [number, number, number]][] = [
    [6, 1, [0, 0, 0]], [6, 0.25, [-3, -1, -2]], [7, 0.125, [4681, -2, 3]], [5, 4, [5000, 0, -5000]],
    [6, 0.5, [2 ** 24 / 6 - 3 | 0, -(2 ** 24 / 6 | 0) + 1, 2 ** 24 / 6 - 3 | 0]],
  ];
  let seam = 0;
  for (const [cells, step, at] of places) for (let seed = 1; seed <= 3; seed++) {
    const value = noise(seed, step);
    const meshes = new Map<string, { chunk: FieldChunk; mesh: MeshDesc }>();
    for (let i = 0; i < 8; i++) {
      const d = [i & 1, i >> 1 & 1, i >> 2];
      const chunk = createFieldChunk({ at: [at[0] + d[0], at[1] + d[1], at[2] + d[2]], cells, step, value });
      meshes.set(d.join(), { chunk, mesh: buildMesh(chunkMeshInput(chunk, CHUNK)) });
    }
    for (const [key, one] of meshes) for (let axis = 0; axis < 3; axis++) {
      const d = key.split(',').map(Number);
      if (d[axis] !== 0) continue;
      d[axis] = 1;
      const two = meshes.get(d.join())!;
      for (const fused of [false, true]) {
        const own = onFace(one.chunk, one.mesh, axis, 1, fused), other = onFace(two.chunk, two.mesh, axis, 0, fused);
        assert.ok(own.length > 5, `${own.length} seam vertices`);
        assert.deepEqual(other, own, `cells ${cells}, step ${step}, chunk ${at}, seed ${seed}, face ${key} axis ${axis}`);
        // The shared coordinate is the face itself, to the bit.
        for (const v of own) assert.equal(Number(v.split(' ')[0].split(',')[axis]), (at[axis] + 1) * cells * step);
        seam += own.length;
      }
    }
  }
  assert.ok(seam > 3000, `${seam}`);
});

test('the rule needs both halves: a mesh over its own box, or past 2^24 steps, does not decode its lattice', () => {
  // Sloping ground: the two chunks' surfaces fill different heights, so their own boxes differ.
  const value = (x: number, y: number, z: number): number => 0.4 + 0.29 * x + 0.17 * z - y, a = createFieldChunk({ at: [0, 0, 0], cells: 6, step: 0.25, value });
  const b = createFieldChunk({ at: [1, 0, 0], cells: 6, step: 0.25, value });
  const own = [a, b].map((chunk) => buildMesh({ ...chunkMeshInput(chunk, CHUNK), ranges: undefined }));
  assert.notDeepEqual(onFace(a, own[0], 0, 1, false), onFace(b, own[1], 0, 0, false));
  // 2^24 + 1 is the first whole number float32 does not hold.
  assert.equal(Math.fround(2 ** 24 + 1), 2 ** 24);
  assert.throws(() => createFieldChunk({ at: [2 ** 22, 0, 0], cells: 4, step: 1, value }), /beyond 16777216 steps/);
  assert.throws(() => chunkRanges([0, -(2 ** 22), 0], 4, 1), /beyond 16777216 steps/);
  createFieldChunk({ at: [2 ** 22 - 2, 0, -(2 ** 22) + 1], cells: 4, step: 1, value });
  assert.deepEqual(chunkRanges([-1, 0, 2], 16, 0.5), { aabbMin: [-8, 0, 16], aabbMax: [0, 8, 24] });
});

test('chunks that share a sample layer give one closed surface', () => {
  // A blobby shape across all seams, with an ambiguous lattice pattern from the ripple.
  const f = (x: number, y: number, z: number): number => 0.9 - Math.hypot(x, y, z) + 0.3 * Math.sin(9 * x) * Math.sin(9 * y) * Math.sin(9 * z);
  const step = 0.125, cells = 12;
  const whole = marchingCubes(sampleField(f, [24, 24, 24], step, [0, 0, 0], [-12, -12, -12]), { maxTriangles: 1e6 });
  const parts = Array.from({ length: 8 }, (_, i) => marchingCubes(
    createFieldChunk({ at: [(i & 1) - 1, (i >> 1 & 1) - 1, (i >> 2) - 1], cells, step, value: f }).field, { maxTriangles: 1e6 }));
  const positions: number[] = [], indices: number[] = [];
  for (const g of parts) {
    const base = positions.length / 3;
    for (const p of g.positions) positions.push(p);
    for (const i of g.indices) indices.push(base + i);
  }
  const joined: Geometry = { positions: Float32Array.from(positions), normals: whole.normals, uvs: whole.uvs, indices: Uint32Array.from(indices), groups: [] };
  assert.equal(joined.indices.length, whole.indices.length);
  closedManifold(joined, (i) => key(joined, i));
});

test('an edit changes each copy of a shared sample and names the chunks to mesh again', () => {
  const cells = 8, step = 0.5;
  const ground = (_x: number, y: number): number => 2 - y;
  const chunks: FieldChunk[] = [];
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) chunks.push(createFieldChunk({ at: [x, 0, z], cells, step, value: ground }));
  const named = (list: FieldChunk[]): string[] => list.map((c) => c.at.join()).sort();
  const sphere = (c: number[], r: number) => (x: number, y: number, z: number, old: number): number => Math.min(old, Math.hypot(x - c[0], y - c[1], z - c[2]) - r);
  const dig = (c: number[], r: number): FieldChunk[] => editFieldChunks(chunks, { min: [c[0] - r, c[1] - r, c[2] - r], max: [c[0] + r, c[1] + r, c[2] + r] }, sphere(c, r));
  // Well inside chunk (0, 0, 0), which spans 0 to 4 m: no other chunk holds a sample that changes.
  assert.deepEqual(named(dig([2, 2, 2], 0.8)), ['0,0,0']);
  // Nothing left to remove there.
  assert.deepEqual(dig([2, 2, 2], 0.8), []);
  // On the face x = 4 and within one step of it: both chunks.
  assert.deepEqual(named(dig([4, 2, 2], 0.6)), ['0,0,0', '1,0,0']);
  // Reaching x = 4.5, the margin layer of chunk 0, but no cell of it: chunk 0 is named for its normals.
  assert.deepEqual(named(editFieldChunks(chunks, { min: [4.5, 2, 2], max: [4.5, 2, 2] }, () => -5)), ['0,0,0', '1,0,0']);
  // At a corner of four chunks.
  assert.deepEqual(named(dig([0, 2, 0], 0.7)), ['-1,0,-1', '-1,0,0', '0,0,-1', '0,0,0']);

  // Whatever the edits, a lattice point has one value in every chunk that holds it.
  let s = 7;
  const next = (): number => (s = Math.imul(s, 1664525) + 1013904223 >>> 0) / 2 ** 32;
  for (let n = 0; n < 40; n++) dig([next() * 12 - 4, next() * 4, next() * 12 - 4], 0.3 + next());
  const seen = new Map<string, number>();
  let shared = 0;
  for (const chunk of chunks) {
    const side = cells + 3, { values, offset } = chunk.field;
    for (let i = 0; i < values.length; i++) {
      const point = [offset![0] - 1 + i % side, offset![1] - 1 + (i / side | 0) % side, offset![2] - 1 + (i / side / side | 0)].join();
      if (seen.has(point)) { shared++; assert.equal(values[i], seen.get(point), point); }
      else seen.set(point, values[i]);
    }
  }
  assert.ok(shared > 3000, `${shared}`);
  assert.throws(() => editFieldChunks(chunks, { min: [1, 1, 1], max: [0, 1, 1] }, () => 0), /box needs/);
  assert.throws(() => editFieldChunks(chunks, { min: [1, 1, 1], max: [2, 2, Infinity] }, () => 0), /box needs/);
  assert.throws(() => editFieldChunks(chunks, { min: [1, 1, 1], max: [2, 2, 2] }, () => NaN), /not a finite float32/);
});

test('a chunk mesh keeps its name, box and layout from empty to full, and refuses past its capacity by name', () => {
  const chunk = createFieldChunk({ at: [1, -1, 0], cells: 4, step: 1, value: () => -1, name: 'cave' });
  const empty = buildMesh(chunkMeshInput(chunk, { maxTriangles: 100 }));
  assert.deepEqual([empty.name, empty.vertexCount, empty.indices.byteLength, empty.indexFormat], ['cave', 1, 6, 'uint16']);
  assert.deepEqual([Array.from(empty.aabbMin), Array.from(empty.aabbMax)], [[4, -4, 0], [8, 0, 4]]);
  // One inside sample: an octahedron of 6 vertices and 8 triangles.
  editFieldChunks([chunk], { min: [6, -2, 2], max: [6, -2, 2] }, () => 1);
  const one = buildMesh(chunkMeshInput(chunk, { maxTriangles: 8, material: 2 }));
  assert.deepEqual([one.name, one.vertexCount, one.indices.byteLength / 6, one.submeshes[0].material], ['cave', 6, 8, 2]);
  assert.deepEqual([Array.from(one.aabbMin), Array.from(one.aabbMax)], [[4, -4, 0], [8, 0, 4]]);
  assert.throws(() => chunkMeshInput(chunk, { maxTriangles: 7 }), /'cave': needs 8 triangles, maxTriangles is 7/);
  assert.equal(createFieldChunk({ at: [1, -1, 0], cells: 4, step: 1, value: () => -1 }).name, 'chunk 1,-1,0');
});

test('a chunk above 65 535 vertices is refused by name unless wideIndices', () => {
  // Alternating samples along every axis cross all lattice edges: 3 * 29 * 30 * 30 = 78 300 vertices at 29 cells.
  const chunk = createFieldChunk({ at: [0, 0, 0], cells: 29, step: 1, value: (x, y, z) => (x + y + z) & 1 ? 1 : -1, name: 'foam' });
  assert.throws(() => chunkMeshInput(chunk, { maxTriangles: 1e6 }), /'foam': needs 78300 vertices, maxVertices is 65535/);
  const mesh = buildMesh(chunkMeshInput(chunk, { maxTriangles: 1e6, wideIndices: true }));
  assert.deepEqual([mesh.vertexCount, mesh.indexFormat], [78300, 'uint32']);
});

test('bad chunk input is refused', () => {
  const value = (): number => 0;
  const make = (change: object) => () => createFieldChunk({ at: [0, 0, 0], cells: 8, step: 1, value, ...change });
  assert.throws(make({ step: 0.3 }), /power of two/);
  assert.throws(make({ step: 0 }), /power of two/);
  assert.throws(make({ step: -2 }), /power of two/);
  assert.throws(make({ step: Infinity }), /power of two/);
  assert.throws(make({ cells: 0 }), /cells must be/);
  assert.throws(make({ cells: 257 }), /cells must be/);
  assert.throws(make({ cells: 1.5 }), /cells must be/);
  assert.throws(make({ at: [0, 0.5, 0] }), /at must be/);
  assert.throws(make({ value: () => Infinity }), /not a finite float32/);
  assert.throws(() => sampleField(value, [4, 4, 0], 1), /cells must be/);
  assert.throws(() => sampleField(value, [1000, 1000, 100], 1), /exceed/);
});
