// Seeded meshes and cameras for the GPU runtime. The ridge, sphere and torus are the fixtures of
// test/cluster-lod/dag.test.ts with the same seeds; that file runs tests on import, so its generators are
// repeated here instead of imported. `field` is the large fixture of decision C6: a one-million-triangle
// bumpy torus with continuous planar UVs, kept in grid order so the indexed baseline draws it cache-friendly.
import { elevation, ridge } from '../../../examples/terrain-check/ridge.ts';
import type { ClusterLodInstance, ClusterLodView } from '../selector.ts';
import type { ClusterLodMesh } from '../types.ts';

/** mulberry32: every run sees the same meshes, cameras and thresholds. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** Random vertex numbering, triangle order and first corner. Winding is kept. UVs are constant, as in the DAG test. */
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
export function sphereMesh(subdivisions: number, seed: number): ClusterLodMesh {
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

/** A closed, bumpy torus grid: 2 · around · across triangles, index-welded. */
export function torusMesh(around: number, across: number, seed: number): ClusterLodMesh {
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

export function ridgeMesh(): ClusterLodMesh {
  const src = ridge(elevation());
  return { positions: src.positions, normals: src.normals, uvs: src.uvs, indices: src.indices, material: src.material };
}

/**
 * The C6 gate fixture: a torus of 2 · around · across triangles (1,000,000 by default) whose tube carries bumps at
 * three scales, so full detail differs visibly from coarse cuts. Normals are analytic from the displaced grid;
 * UVs are the planar projection (x, z), continuous over the closed surface, so there are no attribute seams.
 */
export function fieldMesh(around = 1000, across = 500, seed = 0xf1e1d): ClusterLodMesh {
  const random = seeded(seed);
  const coarse = bumps(random, 8, 4), fine = bumps(random, 12, 18), grain = bumps(random, 16, 60);
  const count = around * across, positions = new Float32Array(count * 3), normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2), indices = new Uint32Array(count * 6);
  const point = (theta: number, phi: number, out: number[]) => {
    const cx = Math.cos(theta), sz = Math.sin(theta), cp = Math.cos(phi), sp = Math.sin(phi);
    const x = cx * cp, y = sp, z = sz * cp;
    const r = 0.4 * (1 + 0.12 * coarse(x, y, z) + 0.035 * fine(x, y, z) + 0.008 * grain(x, y, z));
    out[0] = (1 + r * cp) * cx; out[1] = r * sp; out[2] = (1 + r * cp) * sz;
  };
  const p = [0, 0, 0], a = [0, 0, 0], b = [0, 0, 0], h = 1e-4;
  for (let i = 0; i < around; i++) {
    for (let j = 0; j < across; j++) {
      const theta = 2 * Math.PI * i / around, phi = 2 * Math.PI * j / across, v = i * across + j;
      point(theta, phi, p);
      positions.set(p, 3 * v);
      point(theta + h, phi, a);
      point(theta, phi + h, b);
      // The cross product of the two grid tangents, pointing out of the tube.
      const ux = a[0] - p[0], uy = a[1] - p[1], uz = a[2] - p[2], vx = b[0] - p[0], vy = b[1] - p[1], vz = b[2] - p[2];
      const nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux, l = Math.hypot(nx, ny, nz);
      normals[3 * v] = nx / l; normals[3 * v + 1] = ny / l; normals[3 * v + 2] = nz / l;
      uvs[2 * v] = 0.5 + 0.35 * p[0]; uvs[2 * v + 1] = 0.5 + 0.35 * p[2];
      const n = i * across + (j + 1) % across, e = ((i + 1) % around) * across + j, ne = ((i + 1) % around) * across + (j + 1) % across;
      indices.set([v, n, ne, v, ne, e], 6 * v);
    }
  }
  return { positions, normals, uvs, indices, material: 0 };
}

export const fixtures: Readonly<Record<string, () => ClusterLodMesh>> = {
  ridge: ridgeMesh,
  sphere: () => sphereMesh(5, 0x51ab),
  torus: () => torusMesh(100, 100, 0x7041),
  field: () => fieldMesh(),
};

export interface RandomCase {
  readonly view: ClusterLodView;
  readonly instance?: ClusterLodInstance;
  readonly tau: number;
}

/** Bounds of a mesh as a centre and the half diagonal of its box. */
export function meshExtent(positions: Float32Array): { centre: number[]; size: number } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  positions.forEach((x, i) => { min[i % 3] = Math.min(min[i % 3], x); max[i % 3] = Math.max(max[i % 3], x); });
  return { centre: [0, 1, 2].map(a => (min[a] + max[a]) / 2), size: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 };
}

/**
 * A random camera, instance and τ around a mesh of the given extent, as in the DAG test: 40% get a rotated,
 * nonuniformly scaled and translated instance, 15% are orthographic, distances span 0.2 to 300 radii and τ spans
 * 0.05 to 64 pixels.
 */
export function randomCase(random: () => number, centre: readonly number[], size: number): RandomCase {
  const between = (a: number, b: number) => a + (b - a) * random(), logBetween = (a: number, b: number) => Math.exp(between(Math.log(a), Math.log(b)));
  const unit = () => { const z = between(-1, 1), a = between(0, 2 * Math.PI), r = Math.sqrt(1 - z * z); return [r * Math.cos(a), r * Math.sin(a), z]; };
  let matrix: number[] | undefined, scale = 1;
  if (random() < 0.4) {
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
  const direction = unit(), distance = radius * logBetween(0.2, 300), worldCentre = place([...centre]);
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
