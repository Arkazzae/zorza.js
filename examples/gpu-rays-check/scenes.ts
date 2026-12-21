// The scenes, rays and fixtures of the GPU ray query check, all seeded and built the same way in the page and its
// worker.

import { buildBottomTree, TraceScene } from '../../src/gi/rays.ts';

export interface Mesh {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
}

export interface Instance {
  readonly mesh: number;
  readonly position: readonly number[];
  /** Quaternion [x, y, z, w]. */
  readonly rotation: readonly number[];
  readonly scale: readonly number[];
}

export interface Description {
  readonly name: string;
  readonly meshes: readonly Mesh[];
  readonly instances: readonly Instance[];
  /** Instances that are solid unit-cube or pillar boxes: free-space rays start outside them. */
  readonly solids?: readonly number[];
  /** World box that ray origins are drawn from. */
  readonly min: readonly number[];
  readonly max: readonly number[];
}

export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A grid of n × n cells on corner + s·u + t·v, front normal u × v. */
function quad(p: number[], idx: number[], corner: readonly number[], u: readonly number[], v: readonly number[], n: number): void {
  const first = p.length / 3;
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    for (let k = 0; k < 3; k++) p.push(corner[k] + u[k] * i / n + v[k] * j / n);
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = first + j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
    idx.push(a, b, d, a, d, c);
  }
}

export function boxMesh(lo: readonly number[], hi: readonly number[], n: number, inward = false): Mesh {
  const p: number[] = [], idx: number[] = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [0, 1]) {
    const u = [0, 0, 0], v = [0, 0, 0], corner = [lo[0], lo[1], lo[2]];
    const a = (axis + 1) % 3, b = (axis + 2) % 3;
    u[a] = hi[a] - lo[a]; v[b] = hi[b] - lo[b];
    corner[axis] = side ? hi[axis] : lo[axis];
    if ((side === 1) !== inward) quad(p, idx, corner, u, v, n);
    else quad(p, idx, corner, v, u, n);
  }
  return { positions: Float32Array.from(p), indices: Uint32Array.from(idx) };
}

export function quadMesh(corner: readonly number[], u: readonly number[], v: readonly number[], n: number): Mesh {
  const p: number[] = [], idx: number[] = [];
  quad(p, idx, corner, u, v, n);
  return { positions: Float32Array.from(p), indices: Uint32Array.from(idx) };
}

/** A closed bumpy torus of rings × segments quads. */
export function torusMesh(rings: number, segments: number): Mesh {
  const p: number[] = [], idx: number[] = [];
  for (let j = 0; j < rings; j++) for (let i = 0; i < segments; i++) {
    const a = (i / segments) * 2 * Math.PI, b = (j / rings) * 2 * Math.PI;
    const r = 0.45 + 0.04 * Math.sin(5 * a) * Math.cos(3 * b);
    p.push((1 + r * Math.cos(a)) * Math.cos(b), r * Math.sin(a), (1 + r * Math.cos(a)) * Math.sin(b));
  }
  for (let j = 0; j < rings; j++) for (let i = 0; i < segments; i++) {
    const a = j * segments + i, b = j * segments + (i + 1) % segments;
    const c = ((j + 1) % rings) * segments + i, d = ((j + 1) % rings) * segments + (i + 1) % segments;
    idx.push(a, c, d, a, d, b);
  }
  return { positions: Float32Array.from(p), indices: Uint32Array.from(idx) };
}

export const IDENTITY = [0, 0, 0, 1], ONE = [1, 1, 1];

export function place(mesh: number, position: readonly number[], rotation: readonly number[] = IDENTITY, scale: readonly number[] = ONE): Instance {
  return { mesh, position, rotation, scale };
}

function yaw(angle: number): number[] {
  return [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)];
}

/** A closed room with crates, pillars and tori, some resting on the floor, some intersecting each other. */
export function interior(): Description {
  const meshes = [
    boxMesh([-6, 0, -5], [6, 4, 5], 12, true), boxMesh([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], 4),
    boxMesh([-0.15, 0, -0.15], [0.15, 4, 0.15], 6), torusMesh(48, 24),
  ];
  const next = random(101), instances = [place(0, [0, 0, 0])];
  for (let i = 0; i < 24; i++) {
    const s = 0.3 + 0.9 * next();
    instances.push(place(1, [-5 + 10 * next(), s / 2, -4 + 8 * next()], yaw(6.283 * next()), [s, s, s]));
  }
  for (let i = 0; i < 6; i++) instances.push(place(2, [-4.5 + 1.8 * i, 0, i % 2 ? 3 : -3]));
  for (let i = 0; i < 5; i++) instances.push(place(3, [-4 + 2 * i, 1 + next() * 2, -2 + 4 * next()], yaw(6.283 * next()), [0.5, 0.5, 0.5]));
  // Instances 1 to 30 are the crates and pillars. A crate's bottom lies in the floor's plane, a tie that only a ray
  // starting inside the crate can see.
  const solids = Array.from({ length: 30 }, (_, i) => i + 1);
  return { name: 'interior', meshes, instances, solids, min: [-6, 0, -5], max: [6, 4, 5] };
}

/** Floor plus 160 instances with random rotations and per-axis scale, about half mirrored, many overlapping. */
export function scaled(): Description {
  const meshes = [
    boxMesh([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], 3), torusMesh(32, 16),
    quadMesh([-6, -3, 6], [12, 0, 0], [0, 0, -12], 16),
  ];
  const next = random(202), instances = [place(2, [0, 0, 0])];
  for (let i = 0; i < 160; i++) {
    const q = [next() - 0.5, next() - 0.5, next() - 0.5, next() - 0.5];
    const scale = [0, 1, 2].map(() => (0.15 + next() ** 2 * 2) * (next() < 0.25 ? -1 : 1));
    instances.push(place(i % 3 === 0 ? 1 : 0, [-4 + 8 * next(), -2 + 4 * next(), -4 + 8 * next()], q, scale));
  }
  return { name: 'scaled and mirrored', meshes, instances, min: [-5, -3, -5], max: [5, 3, 5] };
}

export const DESCRIPTIONS: Readonly<Record<string, () => Description>> = { interior, scaled };

export function buildScene(description: Description): TraceScene {
  const scene = new TraceScene(description.meshes.map(m => buildBottomTree(m.positions, m.indices)), description.instances.map(i => i.mesh));
  description.instances.forEach((instance, i) => scene.setTransform(i, instance.position, instance.rotation, instance.scale));
  scene.commit();
  return scene;
}

function direction(next: () => number, out: number[]): number[] {
  const z = next() * 2 - 1, phi = next() * 2 * Math.PI, radial = Math.sqrt(1 - z * z);
  out[0] = radial * Math.cos(phi); out[1] = radial * Math.sin(phi); out[2] = z;
  return out;
}

/** Writes ray i: origin, minimum, direction, maximum (the GPU's layout). */
export function setRay(rays: Float32Array, i: number, o: ArrayLike<number>, minimum: number, d: ArrayLike<number>, maximum: number): void {
  const at = i * 8;
  rays[at] = o[0]; rays[at + 1] = o[1]; rays[at + 2] = o[2]; rays[at + 3] = minimum;
  rays[at + 4] = d[0]; rays[at + 5] = d[1]; rays[at + 6] = d[2]; rays[at + 7] = maximum;
}

export const MAX_FLOAT = (2 - 2 ** -23) * 2 ** 127;

/** Whether a point lies inside one of the description's solids, each the box of its mesh under yaw and scale. */
function inSolid(description: Description, p: readonly number[]): boolean {
  return (description.solids ?? []).some(index => {
    const instance = description.instances[index], positions = description.meshes[instance.mesh].positions;
    const [, y, , w] = normalized(instance.rotation);
    const cos = 1 - 2 * y * y, sin = 2 * y * w;
    const x = p[0] - instance.position[0], z = p[2] - instance.position[2];
    const local = [(cos * x - sin * z) / instance.scale[0], (p[1] - instance.position[1]) / instance.scale[1], (sin * x + cos * z) / instance.scale[2]];
    return local.every((value, k) => {
      let low = Infinity, high = -Infinity;
      for (let i = k; i < positions.length; i += 3) { low = Math.min(low, positions[i]); high = Math.max(high, positions[i]); }
      return value >= low - 1e-3 && value <= high + 1e-3;
    });
  });
}

/**
 * Seeded rays from the description's box in every direction, with directions of length 0.2 to 4. A quarter has a
 * finite maximum, a quarter a positive minimum. Origins lie outside the solids unless `insideSolids`.
 */
export function uniformRays(description: Description, count: number, seed: number, insideSolids = false): Float32Array {
  const rays = new Float32Array(count * 8), next = random(seed), o = [0, 0, 0], d = [0, 0, 0];
  const size = Math.hypot(...description.max.map((v, k) => v - description.min[k]));
  for (let i = 0; i < count; i++) {
    do {
      for (let k = 0; k < 3; k++) o[k] = description.min[k] + next() * (description.max[k] - description.min[k]);
    } while (!insideSolids && inSolid(description, o));
    direction(next, d);
    const length = 0.2 + 3.8 * next();
    for (let k = 0; k < 3; k++) d[k] *= length;
    const maximum = next() < 0.25 ? next() * size / length : MAX_FLOAT;
    const minimum = next() < 0.25 ? next() * 0.1 : 0;
    setRay(rays, i, o, minimum, d, maximum);
  }
  return rays;
}

/** A random point of a random triangle of a random instance in world space, with the triangle's world edges. */
function surface(description: Description, next: () => number, barycentric: readonly number[] | null): { p: number[]; e1: number[]; e2: number[] } {
  const instance = description.instances[Math.floor(next() * description.instances.length)];
  const mesh = description.meshes[instance.mesh];
  const t = Math.floor(next() * mesh.indices.length / 3);
  const [x, y, z, w] = normalized(instance.rotation);
  const world = (vertex: number): number[] => {
    const v = [0, 1, 2].map(k => mesh.positions[vertex * 3 + k] * instance.scale[k]);
    const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
    return [
      v[0] + w * tx + y * tz - z * ty + instance.position[0],
      v[1] + w * ty + z * tx - x * tz + instance.position[1],
      v[2] + w * tz + x * ty - y * tx + instance.position[2],
    ];
  };
  const a = world(mesh.indices[t * 3]), b = world(mesh.indices[t * 3 + 1]), c = world(mesh.indices[t * 3 + 2]);
  let u = barycentric?.[0] ?? next(), v = barycentric?.[1] ?? next();
  if (u + v > 1) { u = 1 - u; v = 1 - v; }
  const e1 = b.map((value, k) => value - a[k]), e2 = c.map((value, k) => value - a[k]);
  return { p: a.map((value, k) => value + u * e1[k] + v * e2[k]), e1, e2 };
}

function normalized(q: readonly number[]): number[] {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  return q.map(v => v / length);
}

const TINY = [0, -0, 1e-30, -1e-30, 2 ** -80, -(2 ** -80), 2 ** -100, 1e-12, -1e-12, 1e-7];

/**
 * The hard rays, one kind in five: at edges and vertices, grazing a face's plane, with tiny direction components,
 * from a point on a face, and along axes from the box.
 */
export function hardRays(description: Description, count: number, seed: number): Float32Array {
  const rays = new Float32Array(count * 8), next = random(seed), o = [0, 0, 0], d = [0, 0, 0];
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) o[k] = description.min[k] + next() * (description.max[k] - description.min[k]);
    const kind = i % 5;
    if (kind === 0) {
      // Through a point on an edge or a vertex.
      const choices = [[0, 0], [1, 0], [0, 1], [next(), 0], [0, next()]];
      const at = next();
      const s = surface(description, next, choices[Math.floor(next() * 5)] ?? [at, 1 - at]);
      for (let k = 0; k < 3; k++) d[k] = s.p[k] - o[k];
    } else if (kind === 1) {
      // In a face's plane, tilted by 0 to 1e-3 rad.
      const s = surface(description, next, null), a = next() * 2 - 1, b = next() * 2 - 1;
      for (let k = 0; k < 3; k++) d[k] = a * s.e1[k] + b * s.e2[k];
      const tilt = [0, 1e-8, 1e-6, 1e-5, 1e-3][Math.floor(next() * 5)] * Math.hypot(d[0], d[1], d[2]);
      const off = direction(next, [0, 0, 0]);
      for (let k = 0; k < 3; k++) { o[k] = s.p[k] - d[k]; d[k] += off[k] * tilt; }
    } else if (kind === 2) {
      direction(next, d);
      const axis = Math.floor(next() * 3);
      d[axis] = TINY[Math.floor(next() * TINY.length)];
      if (next() < 0.5) d[(axis + 1) % 3] = TINY[Math.floor(next() * TINY.length)];
    } else if (kind === 3) {
      const s = surface(description, next, null);
      for (let k = 0; k < 3; k++) o[k] = s.p[k];
      direction(next, d);
    } else {
      const s = surface(description, next, null), axis = Math.floor(next() * 3);
      for (let k = 0; k < 3; k++) { d[k] = 0; o[k] = s.p[k]; }
      d[axis] = next() < 0.5 ? 1 : -1;
      o[axis] -= d[axis] * 3;
    }
    setRay(rays, i, o, 0, d, MAX_FLOAT);
  }
  return rays;
}
