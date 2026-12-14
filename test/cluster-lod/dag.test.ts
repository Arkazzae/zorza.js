import assert from 'node:assert/strict';
import { test } from 'node:test';
import { elevation, ridge } from '../../examples/terrain-check/ridge.ts';
import { clusterScratch, splitClusters } from '../../bench/cluster-lod/dag/clusters.ts';
import { groupClusters } from '../../bench/cluster-lod/dag/groups.ts';
import { sourceProblem, triangleAdjacency, weldPositions } from '../../bench/cluster-lod/dag/mesh.ts';
import type { ClusterLodMesh } from '../../bench/cluster-lod/types.ts';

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

/** A closed, index-welded, bumpy torus grid: 2 · around · across triangles. */
function torusMesh(around: number, across: number, seed: number): ClusterLodMesh {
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
    assert.ok(Math.abs(clusters.length / sizes.length - 16) <= 1, `${name}: ${sizes.length} groups for ${clusters.length} clusters`);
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
