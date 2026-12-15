import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlane, addQuadric, addReduced, ATTR, bestLanes, evaluate, evaluateAttributes, faceAttributes, GEO, LANES, minimise } from '../../bench/cluster-lod/dag/quadric.ts';
import { simplifyMesh, type Guard, type SimplifiedMesh } from '../../bench/cluster-lod/dag/simplify.ts';
import { inspectMesh } from '../../bench/cluster-lod/geometry.ts';
import { simplify } from '../../bench/cluster-lod/simplify.ts';
import { ridgeMesh, seeded, sphereMesh, torusMesh, tubeMesh, type TestMesh } from './meshes.ts';
import { surfaceGap, type SurfaceGap } from './surface.ts';

// ---------------------------------------------------------------------------------------------------------
// Meshes and what to look for in a result

const made = new Map<string, TestMesh>();
function mesh(name: 'ridge' | 'sphere' | 'torus' | 'tube'): TestMesh {
  let m = made.get(name);
  if (!m) {
    m = name === 'ridge' ? ridgeMesh() : name === 'sphere' ? sphereMesh(5, 0x51ab) : name === 'torus' ? torusMesh(100, 100, 0x7041) : tubeMesh(96, 48, 0x7b0e);
    made.set(name, m);
  }
  return m;
}

/** Every `every`-th vertex. */
function everyNth(m: TestMesh, every: number): Set<number> {
  const locked = new Set<number>();
  for (let v = 0; v < m.positions.length / 3; v += every) locked.add(v);
  return locked;
}

function run(m: TestMesh, ratio: number, locked: ReadonlySet<number> = new Set(), skipGuards: readonly Guard[] = [], measure = false): SimplifiedMesh {
  return simplifyMesh(m.positions, m.normals, m.uvs, m.indices, locked, Math.round(ratio * m.indices.length / 3), { skipGuards, measure });
}

/** Vertex ids with equal positions made equal. */
function weld(positions: Float32Array): Int32Array {
  const ids = new Map<string, number>(), out = new Int32Array(positions.length / 3);
  for (let v = 0; v < out.length; v++) {
    const key = `${positions[3 * v]},${positions[3 * v + 1]},${positions[3 * v + 2]}`;
    let id = ids.get(key);
    if (id === undefined) ids.set(key, id = ids.size);
    out[v] = id;
  }
  return out;
}

interface Topology { euler: number; loops: number; repeated: number; degenerate: number }

/** Euler characteristic, open border loops, directed edges used twice and collapsed triangles, on welded positions. */
function topology(positions: Float32Array, indices: Uint32Array): Topology {
  const id = weld(positions), directed = new Map<string, number>(), used = new Set<number>();
  let degenerate = 0, repeated = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const c = [id[indices[t]], id[indices[t + 1]], id[indices[t + 2]]];
    if (c[0] === c[1] || c[1] === c[2] || c[2] === c[0]) degenerate++;
    for (let k = 0; k < 3; k++) {
      used.add(c[k]);
      const key = `${c[k]},${c[(k + 1) % 3]}`;
      directed.set(key, (directed.get(key) ?? 0) + 1);
    }
  }
  const undirected = new Set<string>(), parent = new Map<number, number>();
  const find = (v: number): number => { let r = v; while (parent.get(r) !== r) r = parent.get(r)!; return r; };
  for (const [key, count] of directed) {
    if (count > 1) repeated++;
    const [a, b] = key.split(',').map(Number);
    undirected.add(a < b ? `${a},${b}` : `${b},${a}`);
    if (directed.has(`${b},${a}`)) continue;
    for (const v of [a, b]) if (!parent.has(v)) parent.set(v, v);
    parent.set(find(a), find(b));
  }
  const loops = new Set([...parent.keys()].map(find)).size;
  return { euler: used.size - undirected.size + indices.length / 3, loops, repeated, degenerate };
}

/** Output edges between two locked positions that are not edges of the source. */
function chords(m: TestMesh, out: SimplifiedMesh, locked: ReadonlySet<number>): number {
  const all = new Float32Array(out.positions.length);
  all.set(out.positions);
  const id = weld(all), sourceEdges = new Set<string>(), lockedIds = new Set([...locked].map(v => id[v]));
  const key = (a: number, b: number) => a < b ? `${a},${b}` : `${b},${a}`;
  for (let t = 0; t < m.indices.length; t += 3) for (let k = 0; k < 3; k++) sourceEdges.add(key(id[m.indices[t + k]], id[m.indices[t + (k + 1) % 3]]));
  let count = 0;
  for (let t = 0; t < out.indices.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = id[out.indices[t + k]], b = id[out.indices[t + (k + 1) % 3]];
      if (lockedIds.has(a) && lockedIds.has(b) && !sourceEdges.has(key(a, b))) count++;
    }
  }
  return count;
}

function faceNormal(P: Float32Array, I: Uint32Array, t: number): [number, number, number] {
  const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
  const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

/**
 * Output triangles turned a right angle or more away from the input triangle they come from. Each collapse turns a
 * triangle less than that, but turns add up over many collapses.
 */
function turned(m: TestMesh, out: SimplifiedMesh): number {
  let count = 0;
  for (let t = 0; t < out.faces.length; t++) {
    const n = faceNormal(out.positions, out.indices, t), s = faceNormal(m.positions, m.indices, out.faces[t]);
    if (!(n[0] * s[0] + n[1] * s[1] + n[2] * s[2] > 0)) count++;
  }
  return count;
}

/** Triangles whose face normal points away from the sum of their corner normals. */
function againstNormals(out: SimplifiedMesh): number {
  const P = out.positions, N = out.normals, I = out.indices;
  let count = 0;
  for (let t = 0; t < I.length; t += 3) {
    const a = 3 * I[t], b = 3 * I[t + 1], c = 3 * I[t + 2];
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const dot = (uy * vz - uz * vy) * (N[a] + N[b] + N[c]) + (uz * vx - ux * vz) * (N[a + 1] + N[b + 1] + N[c + 1]) + (ux * vy - uy * vx) * (N[a + 2] + N[b + 2] + N[c + 2]);
    if (!(dot > 0)) count++;
  }
  return count;
}

function uvArea(uv: Float32Array, a: number, b: number, c: number): number {
  return (uv[2 * b] - uv[2 * a]) * (uv[2 * c + 1] - uv[2 * a + 1]) - (uv[2 * b + 1] - uv[2 * a + 1]) * (uv[2 * c] - uv[2 * a]);
}

/** Output triangles whose UV area lacks the sign that every source triangle's UV area has. */
function uvFolds(m: TestMesh, out: SimplifiedMesh): number {
  const signs = new Set<number>();
  for (let t = 0; t < m.indices.length; t += 3) signs.add(Math.sign(uvArea(m.uvs, m.indices[t], m.indices[t + 1], m.indices[t + 2])));
  assert.equal(signs.size, 1, `${m.name}: one UV orientation in the source`);
  const [sign] = signs;
  let count = 0;
  for (let t = 0; t < out.indices.length; t += 3) if (!(sign * uvArea(out.uvs, out.indices[t], out.indices[t + 1], out.indices[t + 2]) > 0)) count++;
  return count;
}

function meanEdge(m: TestMesh): number {
  const P = m.positions, I = m.indices;
  let sum = 0;
  for (let t = 0; t < I.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = 3 * I[t + k], b = 3 * I[t + (k + 1) % 3];
      sum += Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]);
    }
  }
  return sum / I.length;
}

function gapOf(m: TestMesh, out: { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array }): SurfaceGap {
  return surfaceGap(m, out, meanEdge(m) / 2);
}

// ---------------------------------------------------------------------------------------------------------
// Quadrics

test('Quadrics: zero on the triangle with its own attributes, area times the squared offset elsewhere', () => {
  const random = seeded(0x9e37);
  const p = [0.3, -0.2, 0.5, 2.1, 0.4, 0.1, -0.4, 1.9, 1.2];
  const e1 = [p[3] - p[0], p[4] - p[1], p[5] - p[2]], e2 = [p[6] - p[0], p[7] - p[1], p[8] - p[2]];
  const cross = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const length = Math.hypot(cross[0], cross[1], cross[2]), area = length / 2, n = cross.map(c => c / length);
  const d = -(n[0] * p[0] + n[1] * p[1] + n[2] * p[2]);
  const lanes = Array.from({ length: 3 * LANES }, () => random() * 2 - 1);
  const at = (alpha: number, beta: number) => {
    const point = [0, 1, 2].map(k => p[k] + alpha * e1[k] + beta * e2[k]);
    const values = Array.from({ length: LANES }, (_, j) => lanes[j] + alpha * (lanes[LANES + j] - lanes[j]) + beta * (lanes[2 * LANES + j] - lanes[j]));
    return { point, values };
  };

  const plane = new Float64Array(GEO);
  addPlane(plane, 0, n[0], n[1], n[2], d, area);
  const face = new Float64Array(ATTR);
  assert.ok(faceAttributes(p, lanes, area, face, 0));
  const best = new Float64Array(LANES);
  for (let i = 0; i < 20; i++) {
    const { point, values } = at(random() * 1.5 - 0.25, random() * 1.5 - 0.25), offset = random() - 0.5;
    const [x, y, z] = point.map((v, k) => v + offset * n[k]);
    assert.ok(Math.abs(evaluate(plane, 0, point[0], point[1], point[2])) < 1e-12, 'on the plane');
    assert.ok(Math.abs(evaluate(plane, 0, x, y, z) - area * offset * offset) < 1e-12, 'off the plane');
    // Attributes are constant along the normal, so the offset costs nothing here, and a lane off by δ costs area · δ².
    assert.ok(Math.abs(evaluateAttributes(face, 0, x, y, z, values, 0)) < 1e-12, 'interpolated attributes');
    const shifted = values.slice(), j = i % LANES, delta = random() - 0.5;
    shifted[j] += delta;
    assert.ok(Math.abs(evaluateAttributes(face, 0, x, y, z, shifted, 0) - area * delta * delta) < 1e-12, 'one lane off');
    bestLanes(face, 0, x, y, z, best, 0);
    values.forEach((v, k) => assert.ok(Math.abs(best[k] - v) < 1e-12, 'best lanes interpolate'));
  }

  // Two triangles that disagree on their attributes: the reduced quadric is the attribute error at the best lanes.
  const other = new Float64Array(ATTR), both = new Float64Array(ATTR), reduced = new Float64Array(GEO);
  assert.ok(faceAttributes([p[0], p[1], p[2], p[6], p[7], p[8], -1.1, 0.7, 2.2], Array.from({ length: 3 * LANES }, () => random()), 1.3, other, 0));
  addQuadric(both, 0, face, 0, ATTR);
  addQuadric(both, 0, other, 0, ATTR);
  addReduced(reduced, 0, both, 0);
  for (let i = 0; i < 20; i++) {
    const x = random() * 4 - 2, y = random() * 4 - 2, z = random() * 4 - 2;
    bestLanes(both, 0, x, y, z, best, 0);
    const value = evaluateAttributes(both, 0, x, y, z, best, 0);
    assert.ok(Math.abs(evaluate(reduced, 0, x, y, z) - value) <= 1e-9 * Math.max(1, value), 'reduced quadric');
  }

  // Three planes meet in one point, which the solve finds; one plane alone has no single minimum.
  const corner = new Float64Array(GEO), point = new Float64Array(3);
  addPlane(corner, 0, 1, 0, 0, -1, 1);
  assert.equal(minimise(corner, 0, point), false);
  addPlane(corner, 0, 0, 1, 0, 2, 1);
  addPlane(corner, 0, 0, 0, 1, -3, 2);
  assert.ok(minimise(corner, 0, point));
  assert.deepEqual(Array.from(point, v => Math.round(v * 1e9) / 1e9), [1, -2, 3]);
});

// ---------------------------------------------------------------------------------------------------------
// Results

test('simplifyMesh: inputs unchanged, input vertices first, the target reached without degenerate triangles', () => {
  for (const name of ['ridge', 'tube'] as const) {
    const m = mesh(name), copies = [m.positions.slice(), m.normals.slice(), m.uvs.slice(), m.indices.slice()];
    const target = Math.round(0.1 * m.indices.length / 3);
    const out = run(m, 0.1);
    [m.positions, m.normals, m.uvs, m.indices].forEach((array, i) => assert.deepEqual(array, copies[i], `${name}: input ${i} unchanged`));
    const n = m.positions.length / 3, vertices = out.positions.length / 3;
    assert.deepEqual(out.positions.subarray(0, 3 * n), m.positions, `${name}: positions start with the input`);
    assert.deepEqual(out.normals.subarray(0, 3 * n), m.normals, `${name}: normals start with the input`);
    assert.deepEqual(out.uvs.subarray(0, 2 * n), m.uvs, `${name}: UVs start with the input`);
    assert.equal(out.normals.length / 3, vertices);
    assert.equal(out.uvs.length / 2, vertices);
    assert.ok(vertices > n, `${name}: new vertices placed`);
    assert.ok(out.indices.every(v => v < vertices));
    // Output triangles keep their input order, so each names the input triangle it comes from.
    assert.equal(out.faces.length, out.indices.length / 3);
    assert.ok(out.faces.every((f, t) => f < m.indices.length / 3 && (t === 0 || f > out.faces[t - 1])), `${name}: input triangles in order`);
    const triangles = out.indices.length / 3;
    assert.ok(triangles <= target && triangles >= target - 2, `${name}: ${triangles} triangles for ${target}`);
    assert.equal(topology(out.positions, out.indices).degenerate, 0, `${name}: degenerate triangles`);
    for (let v = n; v < vertices; v++) {
      const length = Math.hypot(out.normals[3 * v], out.normals[3 * v + 1], out.normals[3 * v + 2]);
      assert.ok(Math.abs(length - 1) < 1e-5, `${name}: new normal ${v} has length ${length}`);
    }
  }
});

test('simplifyMesh: locked vertices stay bit for bit, and only an existing edge joins two of them', () => {
  for (const name of ['ridge', 'tube'] as const) {
    const m = mesh(name), locked = everyNth(m, 7), out = run(m, 0.1, locked);
    const all = weld(out.positions), present = new Set<number>();
    for (const v of out.indices) present.add(all[v]);
    const lockedIds = new Set([...locked].map(v => all[v])), n = m.positions.length / 3;
    for (const v of locked) assert.ok(present.has(all[v]), `${name}: locked vertex ${v} kept`);
    // No new vertex lands on a locked position, so every corner there is an input vertex with its input bits.
    for (let v = n; v < out.positions.length / 3; v++) assert.ok(!lockedIds.has(all[v]), `${name}: new vertex ${v} on a locked position`);
    assert.equal(chords(m, out, locked), 0, `${name}: chords between locked vertices`);
    const unguarded = chords(m, run(m, 0.1, locked, ['chord']), locked);
    console.log(`${name}: ${unguarded} chords between locked vertices without the chord guard, 0 with it`);
    assert.ok(unguarded > 0, `${name}: the chord guard prevents something here`);
  }
});

test('simplifyMesh: the link guard keeps a torus reduced to 24 triangles a torus', () => {
  const m = mesh('torus');
  assert.deepEqual(topology(m.positions, m.indices), { euler: 0, loops: 0, repeated: 0, degenerate: 0 });
  const guarded = run(m, 24 / 20000), unguarded = run(m, 24 / 20000, new Set(), ['link']);
  assert.deepEqual(topology(guarded.positions, guarded.indices), { euler: 0, loops: 0, repeated: 0, degenerate: 0 });
  const broken = topology(unguarded.positions, unguarded.indices);
  console.log(`torus at 24 triangles without the link guard: Euler characteristic ${broken.euler}, ${broken.repeated} repeated directed edges`);
  assert.ok(broken.euler !== 0 || broken.repeated > 0, 'the link guard prevents something here');
});

test('simplifyMesh: the flip guard keeps every triangle on the side of its input normal and of its own normals', () => {
  for (const name of ['ridge', 'sphere', 'torus', 'tube'] as const) {
    const m = mesh(name), locked = everyNth(m, 7);
    assert.equal(turned(m, run(m, 0.1, locked)), 0, `${name}: triangles turned past their input normal`);
    const unguarded = turned(m, run(m, 0.1, locked, ['flip']));
    console.log(`${name}: ${unguarded} triangles turn past their input normal without the flip guard, 0 with it`);
    assert.ok(unguarded > 0, `${name}: the flip guard prevents something here`);
  }
  for (const name of ['sphere', 'tube'] as const) {
    const m = mesh(name), locked = everyNth(m, 7);
    assert.equal(againstNormals(run(m, 0.1, locked)), 0, `${name}: triangles facing against their normals`);
    const unguarded = againstNormals(run(m, 0.1, locked, ['flip']));
    console.log(`${name}: ${unguarded} triangles face against their normals without the flip guard, 0 with it`);
    assert.ok(unguarded > 0, `${name}: the flip guard prevents something here`);
  }
});

test('simplifyMesh: the UV guard keeps every UV triangle the right way round', () => {
  for (const name of ['torus', 'tube'] as const) {
    const m = mesh(name), locked = everyNth(m, 7);
    assert.equal(uvFolds(m, run(m, 0.1, locked)), 0, `${name}: folded UV triangles`);
    const unguarded = uvFolds(m, run(m, 0.1, locked, ['uv']));
    console.log(`${name}: ${unguarded} UV triangles fold without the UV guard, 0 with it`);
    assert.ok(unguarded > 0, `${name}: the UV guard prevents something here`);
  }
});

test('simplifyMesh: seams and open borders move as one surface', () => {
  for (const name of ['ridge', 'torus', 'tube'] as const) {
    const m = mesh(name), before = topology(m.positions, m.indices);
    for (const ratio of [0.1, 0.02]) {
      const out = run(m, ratio), after = topology(out.positions, out.indices);
      // A crack along a seam would add a border loop; a pinched border would change the Euler characteristic.
      assert.deepEqual(after, before, `${name} at ${ratio}: topology`);
      // Each triangle stays inside one side of its UV seam: its corners' U values all come from one chart.
      const U = out.uvs;
      for (let t = 0; t < out.indices.length; t += 3) {
        const u = [U[2 * out.indices[t]], U[2 * out.indices[t + 1]], U[2 * out.indices[t + 2]]];
        assert.ok(Math.max(...u) - Math.min(...u) < 0.5, `${name} at ${ratio}: triangle ${t / 3} crosses its seam`);
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------------------
// Error and quality, measured independently

test('simplifyMesh: the reported error bounds the measured distance, and stays within 1.5 times it', () => {
  for (const name of ['ridge', 'sphere', 'torus', 'tube'] as const) {
    const m = mesh(name);
    for (const ratio of [0.25, 0.05]) {
      const out = run(m, ratio, new Set(), [], true);
      const gap = gapOf(m, { positions: out.positions, normals: out.normals, uvs: out.uvs, indices: out.indices });
      console.log(`${name} at ${ratio}: reported ${out.error!.toPrecision(4)}, measured ${gap.max.toPrecision(4)}, ratio ${(out.error! / gap.max).toFixed(3)}`);
      assert.ok(out.lowerError! <= out.error!, `${name} at ${ratio}: lower error`);
      assert.ok(gap.max <= out.error!, `${name} at ${ratio}: measured ${gap.max} above reported ${out.error}`);
      assert.ok(out.error! <= 1.5 * gap.max, `${name} at ${ratio}: reported ${out.error} against measured ${gap.max}`);
    }
  }
});

test('simplifyMesh: closer to the source than the old simplifier at the same triangle count', () => {
  for (const name of ['ridge', 'sphere', 'torus', 'tube'] as const) {
    const m = mesh(name), source = { ...m, material: 0 }, { triangles, seams } = inspectMesh(source);
    const old = simplify(source, triangles, seams, Math.round(0.1 * m.indices.length / 3), Infinity);
    const reached = old.indices.length / 3;
    const out = simplifyMesh(m.positions, m.normals, m.uvs, m.indices, new Set(), reached);
    assert.ok(out.indices.length / 3 <= reached, `${name}: ${out.indices.length / 3} triangles for ${reached}`);
    const before = gapOf(m, { ...m, indices: old.indices });
    const after = gapOf(m, { positions: out.positions, normals: out.normals, uvs: out.uvs, indices: out.indices });
    const row = (g: SurfaceGap) => `max ${g.max.toPrecision(3)}, RMS ${g.rms.toPrecision(3)}, normal ${g.normalMean.toPrecision(3)}° (${g.normalMax.toPrecision(3)}° at most), UV ${g.uvMean.toPrecision(3)} (${g.uvMax.toPrecision(3)})`;
    console.log(`${name} at ${reached} triangles: old ${row(before)}`);
    console.log(`${name} at ${out.indices.length / 3} triangles: new ${row(after)}`);
    assert.ok(after.max < before.max, `${name}: max distance`);
    assert.ok(after.rms < before.rms, `${name}: RMS distance`);
    assert.ok(after.normalMean <= before.normalMean, `${name}: normal drift`);
    assert.ok(after.uvMean <= before.uvMean, `${name}: UV drift`);
  }
});
