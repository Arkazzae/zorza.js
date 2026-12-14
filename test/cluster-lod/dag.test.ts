import assert from 'node:assert/strict';
import { test } from 'node:test';
import { elevation, ridge } from '../../examples/terrain-check/ridge.ts';
import { buildClusterLodDag, MAX_GROUP_CLUSTERS, MIN_GROUP_CLUSTERS } from '../../bench/cluster-lod/dag/build.ts';
import { clusterScratch, splitClusters } from '../../bench/cluster-lod/dag/clusters.ts';
import { groupClusters } from '../../bench/cluster-lod/dag/groups.ts';
import { createClusterLodDagSelector } from '../../bench/cluster-lod/dag/select.ts';
import { sourceProblem, triangleAdjacency, weldPositions } from '../../bench/cluster-lod/dag/mesh.ts';
import type { ClusterLodDag, ClusterLodDagTiming } from '../../bench/cluster-lod/dag/types.ts';
import type { ClusterLodInstance, ClusterLodView } from '../../bench/cluster-lod/selector.ts';
import type { ClusterLodMesh } from '../../bench/cluster-lod/types.ts';
import { surfaceGap } from './surface.ts';

// ---------------------------------------------------------------------------------------------------------
// Seeded inputs

/** mulberry32: a small seeded generator, so every run sees the same meshes, cameras and thresholds. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** Random vertex numbering, triangle order and first corner. Winding is kept. */
function shuffledMesh(positions: number[], triangles: number[], random: () => number): ClusterLodMesh {
  const vertices = positions.length / 3, count = triangles.length / 3;
  const rename = Array.from({ length: vertices }, (_, i) => i);
  const order = Array.from({ length: count }, (_, i) => i);
  for (const list of [rename, order]) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  }
  const p = new Float32Array(vertices * 3), n = new Float32Array(vertices * 3);
  for (let v = 0; v < vertices; v++) {
    const to = rename[v], x = positions[3 * v], y = positions[3 * v + 1], z = positions[3 * v + 2];
    p.set([x, y, z], 3 * to);
    const l = Math.hypot(x, y, z) || 1;
    n.set([x / l, y / l, z / l], 3 * to);
  }
  const indices = new Uint32Array(count * 3);
  order.forEach((t, at) => {
    const turn = Math.floor(random() * 3);
    for (let k = 0; k < 3; k++) indices[3 * at + k] = rename[triangles[3 * t + (k + turn) % 3]];
  });
  // Constant UVs keep the simplifier's UV-sign guard inert here; the ridge carries real UV charts and seams.
  return { positions: p, normals: n, uvs: new Float32Array(vertices * 2), indices, material: 0 };
}

/** Smooth seeded bumps: a sum of random plane waves. */
function bumps(random: () => number, waves: number, frequency: number): (x: number, y: number, z: number) => number {
  const terms = Array.from({ length: waves }, () => {
    const f = frequency * (0.5 + random()), a = 2 * Math.PI * random(), b = Math.acos(2 * random() - 1);
    return [f * Math.sin(b) * Math.cos(a), f * Math.sin(b) * Math.sin(a), f * Math.cos(b), 2 * Math.PI * random(), 0.5 + random()];
  });
  return (x, y, z) => terms.reduce((sum, [fx, fy, fz, phase, weight]) => sum + weight * Math.sin(fx * x + fy * y + fz * z + phase), 0) / waves;
}

/** A closed, index-welded, bumpy icosphere: 20 · 4^subdivisions triangles. */
function sphereMesh(subdivisions: number, seed: number): ClusterLodMesh {
  const random = seeded(seed), g = (1 + Math.sqrt(5)) / 2;
  const positions = [-1, g, 0, 1, g, 0, -1, -g, 0, 1, -g, 0, 0, -1, g, 0, 1, g, 0, -1, -g, 0, 1, -g, g, 0, -1, g, 0, 1, -g, 0, -1, -g, 0, 1];
  let triangles = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  for (let level = 0; level < subdivisions; level++) {
    const middle = new Map<number, number>(), next: number[] = [];
    const mid = (a: number, b: number) => {
      const key = Math.min(a, b) * 1e7 + Math.max(a, b);
      let m = middle.get(key);
      if (m === undefined) {
        m = positions.length / 3;
        for (let k = 0; k < 3; k++) positions.push((positions[3 * a + k] + positions[3 * b + k]) / 2);
        middle.set(key, m);
      }
      return m;
    };
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = triangles.slice(t, t + 3), ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    triangles = next;
  }
  const height = bumps(random, 8, 6);
  for (let v = 0; v < positions.length; v += 3) {
    const l = Math.hypot(positions[v], positions[v + 1], positions[v + 2]);
    const x = positions[v] / l, y = positions[v + 1] / l, z = positions[v + 2] / l, r = 1 + 0.08 * height(x, y, z);
    positions[v] = x * r; positions[v + 1] = y * r; positions[v + 2] = z * r;
  }
  return shuffledMesh(positions, triangles, random);
}

/**
 * A closed, bumpy torus grid: 2 · around · across triangles, index-welded except that the triangles of the first
 * `band` rings get private vertices. Every edge inside the band is then a seam whose triangles disagree on both
 * wedges, so every band vertex is a point where seams meet, which the simplifier never moves; groups inside the band
 * stop while their neighbours keep reducing.
 */
function torusMesh(around: number, across: number, seed: number, band = 0): ClusterLodMesh {
  const random = seeded(seed), height = bumps(random, 8, 5), positions: number[] = [], triangles: number[] = [];
  for (let i = 0; i < around; i++) {
    for (let j = 0; j < across; j++) {
      const theta = 2 * Math.PI * i / around, phi = 2 * Math.PI * j / across;
      const cx = Math.cos(theta), sz = Math.sin(theta), cp = Math.cos(phi), sp = Math.sin(phi);
      const r = 0.35 * (1 + 0.15 * height(cx * cp, sp, sz * cp));
      positions.push((1 + r * cp) * cx, r * sp, (1 + r * cp) * sz);
      const a = i * across + j, b = ((i + 1) % around) * across + j;
      const c = ((i + 1) % around) * across + (j + 1) % across, d = i * across + (j + 1) % across;
      triangles.push(a, d, c, a, c, b);
    }
  }
  for (let t = 0; t < band * across * 6; t++) {
    const v = triangles[t];
    triangles[t] = positions.length / 3;
    positions.push(positions[3 * v], positions[3 * v + 1], positions[3 * v + 2]);
  }
  return shuffledMesh(positions, triangles, random);
}

function ridgeMesh(): ClusterLodMesh {
  const src = ridge(elevation());
  return { positions: src.positions, normals: src.normals, uvs: src.uvs, indices: src.indices, material: src.material };
}

/** Isolated quads at random places: every cluster has to be filled through the spatial fallback. */
function scatteredMesh(quads: number, seed: number): ClusterLodMesh {
  const random = seeded(seed), positions: number[] = [], triangles: number[] = [];
  for (let q = 0; q < quads; q++) {
    const x = 20 * random(), y = 20 * random(), z = 20 * random(), v = positions.length / 3;
    positions.push(x, y, z, x + 0.1, y, z, x + 0.1, y + 0.1, z, x, y + 0.1, z);
    triangles.push(v, v + 1, v + 2, v, v + 2, v + 3);
  }
  return shuffledMesh(positions, triangles, random);
}

const fixtures: readonly { readonly name: string; readonly mesh: () => ClusterLodMesh }[] = [
  { name: 'ridge', mesh: ridgeMesh },
  { name: 'sphere', mesh: () => sphereMesh(5, 0x51ab) },
  { name: 'torus', mesh: () => torusMesh(100, 100, 0x7041) },
];

const meshes = new Map<string, ClusterLodMesh>();
function fixture(name: string): ClusterLodMesh {
  let mesh = meshes.get(name);
  if (!mesh) meshes.set(name, mesh = fixtures.find(f => f.name === name)!.mesh());
  return mesh;
}

// ---------------------------------------------------------------------------------------------------------
// Clusters and groups

test('Cluster LOD DAG: generated inputs are closed, welded and consistently wound', () => {
  for (const name of ['sphere', 'torus']) {
    const mesh = fixture(name);
    assert.equal(sourceProblem(mesh), null, name);
    const { across, nonManifold, sameDirection } = triangleAdjacency(mesh.indices, null);
    assert.equal(nonManifold + sameDirection, 0, name);
    assert.ok(across.every(t => t >= 0), `${name} is closed`);
    const weld = weldPositions(mesh.positions, mesh.indices);
    assert.ok(weld.every((w, v) => w === v), `${name} has no split vertex`);
  }
  assert.equal(fixture('sphere').indices.length / 3, 20480);
  assert.equal(fixture('torus').indices.length / 3, 20000);
  assert.equal(sourceProblem(fixture('ridge')), null);
});

test('Cluster LOD DAG: clusters cover every triangle once within 128 triangles and 256 vertices', () => {
  const cases = [...fixtures.map(f => [f.name, fixture(f.name)] as const), ['scattered', scatteredMesh(3000, 0x5ca7)] as const];
  for (const [name, mesh] of cases) {
    const count = mesh.indices.length / 3;
    const weld = weldPositions(mesh.positions, mesh.indices);
    const split = splitClusters(mesh.indices, mesh.positions, weld, 128, 256, clusterScratch(mesh.positions.length / 3));
    const seen = new Uint8Array(count);
    for (const t of split.items) seen[t]++;
    assert.ok(seen.every(n => n === 1), `${name}: every triangle in exactly one cluster`);
    const clusters = split.offsets.length - 1;
    for (let c = 0; c < clusters; c++) {
      const size = split.offsets[c + 1] - split.offsets[c];
      assert.ok(size >= 1 && size <= 128, `${name}: cluster ${c} has ${size} triangles`);
      const vertices = new Set<number>();
      for (const t of split.items.subarray(split.offsets[c], split.offsets[c + 1])) {
        for (let k = 0; k < 3; k++) vertices.add(mesh.indices[3 * t + k]);
      }
      assert.equal(split.vertexCounts[c], vertices.size, `${name}: cluster ${c} vertex count`);
      assert.ok(vertices.size <= 256, `${name}: cluster ${c} has ${vertices.size} vertices`);
    }
    const fill = count / clusters / 128;
    console.log(`${name}: ${count} triangles in ${clusters} clusters, mean fill ${(100 * fill).toFixed(1)}%`);
    assert.ok(fill >= 0.85, `${name}: mean fill ${fill}`);
  }
  // A tight vertex budget binds before the triangle limit.
  const mesh = fixture('torus'), weld = weldPositions(mesh.positions, mesh.indices);
  const tight = splitClusters(mesh.indices, mesh.positions, weld, 128, 40, clusterScratch(mesh.positions.length / 3));
  assert.ok(Math.max(...tight.vertexCounts) <= 40);
  assert.ok(tight.offsets.length - 1 > mesh.indices.length / 3 / 128);
});

test('Cluster LOD DAG: groups hold 8 to 32 adjacent clusters, 16 by default', () => {
  for (const { name } of fixtures) {
    const mesh = fixture(name), weld = weldPositions(mesh.positions, mesh.indices);
    const split = splitClusters(mesh.indices, mesh.positions, weld, 128, 256, clusterScratch(mesh.positions.length / 3));
    const clusters: Uint32Array[] = [], centroids: number[] = [];
    for (let c = 0; c + 1 < split.offsets.length; c++) {
      const own = new Uint32Array((split.offsets[c + 1] - split.offsets[c]) * 3);
      split.items.subarray(split.offsets[c], split.offsets[c + 1]).forEach((t, i) => own.set(mesh.indices.subarray(3 * t, 3 * t + 3), 3 * i));
      const centre = [0, 0, 0];
      for (const v of own) for (let a = 0; a < 3; a++) centre[a] += mesh.positions[3 * v + a] / own.length;
      clusters.push(own);
      centroids.push(...centre);
    }
    const groups = groupClusters(clusters, Float64Array.from(centroids), weld, 16, 8, 32);
    const seen = new Uint8Array(clusters.length);
    for (const c of groups.items) seen[c]++;
    assert.ok(seen.every(n => n === 1), `${name}: every cluster in exactly one group`);
    const sizes = Array.from({ length: groups.offsets.length - 1 }, (_, g) => groups.offsets[g + 1] - groups.offsets[g]);
    assert.ok(sizes.every(n => n >= 8 && n <= 32), `${name}: group sizes ${sizes}`);
    assert.ok(Math.abs(clusters.length / sizes.length - 16) <= 2, `${name}: ${sizes.length} groups for ${clusters.length} clusters`);
    // Growth follows shared edges; the spatial fallback only joins a piece when a group's neighbours run out.
    const flat = new Uint32Array(clusters.reduce((n, c) => n + c.length, 0)), owner = new Uint32Array(flat.length / 3);
    let at = 0;
    clusters.forEach((c, id) => { flat.set(c, at); owner.fill(id, at / 3, (at + c.length) / 3); at += c.length; });
    const { across } = triangleAdjacency(flat, weld);
    const neighbours = clusters.map(() => new Set<number>());
    across.forEach((t, h) => { if (t >= 0) neighbours[owner[(h - h % 3) / 3]].add(owner[t]); });
    let disconnected = 0;
    for (let g = 0; g < sizes.length; g++) {
      const members = new Set(groups.items.subarray(groups.offsets[g], groups.offsets[g + 1]));
      const first = members.values().next().value!, reached = new Set([first]), queue = [first];
      for (let q = 0; q < queue.length; q++) {
        for (const d of neighbours[queue[q]]) if (members.has(d) && !reached.has(d)) { reached.add(d); queue.push(d); }
      }
      if (reached.size !== members.size) disconnected++;
    }
    console.log(`${name}: ${sizes.length} groups of ${Math.min(...sizes)} to ${Math.max(...sizes)} clusters, ${disconnected} joined through the spatial fallback`);
    assert.ok(disconnected <= Math.ceil(sizes.length / 8), `${name}: ${disconnected} groups are not connected`);
  }
});

// ---------------------------------------------------------------------------------------------------------
// The build loop

const dags = new Map<string, ClusterLodDag>();
const timings = new Map<string, ClusterLodDagTiming>();
function dagOf(name: string): ClusterLodDag {
  let dag = dags.get(name);
  if (!dag) {
    const timing: ClusterLodDagTiming = { simplifyMilliseconds: 0, totalMilliseconds: 0 };
    dags.set(name, dag = buildClusterLodDag(fixture(name), { timing }));
    timings.set(name, timing);
    console.log(`${name}: built in ${timing.totalMilliseconds.toFixed(0)} ms, ${timing.simplifyMilliseconds.toFixed(0)} ms in ${timing.simplifyCalls} calls to simplify() for ${dag.groups.length} groups, ${timing.measureMilliseconds?.toFixed(0)} ms of it bounding the error`);
  }
  return dag;
}

/** Oriented triangle with its smallest vertex first. */
function orientedKey(a: number, b: number, c: number): string {
  return a < b && a < c ? `${a},${b},${c}` : b < c ? `${b},${c},${a}` : `${c},${a},${b}`;
}

/** Whether two float arrays hold the same bits. */
function sameBits(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  const x = new Uint32Array(a.buffer, a.byteOffset, a.length), y = new Uint32Array(b.buffer, b.byteOffset, b.length);
  return x.every((v, i) => v === y[i]);
}

function checkStructure(name: string, mesh: ClusterLodMesh, dag: ClusterLodDag): void {
  assert.equal(dag.fallbackReason, null, name);
  const { clusters, groups, indices, levels, positions } = dag, vertices = positions.length / 3, sourceVertices = mesh.positions.length / 3;
  // The source vertices lead the vertex arrays unchanged; each reducing group appends its new vertices after them.
  assert.equal(dag.sourceVertices, sourceVertices, `${name}: source vertex count`);
  assert.equal(dag.normals.length / 3, vertices, name);
  assert.equal(dag.uvs.length / 2, vertices, name);
  assert.ok(sameBits(positions.subarray(0, 3 * sourceVertices), mesh.positions), `${name}: source positions unchanged`);
  assert.ok(sameBits(dag.normals.subarray(0, 3 * sourceVertices), mesh.normals), `${name}: source normals unchanged`);
  assert.ok(sameBits(dag.uvs.subarray(0, 2 * sourceVertices), mesh.uvs), `${name}: source UVs unchanged`);
  const ranges = groups.map(g => [g.firstVertex, g.addedVertices]).sort((a, b) => a[0] - b[0]);
  let end = sourceVertices;
  for (const [first, added] of ranges) {
    assert.equal(first, end, `${name}: group vertex ranges follow each other`);
    end += added;
  }
  assert.equal(end, vertices, `${name}: group vertex ranges cover the added vertices`);
  levels.forEach((l, i) => {
    const made = i === 0 ? 0 : groups.filter(g => g.level === i - 1).reduce((n, g) => n + g.addedVertices, 0);
    assert.equal(l.addedVertices, made, `${name}: level ${i} added vertices`);
  });
  // Every source triangle is in exactly one leaf cluster.
  const source = new Map<string, number>();
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const key = orientedKey(mesh.indices[t], mesh.indices[t + 1], mesh.indices[t + 2]);
    source.set(key, (source.get(key) ?? 0) + 1);
  }
  for (const c of clusters) {
    assert.equal(c.level === 0, c.producedBy < 0, `${name}: leaves are exactly the level 0 clusters`);
    const own = indices.subarray(c.indexOffset, c.indexOffset + c.indexCount);
    assert.ok(own.length >= 3 && own.length <= 3 * 128, `${name}: ${own.length / 3} triangles in a cluster`);
    assert.ok(own.every(v => v < vertices), `${name}: indices refer to existing vertices`);
    assert.equal(c.vertexCount, new Set(own).size, `${name}: cluster vertex count`);
    assert.ok(c.vertexCount <= 256, `${name}: ${c.vertexCount} vertices in a cluster`);
    for (const v of own) {
      const p = positions.subarray(3 * v, 3 * v + 3);
      assert.ok(Math.hypot(p[0] - c.bounds.center[0], p[1] - c.bounds.center[1], p[2] - c.bounds.center[2]) <= c.bounds.radius);
    }
    if (c.level !== 0) continue;
    for (let t = 0; t < own.length; t += 3) {
      const key = orientedKey(own[t], own[t + 1], own[t + 2]), left = source.get(key);
      assert.ok(left, `${name}: leaf triangle ${key} is a source triangle not seen before`);
      source.set(key, left - 1);
    }
  }
  assert.ok([...source.values()].every(n => n === 0), `${name}: every source triangle is in a leaf`);

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g], inputs = Array.from(group.clusters, c => clusters[c]);
    assert.ok(inputs.every(c => c.belongsTo === g && c.level === group.level), `${name}: group ${g} inputs`);
    assert.ok(Array.from(group.outputs).every(c => clusters[c].producedBy === g && clusters[c].level === group.level + 1), `${name}: group ${g} outputs`);
    const size = group.clusters.length;
    assert.ok(size <= MAX_GROUP_CLUSTERS, `${name}: group ${g} has ${size} clusters`);
    if (levels[group.level].clusters >= MIN_GROUP_CLUSTERS) assert.ok(size >= MIN_GROUP_CLUSTERS, `${name}: group ${g} has ${size} clusters`);
    const before = inputs.reduce((n, c) => n + c.indexCount, 0), after = Array.from(group.outputs).reduce((n, c) => n + clusters[c].indexCount, 0);
    assert.ok(after <= 0.85 * before, `${name}: group ${g} kept ${after / before} of its triangles`);
    // Outputs use the group's input vertices and the vertices it created, nothing else.
    const usable = new Set<number>();
    for (const c of inputs) for (const v of indices.subarray(c.indexOffset, c.indexOffset + c.indexCount)) usable.add(v);
    for (const c of group.outputs) {
      for (const v of indices.subarray(clusters[c].indexOffset, clusters[c].indexOffset + clusters[c].indexCount)) {
        assert.ok(usable.has(v) || (v >= group.firstVertex && v < group.firstVertex + group.addedVertices), `${name}: group ${g} output vertex ${v}`);
      }
    }
    assert.ok(group.simplifyError >= group.simplifyLowerError, `${name}: group ${g} error below a distance it reaches`);
    // A group's error adds its own bound to the largest error below, so it grows from a group to the groups built
    // from it; spheres enclose the spheres below.
    const children = new Set(inputs.filter(c => c.producedBy >= 0).map(c => c.producedBy));
    assert.deepEqual([...group.children].sort((a, b) => a - b), [...children].sort((a, b) => a - b), `${name}: group ${g} children`);
    const largest = Math.max(0, ...[...children].map(child => groups[child].error));
    assert.ok(group.simplifyError > 0, `${name}: group ${g} own error`);
    assert.equal(group.error, group.simplifyError + largest, `${name}: group ${g} error`);
    const below = [...[...children].map(child => groups[child].bounds), ...inputs.filter(c => c.producedBy < 0).map(c => c.bounds)];
    for (const child of children) assert.ok(group.error > groups[child].error, `${name}: group ${g} error not above group ${child}`);
    for (const b of below) {
      const gap = Math.hypot(b.center[0] - group.bounds.center[0], b.center[1] - group.bounds.center[1], b.center[2] - group.bounds.center[2]);
      assert.ok(gap + b.radius <= group.bounds.radius, `${name}: group ${g} sphere encloses the spheres below`);
    }
    // The group sphere holds the geometry on both sides of the switch.
    for (const c of [...group.clusters, ...group.outputs]) {
      const { indexOffset, indexCount } = clusters[c], center = group.bounds.center;
      for (const v of indices.subarray(indexOffset, indexOffset + indexCount)) {
        const gap = Math.hypot(positions[3 * v] - center[0], positions[3 * v + 1] - center[1], positions[3 * v + 2] - center[2]);
        assert.ok(gap <= group.bounds.radius, `${name}: group ${g} sphere encloses its triangles`);
      }
    }
  }
}

test('Cluster LOD DAG: structure, limits, monotone errors and enclosing spheres', () => {
  for (const { name } of fixtures) checkStructure(name, fixture(name), dagOf(name));
  const bad = sphereMesh(1, 7);
  const degenerate = Uint32Array.from(bad.indices);
  degenerate[2] = degenerate[1];
  assert.equal(buildClusterLodDag({ ...bad, indices: degenerate }).fallbackReason, 'degenerate source triangle');
  assert.equal(buildClusterLodDag({ ...bad, indices: Uint32Array.from([...bad.indices, ...bad.indices.subarray(0, 3)]) }).fallbackReason,
    'duplicate source triangle');
  const flipped = Uint32Array.from(bad.indices);
  [flipped[0], flipped[1]] = [flipped[1], flipped[0]];
  assert.equal(buildClusterLodDag({ ...bad, indices: flipped }).fallbackReason, 'inconsistent source winding');
  assert.throws(() => buildClusterLodDag({ ...bad, indices: Uint32Array.of(0, 1, 1e6) }), /outside/);
  assert.throws(() => buildClusterLodDag(bad, { groupClusters: 40 }), /groupClusters/);
});

test('Cluster LOD DAG: each level keeps at most 60% of the triangles of the level below', () => {
  for (const { name } of fixtures) {
    const { levels, clusters } = dagOf(name);
    const rows = levels.map((l, i) => {
      const ratio = i ? (l.triangles / levels[i - 1].triangles).toFixed(3) : '-';
      return `  ${i}: ${l.clusters} clusters, ${l.triangles} triangles (${ratio}), ${l.reducedGroups}/${l.groups} groups reduced, ${l.rootTriangles} left without parent`;
    });
    const roots = clusters.filter(c => c.belongsTo < 0).reduce((n, c) => n + c.indexCount / 3, 0);
    const fill = clusters.reduce((n, c) => n + c.indexCount / 3, 0) / clusters.length / 128;
    console.log(`${name}: coarsest cut ${roots} triangles, mean fill ${(100 * fill).toFixed(1)}% over ${clusters.length} clusters\n${rows.join('\n')}`);
    for (let i = 1; i < levels.length; i++) {
      assert.ok(levels[i].triangles <= 0.6 * levels[i - 1].triangles, `${name}: level ${i} has ${levels[i].triangles} of ${levels[i - 1].triangles}`);
    }
    const last = levels[levels.length - 1];
    assert.ok(last.clusters <= 2, `${name}: the loop reduces to two clusters, not ${last.clusters}`);
    assert.ok(fill >= 0.85, `${name}: mean fill ${fill}`);
    // One simplification per group: nothing is retried.
    assert.equal(timings.get(name)!.simplifyCalls, levels.reduce((n, l) => n + l.groups, 0), `${name}: simplify() calls`);
  }
});

test('Cluster LOD DAG: errors bound measured distances, to a group\'s input and to the source, within 4 times', () => {
  for (const { name } of fixtures) {
    const mesh = fixture(name), dag = dagOf(name), { clusters, groups, indices, positions } = dag;
    const trianglesOf = (ids: Iterable<number>) => {
      const out: number[] = [];
      for (const id of ids) for (let i = 0; i < clusters[id].indexCount; i++) out.push(indices[clusters[id].indexOffset + i]);
      return Uint32Array.from(out);
    };
    const spacingOf = (triangles: Uint32Array) => {
      let sum = 0;
      for (let t = 0; t < triangles.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const a = 3 * triangles[t + k], b = 3 * triangles[t + (k + 1) % 3];
          sum += Math.hypot(positions[a] - positions[b], positions[a + 1] - positions[b + 1], positions[a + 2] - positions[b + 2]);
        }
      }
      return sum / triangles.length / 2;
    };
    // Each group alone: its own error against an independent dense measure between its input and output triangles.
    let low = Infinity, high = 0;
    groups.forEach((group, g) => {
      const input = trianglesOf(group.clusters), output = trianglesOf(group.outputs);
      const measured = surfaceGap({ positions, indices: input }, { positions, indices: output }, spacingOf(input)).max;
      assert.ok(measured <= group.simplifyError, `${name}: group ${g} measured ${measured} above its error ${group.simplifyError}`);
      assert.ok(group.simplifyError <= 4 * measured, `${name}: group ${g} error ${group.simplifyError} against measured ${measured}`);
      low = Math.min(low, group.simplifyError / measured);
      high = Math.max(high, group.simplifyError / measured);
    });
    // Whole cuts at one threshold, against the source: the largest error of the drawn clusters bounds the distance.
    const errors = groups.map(g => g.error).sort((a, b) => a - b), rows: string[] = [];
    for (const tau of [errors[Math.floor(errors.length / 2)], errors[errors.length - 1]]) {
      const drawn: number[] = [];
      let bound = 0;
      clusters.forEach((c, id) => {
        const own = c.producedBy < 0 ? 0 : groups[c.producedBy].error, parent = c.belongsTo < 0 ? Infinity : groups[c.belongsTo].error;
        if (own <= tau && tau < parent) { drawn.push(id); bound = Math.max(bound, own); }
      });
      const cut = trianglesOf(drawn), measured = surfaceGap(mesh, { positions, indices: cut }, spacingOf(mesh.indices)).max;
      rows.push(`${cut.length / 3} triangles: error ${bound.toPrecision(4)}, measured ${measured.toPrecision(4)} (${(bound / measured).toFixed(2)})`);
      assert.ok(measured <= bound, `${name}: cut of ${cut.length / 3} triangles measured ${measured} above its error ${bound}`);
      assert.ok(bound <= 4 * measured, `${name}: cut of ${cut.length / 3} triangles error ${bound} against measured ${measured}`);
    }
    console.log(`${name}: group errors ${low.toFixed(2)} to ${high.toFixed(2)} times the measured distance; cuts ${rows.join('; ')}`);
  }
});

test('Cluster LOD DAG: a generated mesh of 100,000 triangles builds with the same structure (timing printed)', () => {
  const mesh = torusMesh(250, 200, 0x100c);
  assert.equal(mesh.indices.length / 3, 100000);
  const timing: ClusterLodDagTiming = { simplifyMilliseconds: 0, totalMilliseconds: 0 };
  const dag = buildClusterLodDag(mesh, { timing });
  console.log(`torus 100k: built in ${timing.totalMilliseconds.toFixed(0)} ms, ${timing.simplifyMilliseconds.toFixed(0)} ms in ${timing.simplifyCalls} calls to simplify() for ${dag.groups.length} groups; levels ${dag.levels.map(l => l.triangles).join(' > ')}`);
  checkStructure('torus 100k', mesh, dag);
});

// ---------------------------------------------------------------------------------------------------------
// The selection rule and its cuts

/**
 * Euler characteristic and number of border loops of a triangle set given by position ids, with each directed edge
 * used once and a single fan at every vertex. Every edge without its reverse is on a border; following them from
 * vertex to vertex walks the loops.
 */
function topology(directed: Set<number>, W: number, faces: number): { euler: number; loops: number } {
  const used = new Set<number>(), after = new Map<number, number>();
  let open = 0;
  for (const key of directed) {
    const a = Math.floor(key / W), b = key % W;
    used.add(a); used.add(b);
    if (!directed.has(b * W + a)) { after.set(a, b); open++; }
  }
  let loops = 0;
  const seen = new Set<number>();
  for (const start of after.keys()) {
    if (seen.has(start)) continue;
    loops++;
    for (let v = start; !seen.has(v); v = after.get(v)!) seen.add(v);
  }
  return { euler: used.size - (directed.size + open) / 2 + faces, loops };
}

/**
 * Checks a drawn set against the source by positions, independently of the builder's own weld. Triangles are
 * compared through vertex positions so UV seams are interior. A valid cut:
 * - has no triangle with two corners at one position;
 * - uses every directed edge at most once, so no edge carries more than two triangles or two same-facing ones;
 * - has a single fan around every vertex, so no area is covered by two sheets that only meet at vertices;
 * - has the source's Euler characteristic and number of border loops. Borders may move where the simplifier slides
 *   them along themselves, but a crack or a T-junction between groups leaves edges without a reverse, which adds a
 *   border loop or changes the characteristic.
 */
function cutChecker(mesh: ClusterLodMesh, dag: ClusterLodDag): (drawn: ArrayLike<number>, count: number) => string | null {
  const ids = new Map<string, number>(), id = new Uint32Array(dag.positions.length / 3);
  for (let v = 0; v < id.length; v++) {
    const key = Array.from(dag.positions.subarray(3 * v, 3 * v + 3), x => x + 0).join();
    let at = ids.get(key);
    if (at === undefined) ids.set(key, at = ids.size);
    id[v] = at;
  }
  const W = ids.size;
  const sourceDirected = new Set<number>();
  for (let t = 0; t < mesh.indices.length; t += 3) for (let k = 0; k < 3; k++) sourceDirected.add(id[mesh.indices[t + k]] * W + id[mesh.indices[t + (k + 1) % 3]]);
  const source = topology(sourceDirected, W, mesh.indices.length / 3);
  const welded = dag.clusters.map(c => Uint32Array.from(dag.indices.subarray(c.indexOffset, c.indexOffset + c.indexCount), v => id[v]));
  const fanCount = new Uint32Array(W + 1), fanA = new Uint32Array(dag.indices.length), fanB = new Uint32Array(dag.indices.length);

  return (drawn, count) => {
    const directed = new Set<number>();
    fanCount.fill(0);
    let corners = 0;
    for (let i = 0; i < count; i++) {
      const tri = welded[drawn[i]];
      for (let t = 0; t < tri.length; t += 3) {
        if (tri[t] === tri[t + 1] || tri[t + 1] === tri[t + 2] || tri[t + 2] === tri[t]) return 'a drawn triangle has coincident corners';
        for (let k = 0; k < 3; k++) {
          const key = tri[t + k] * W + tri[t + (k + 1) % 3];
          if (directed.has(key)) return 'a directed edge is drawn twice';
          directed.add(key);
          fanCount[tri[t + k] + 1]++;
        }
        corners += 3;
      }
    }
    // Link of every vertex: for each corner w of (w, a, b), the edge a to b. It must be one path or one cycle.
    for (let w = 0; w < W; w++) fanCount[w + 1] += fanCount[w];
    const fill = fanCount.slice(0, W);
    for (let i = 0; i < count; i++) {
      const tri = welded[drawn[i]];
      for (let t = 0; t < tri.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const at = fill[tri[t + k]]++;
          fanA[at] = tri[t + (k + 1) % 3];
          fanB[at] = tri[t + (k + 2) % 3];
        }
      }
    }
    for (let w = 0; w < W; w++) {
      const first = fanCount[w], end = fanCount[w + 1], edges = end - first;
      if (!edges) continue;
      const next = (a: number) => { for (let e = first; e < end; e++) if (fanA[e] === a) return fanB[e]; return -1; };
      let start = fanA[first];
      for (let e = first; e < end; e++) {
        let entered = false;
        for (let f = first; f < end; f++) if (fanB[f] === fanA[e]) { entered = true; break; }
        if (!entered) { start = fanA[e]; break; }
      }
      let steps = 0;
      for (let a = next(start); a >= 0 && steps < edges; a = a === start ? -1 : next(a)) steps++;
      if (steps !== edges) return 'a vertex fan has more than one sheet';
    }
    if (!corners) return 'nothing drawn';
    const { euler, loops } = topology(directed, W, corners / 3);
    if (loops !== source.loops) return `${loops} border loops where the source has ${source.loops}`;
    if (euler !== source.euler) return `Euler characteristic ${euler} where the source has ${source.euler}`;
    return null;
  };
}

/** Every upward path from a leaf cluster passes exactly one drawn cluster. */
function pathsHitOnce(dag: ClusterLodDag, drawn: Uint8Array): boolean {
  const low = new Float64Array(dag.groups.length), high = new Float64Array(dag.groups.length);
  for (let g = dag.groups.length - 1; g >= 0; g--) {
    low[g] = Infinity; high[g] = -Infinity;
    for (const o of dag.groups[g].outputs) {
      const up = dag.clusters[o].belongsTo;
      low[g] = Math.min(low[g], drawn[o] + (up < 0 ? 0 : low[up]));
      high[g] = Math.max(high[g], drawn[o] + (up < 0 ? 0 : high[up]));
    }
  }
  return dag.clusters.every((c, i) => c.level > 0 || (c.belongsTo < 0
    ? drawn[i] === 1
    : drawn[i] + low[c.belongsTo] === 1 && drawn[i] + high[c.belongsTo] === 1));
}

function randomCase(random: () => number, mesh: ClusterLodMesh): { view: ClusterLodView; instance?: ClusterLodInstance; tau: number } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  mesh.positions.forEach((x, i) => { min[i % 3] = Math.min(min[i % 3], x); max[i % 3] = Math.max(max[i % 3], x); });
  const centre = [0, 1, 2].map(a => (min[a] + max[a]) / 2), size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2;
  const between = (a: number, b: number) => a + (b - a) * random(), logBetween = (a: number, b: number) => Math.exp(between(Math.log(a), Math.log(b)));
  const unit = () => { const z = between(-1, 1), a = between(0, 2 * Math.PI), r = Math.sqrt(1 - z * z); return [r * Math.cos(a), r * Math.sin(a), z]; };
  let matrix: number[] | undefined, scale = 1;
  if (random() < 0.4) {
    // Rotation about a random axis, a scale per axis and a translation.
    const [x, y, z] = unit(), angle = between(0, 2 * Math.PI), c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
    const rotation = [t * x * x + c, t * x * y + s * z, t * x * z - s * y, t * x * y - s * z, t * y * y + c, t * y * z + s * x,
      t * x * z + s * y, t * y * z - s * x, t * z * z + c];
    const scales = [logBetween(0.3, 3), logBetween(0.3, 3), logBetween(0.3, 3)];
    scale = Math.max(...scales);
    matrix = [...rotation.slice(0, 3).map(v => v * scales[0]), 0, ...rotation.slice(3, 6).map(v => v * scales[1]), 0,
      ...rotation.slice(6, 9).map(v => v * scales[2]), 0, between(-5, 5) * size, between(-5, 5) * size, between(-5, 5) * size, 1];
  }
  const place = (p: number[]) => matrix ? [0, 1, 2].map(a => matrix[a] * p[0] + matrix[4 + a] * p[1] + matrix[8 + a] * p[2] + matrix[12 + a]) : p;
  const radius = size * scale, target = place(centre.map(c => c + between(-0.5, 0.5) * size));
  const direction = unit(), distance = radius * logBetween(0.2, 300), worldCentre = place(centre);
  const position = worldCentre.map((c, a) => c + direction[a] * distance);
  const forward = target.map((c, a) => c - position[a]);
  const perspective = random() < 0.85;
  const view: ClusterLodView = {
    position, forward, outputWidth: Math.round(between(320, 2560)), outputHeight: Math.round(between(240, 1440)),
    near: radius * logBetween(1e-4, 1e-1), projection: perspective ? 'perspective' : 'orthographic',
    ...(perspective ? { fovY: between(0.3, 1.8) } : { orthoHeight: radius * logBetween(0.1, 20) }),
  };
  return { view, instance: matrix ? { matrix } : undefined, tau: logBetween(0.05, 64) };
}

/** Seeded camera and τ pairs; half of them sit close to the switch of a random group. Returns cut statistics. */
function checkCuts(name: string, mesh: ClusterLodMesh, dag: ClusterLodDag, seed: number, cases: number) {
  const check = cutChecker(mesh, dag), selector = createClusterLodDagSelector(dag), random = seeded(seed);
  const drawn = new Uint8Array(dag.clusters.length), rootCount = dag.clusters.filter(c => c.belongsTo < 0).length;
  let mixed = 0, leaves = 0, roots = 0, smallest = Infinity, largest = 0, tested = 0;
  for (let n = 0; n < cases; n++) {
    const { view, instance, tau: free } = randomCase(random, mesh);
    let tau = free;
    if (n % 2) {
      // Bisect τ in log space for the flip of a random group, then perturb it by up to 10%. Groups of one level on an
      // even surface have nearly equal errors, so a wider step often passes every switch of the level at once.
      const g = Math.floor(random() * dag.groups.length);
      let low = Math.log(1e-6), high = Math.log(1e9);
      if (selector.select(view, instance, Math.exp(high)).original || !selector.accepted[g]) continue;
      for (let step = 0; step < 40; step++) {
        const mid = (low + high) / 2;
        selector.select(view, instance, Math.exp(mid));
        if (selector.accepted[g]) high = mid; else low = mid;
      }
      tau = Math.exp(high) * Math.exp((random() - 0.5) * 0.2);
    }
    tested++;
    const cut = selector.select(view, instance, tau);
    assert.equal(cut.original, false, `${name} case ${n}`);
    drawn.fill(0);
    for (let i = 0; i < cut.count; i++) drawn[cut.clusters[i]] = 1;
    // The accepted groups are closed downwards: errors and spheres grow along the DAG.
    dag.groups.forEach((g, id) => {
      if (selector.accepted[id]) for (const child of g.children) assert.equal(selector.accepted[child], 1, `${name} case ${n}: group ${id} over ${child}`);
    });
    assert.ok(pathsHitOnce(dag, drawn), `${name} case ${n}: every leaf-to-root path has one drawn cluster`);
    const problem = check(cut.clusters, cut.count);
    assert.equal(problem, null, `${name} case ${n}: ${problem}`);
    const levels = new Set(Array.from(cut.clusters.subarray(0, cut.count), c => dag.clusters[c].level));
    if (levels.size > 1) mixed++;
    if (cut.triangles === mesh.indices.length / 3) leaves++;
    if (cut.count === rootCount && Array.from(cut.clusters.subarray(0, cut.count)).every(c => dag.clusters[c].belongsTo < 0)) roots++;
    smallest = Math.min(smallest, cut.triangles);
    largest = Math.max(largest, cut.triangles);
  }
  console.log(`${name}: ${tested} cuts, ${mixed} mixing levels, ${leaves} full detail, ${roots} coarsest, ${smallest} to ${largest} triangles`);
  return { tested, mixed, leaves, roots };
}

test('Cluster LOD DAG: random cameras and thresholds draw valid cuts', () => {
  for (const [index, { name }] of fixtures.entries()) {
    const { tested, mixed, leaves, roots } = checkCuts(name, fixture(name), dagOf(name), 0xc07 + index, 300);
    assert.ok(tested >= 200, `${name}: only ${tested} cases`);
    assert.ok(mixed >= tested / 4, `${name}: only ${mixed} cuts mix levels`);
    assert.ok(leaves > 0 && roots > 0, `${name}: the cases reach both ends`);
  }
});

test('Cluster LOD DAG: groups that stop between reducing neighbours stay drawable in every cut', () => {
  const mesh = torusMesh(100, 50, 0xba4d, 30), dag = buildClusterLodDag(mesh);
  const mixedLevels = dag.levels.filter(l => l.reducedGroups > 0 && l.rootTriangles > 0);
  console.log(`banded torus: levels ${dag.levels.map(l => `${l.triangles} (${l.rootTriangles} stopped)`).join(' > ')}`);
  assert.ok(mixedLevels.length > 0, 'some level has both stopped and reducing groups');
  checkStructure('banded torus', mesh, dag);
  const { tested, mixed } = checkCuts('banded torus', mesh, dag, 0xba4e, 300);
  assert.ok(tested >= 200 && mixed >= tested / 4, `banded torus: ${mixed} of ${tested} cuts mix levels`);
});

test('Cluster LOD DAG: rule edges, the near plane and rejected input', () => {
  const dag = dagOf('sphere'), selector = createClusterLodDagSelector(dag);
  const view = (distance: number, near = 0.01): ClusterLodView => ({
    position: [0, 0, distance], forward: [0, 0, -1], outputWidth: 1280, outputHeight: 720, near, projection: 'perspective', fovY: 1,
  });
  const leaves = dag.clusters.filter(c => c.producedBy < 0).length, roots = dag.clusters.filter(c => c.belongsTo < 0).length;
  assert.equal(selector.select(view(3), undefined, 0).count, leaves, 'τ = 0 keeps full detail');
  assert.equal(selector.select(view(1e6), undefined, 1).count, roots, 'far away draws the parentless clusters');
  assert.equal(selector.select(view(1e6, 1e6), undefined, 1).count, leaves, 'groups crossing the near plane never coarsen');
  assert.equal(selector.select(view(3), undefined, NaN).original, true);
  assert.equal(selector.select(view(3), undefined, -1).original, true);
  assert.equal(selector.select({ ...view(3), fovY: 0 }).original, true);
  assert.equal(selector.select(view(3), { matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0] }).original, true, 'projective instance');
  // Doubling the instance scale is the same as halving the distance.
  const scaled = selector.select(view(8), { matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1] }, 1);
  const kept = Array.from(scaled.clusters.subarray(0, scaled.count));
  const near = selector.select(view(4), undefined, 1);
  assert.deepEqual(kept, Array.from(near.clusters.subarray(0, near.count)));
});
