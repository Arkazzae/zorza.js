// Probes on edges and corners, and the surfaces around them, against an independent expectation.
//
// Each case bakes a small scene (bounces 0, no sky unless stated) and reads probe 0, which sits at the grid's minimum
// and so traces index.ts's ray set unturned. The expectation traces the same 256 directions through the same
// triangles in double, with its own intersection code and the physical rule for light at a point where faces meet:
//
//   - A probe lying on a face sees that face: a ray entering the face through its front hits it at distance 0, at the
//     probe, and a ray leaving through its back passes it (ORIGIN_FRONT in src/gi/trace/traverse.ts). Ties at 0 go to
//     the lower mesh.
//   - A hit is lit by a light when the light lies in front of the hit's face and the segment to it crosses no face.
//     The segment starts a hair from the hit on the side the probe sees it from, in front of every face through the
//     hit: for a hit away from the probe, a hair off its face and back along the free path the ray came by; for a hit
//     at the probe, along the sum of the normals of every face the probe lies on (the limit from the open side of an
//     edge or corner). A face the segment then crosses blocks it; the faces it starts in front of and leaves do not.
//   - The light at a hit is the engine's dielectric diffuse lobe, as index.ts writes it.
//
// So a probe on the edge between a floor and a wall, with the sun behind the wall, reads its floor as shaded, as every
// probe inside the room near the edge does. `leaks` marks the cases the producer got wrong before this rule.
import { DIELECTRIC_F0 } from '../../src/core/shading-constants.ts';
import { DiffuseMesh } from '../../src/gi/geometry.ts';
import { createDiffuseGi, type DiffuseGiLight, type DiffuseGiMesh, type DiffuseGiOptions } from '../../src/gi/index.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';

type Vec3 = readonly [number, number, number];

export interface EdgeCase {
  /** One of GROUPS. */
  readonly group: string;
  readonly name: string;
  /** Failed before this rule: light reached a hit through a face at or next to the hit. */
  readonly leaks: boolean;
  readonly options: DiffuseGiOptions;
  /** How far from a face's plane, and outside its edges, the probe may lie and still count as on it (default 1e-9). */
  readonly slack?: number;
  /**
   * No face but the ones the probe lies on can block a light (a light inside a convex room, a convex mesh): compare
   * with expectUnshadowed.
   */
  readonly unshadowed?: boolean;
}

export interface EdgeResult {
  readonly actual: Float32Array;
  readonly expected: Float64Array;
  /** Largest |actual − expected| over probe 0's 18 values. */
  readonly error: number;
  /** Largest expected value, for scale. */
  readonly scale: number;
}

const RAYS = 256, GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
/** Values agree to rounding: the expectation repeats index.ts's arithmetic for the light at a hit. */
export const TOLERANCE = 1e-7;

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(a[0], a[1], a[2]));

/** A rectangle o, o + u, o + u + v, o + v as two triangles facing u × v. */
export function rectangle(o: Vec3, u: Vec3, v: Vec3): { positions: number[]; indices: number[] } {
  return { positions: [o, add(o, u), add(add(o, u), v), add(o, v)].flat(), indices: [0, 1, 2, 0, 2, 3] };
}

function merge(parts: readonly { positions: number[]; indices: number[] }[]): { positions: number[]; indices: number[] } {
  const positions: number[] = [], indices: number[] = [];
  for (const part of parts) {
    const base = positions.length / 3;
    positions.push(...part.positions);
    indices.push(...part.indices.map(i => i + base));
  }
  return { positions, indices };
}

/** A UV sphere: `segments` around, `rings` from pole to pole, facing out. Every face is planar, so it is convex. */
function sphere(center: Vec3, radius: number, segments: number, rings: number): { positions: number[]; indices: number[] } {
  const positions: number[] = [], indices: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const polar = Math.PI * r / rings;
    for (let s = 0; s < segments; s++) {
      const azimuth = 2 * Math.PI * s / segments;
      positions.push(center[0] + radius * Math.sin(polar) * Math.cos(azimuth), center[1] + radius * Math.cos(polar),
        center[2] + radius * Math.sin(polar) * Math.sin(azimuth));
    }
  }
  const at = (r: number, s: number) => r * segments + (s % segments);
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      // Facing out: a, b, c counterclockwise seen from outside.
      if (r > 0) indices.push(at(r, s), at(r, s + 1), at(r + 1, s));
      if (r < rings - 1) indices.push(at(r, s + 1), at(r + 1, s + 1), at(r + 1, s));
    }
  }
  return { positions, indices };
}

/** Quaternion [x, y, z, w] to the matrix DiffuseMesh builds (geometry.ts setTransform). */
function rotationMatrix(q: ArrayLike<number>): number[] {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  const x = q[0] / length, y = q[1] / length, z = q[2] / length, w = q[3] / length;
  return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
}
const rotate = (r: readonly number[], v: Vec3): Vec3 =>
  [r[0] * v[0] + r[1] * v[1] + r[2] * v[2], r[3] * v[0] + r[4] * v[1] + r[5] * v[2], r[6] * v[0] + r[7] * v[1] + r[8] * v[2]];

/** A probe's directions: index.ts directions(), turned about y by the probe's phase (zero for probe 0). */
function directions(count: number, probe: number): Vec3[] {
  const out: Vec3[] = [], phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase);
  for (let i = 0; i < count; i++) {
    const y = 1 - 2 * (i + 0.5) / count, radial = Math.sqrt(1 - y * y), angle = i * GOLDEN_ANGLE;
    const x = radial * Math.cos(angle), z = radial * Math.sin(angle);
    out.push([cos * x - sin * z, y, sin * x + cos * z]);
  }
  return out;
}

/** Probe p's lattice point, as index.ts probeCoordinates places it. */
function lattice(options: DiffuseGiOptions, p: number): Vec3 {
  const { min, max } = options.bounds, nx = options.size[0], ny = options.size[1];
  const at = (a: number, i: number, n: number) => i === 0 ? min[a] : i === n - 1 ? max[a] : min[a] + i / (n - 1) * (max[a] - min[a]);
  return [at(0, p % nx, nx), at(1, Math.floor(p / nx) % ny, ny), at(2, Math.floor(p / (nx * ny)), options.size[2])];
}

interface Face { mesh: number; a: Vec3; b: Vec3; c: Vec3; normal: Vec3; doubleSided: boolean; albedo: readonly number[]; emission: readonly number[] }

/** World triangles, with each normal computed as index.ts does: the local unit normal, then the mesh's rotation. */
function faces(meshes: readonly DiffuseGiMesh[]): Face[] {
  const out: Face[] = [];
  meshes.forEach((mesh, m) => {
    const r = rotationMatrix(mesh.rotation ?? [0, 0, 0, 1]), p = (mesh.position ?? [0, 0, 0]) as unknown as Vec3;
    const at = (i: number): Vec3 => [mesh.positions[i * 3], mesh.positions[i * 3 + 1], mesh.positions[i * 3 + 2]];
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const a = at(mesh.indices[t]), b = at(mesh.indices[t + 1]), c = at(mesh.indices[t + 2]);
      const n = cross(sub(b, a), sub(c, a)), length = Math.hypot(n[0], n[1], n[2]);
      const local: Vec3 = [n[0] / length, n[1] / length, n[2] / length];
      out.push({
        mesh: m, a: add(p, rotate(r, a)), b: add(p, rotate(r, b)), c: add(p, rotate(r, c)), normal: rotate(r, local),
        doubleSided: mesh.doubleSided ?? false, albedo: Array.from(mesh.albedo), emission: Array.from(mesh.emission ?? [0, 0, 0]),
      });
    }
  });
  return out;
}

/** Whether point x lies on face f, to `slack` in distance. */
function onFace(f: Face, x: Vec3, slack: number): boolean {
  const n = cross(sub(f.b, f.a), sub(f.c, f.a)), area = Math.hypot(n[0], n[1], n[2]);
  if (Math.abs(dot(sub(x, f.a), n)) / area > slack) return false;
  // Signed areas against each edge, inclusive with the same slack.
  const edges: [Vec3, Vec3][] = [[f.a, f.b], [f.b, f.c], [f.c, f.a]];
  return edges.every(([p, q]) => dot(cross(sub(q, p), sub(x, p)), n) / Math.hypot(...sub(q, p)) / area >= -slack);
}

/** Distance along x + t d to face f for t > 0, or Infinity. */
function hitDistance(f: Face, x: Vec3, d: Vec3): number {
  const e1 = sub(f.b, f.a), e2 = sub(f.c, f.a), p = cross(d, e2), det = dot(e1, p);
  if (det === 0) return Infinity;
  const s = sub(x, f.a), u = dot(s, p) / det;
  if (u < 0 || u > 1) return Infinity;
  const q = cross(s, e1), v = dot(d, q) / det;
  if (v < 0 || u + v > 1) return Infinity;
  const t = dot(e2, q) / det;
  return t > 0 ? t : Infinity;
}

/** The expectation for probe p's 18 values (probe 0 by default). `slack` decides which faces pass through the probe. */
export function expect(options: DiffuseGiOptions, slack = 1e-9, p = 0): Float64Array {
  const all = faces(options.meshes), probe = lattice(options, p);
  const sky = (options.sky ?? [0, 0, 0]) as readonly number[], maxDistance = Math.fround(options.maxRayDistance);
  const bias = Math.min(maxDistance, 1) * 1e-6;
  const through = all.map(f => onFace(f, probe, slack));
  // The open side at the probe: the unit sum of the distinct normals of the faces it lies on, when it lies in front of
  // each of them; when none does (faces back to back), each hit at the probe keeps its own normal.
  const normals: Vec3[] = [];
  all.forEach((f, i) => { if (through[i] && !normals.some(n => dot(n, f.normal) > 1 - 1e-9)) normals.push(f.normal); });
  const sum = normals.reduce((a, b) => add(a, b), [0, 0, 0] as Vec3);
  const open = normals.length && normals.every(n => dot(n, sum) > 0) ? unit(sum) : undefined;
  const totals = new Float64Array(24);
  for (const d of directions(options.raysPerProbe ?? 64, p)) {
    // The closest hit: faces through the probe at 0 when entered through the front, every other face at t > 0.
    let best = Infinity, hit = -1;
    all.forEach((f, i) => {
      const facing = dot(d, f.normal);
      const t = through[i] ? (facing < 0 ? 0 : Infinity) : hitDistance(f, probe, d);
      if (t < best || (t === best && hit >= 0 && f.mesh < all[hit].mesh)) { best = t; hit = i; }
    });
    let color: number[] = [0, 0, 0];
    if (hit < 0 || best > maxDistance) {
      color = [sky[0], sky[1], sky[2]];
    } else {
      const f = all[hit], front = dot(d, f.normal) < 0;
      if (front || f.doubleSided) {
        const n = front ? f.normal : scale(f.normal, -1), x = add(probe, scale(d, best));
        const hair = 1e-6 * Math.max(1, Math.abs(x[0]), Math.abs(x[1]), Math.abs(x[2]));
        const start = best === 0 ? add(x, scale(open ?? n, hair)) : add(sub(x, scale(d, Math.min(hair, best / 2))), scale(n, hair));
        color = [f.emission[0], f.emission[1], f.emission[2]];
        if (f.albedo[0] !== 0 || f.albedo[1] !== 0 || f.albedo[2] !== 0) {
          for (const light of options.lights) light1(light, n, x, start, d, all, bias, f.albedo, color);
        }
      }
    }
    for (let axis = 0; axis < 3; axis++) {
      const weight = Math.abs(d[axis]), start = (axis * 2 + (d[axis] >= 0 ? 0 : 1)) * 4;
      for (let c = 0; c < 3; c++) totals[start + c] += color[c] * weight;
      totals[start + 3] += weight;
    }
  }
  const out = new Float64Array(18);
  for (let lobe = 0; lobe < 6; lobe++) for (let c = 0; c < 3; c++) out[lobe * 3 + c] = totals[lobe * 4 + c] / totals[lobe * 4 + 3];
  return out;
}

/** Adds one light's contribution at hit x (shading normal n, ray direction d, shadow segment from `start`) to color. */
function light1(light: DiffuseGiLight, n: Vec3, x: Vec3, start: Vec3, d: Vec3, all: readonly Face[], bias: number, albedo: readonly number[], color: number[]): void {
  if (light.intensity === 0) return;
  let to: Vec3, distance = Infinity, attenuation = 1;
  if (light.kind === 'point') {
    const p = light.position as unknown as Vec3, v = sub(p, x), d2 = dot(v, v);
    distance = Math.sqrt(d2);
    const range = light.range ?? Infinity;
    if (distance <= bias || distance >= range) return;
    to = scale(v, 1 / distance);
    const stabilized = Math.max(d2, 1e-4), ratio = stabilized / (range * range), cutoff = Math.max(0, 1 - ratio * ratio);
    attenuation = cutoff * cutoff / stabilized;
  } else {
    to = scale(unit(light.direction as unknown as Vec3), -1);
  }
  const cosine = dot(n, to);
  if (cosine <= 0) return;
  for (const g of all) if (hitDistance(g, start, to) < distance) return;
  const color3 = light.color ?? [1, 1, 1];
  const m = 1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 - 0.5 * dot(d, to)))), m2 = m * m;
  const outgoing = light.intensity * cosine * attenuation * (1 - DIELECTRIC_F0) * (1 - m2 * m2 * m) / Math.PI;
  for (let c = 0; c < 3; c++) color[c] += outgoing * color3[c] * albedo[c];
}

/**
 * The expectation for probe p of a scene where no face can block a light from a hit (every light inside a convex room,
 * or a convex mesh alone), from the primary hits the tracing core finds rather than this file's own: what the probe
 * reads when no face it lies on shades it, wherever f32 records put those faces and whichever of them its rays meet.
 */
export function expectUnshadowed(options: DiffuseGiOptions, p = 0): Float64Array {
  const meshes = options.meshes.map(mesh => new DiffuseMesh(mesh)), probe = lattice(options, p);
  const query = new ProbeRayQuery(new ProbeScene(meshes, options.meshes), meshes.length);
  const maxDistance = Math.fround(options.maxRayDistance), bias = Math.min(maxDistance, 1) * 1e-6;
  const ray = new Float64Array([...probe, 0, 0, 0, maxDistance, 0]);
  query.preparePrimary(meshes, ray);
  const totals = new Float64Array(24);
  for (const d of directions(options.raysPerProbe ?? 64, p)) {
    ray[3] = d[0]; ray[4] = d[1]; ray[5] = d[2];
    const color = [0, 0, 0];
    if (query.trace(meshes, ray, false)) {
      const mesh = meshes[query.mesh], source = options.meshes[query.mesh];
      if (query.front || mesh.doubleSided) {
        const k = query.triangle * 3, r = mesh.rotation, side = query.front ? 1 : -1, l = mesh.normals;
        const n: Vec3 = [0, 3, 6].map(o => side * (r[o] * l[k] + r[o + 1] * l[k + 1] + r[o + 2] * l[k + 2])) as unknown as Vec3;
        const shift = query.rounded ? query.originOffset : [0, 0, 0], t = Math.max(query.distance, 0);
        const x: Vec3 = [0, 1, 2].map(a => probe[a] + d[a] * t + shift[a]) as unknown as Vec3;
        for (const light of options.lights) light1(light, n, x, x, d, [], bias, Array.from(source.albedo), color);
      }
    }
    for (let axis = 0; axis < 3; axis++) {
      const weight = Math.abs(d[axis]), start = (axis * 2 + (d[axis] >= 0 ? 0 : 1)) * 4;
      for (let c = 0; c < 3; c++) totals[start + c] += color[c] * weight;
      totals[start + 3] += weight;
    }
  }
  const out = new Float64Array(18);
  for (let lobe = 0; lobe < 6; lobe++) for (let c = 0; c < 3; c++) out[lobe * 3 + c] = totals[lobe * 4 + c] / totals[lobe * 4 + 3];
  return out;
}

/** Bakes the case and compares probe 0 with the expectation. */
export function run(item: EdgeCase): EdgeResult {
  const actual = createDiffuseGi(item.options).bake().irradiance.slice(0, 18);
  const expected = item.unshadowed ? expectUnshadowed(item.options) : expect(item.options, item.slack);
  let error = 0, largest = 0;
  for (let i = 0; i < 18; i++) {
    error = Math.max(error, Math.abs(actual[i] - expected[i]));
    largest = Math.max(largest, Math.abs(expected[i]));
  }
  return { actual, expected, error, scale: largest };
}

// ---- The cases ----

const GREY = [0.5, 0.5, 0.5];
const sun = (travel: Vec3, intensity = 3): DiffuseGiLight => ({ kind: 'directional', direction: travel, intensity });
const point = (position: Vec3, intensity = 4): DiffuseGiLight => ({ kind: 'point', position, intensity });
/** A 2 × 2 × 2 grid with probe 0 at `at` and the others `step` further along +x, +y and +z. */
const grid = (at: Vec3, step = 0.5) => ({
  bounds: { min: at as [number, number, number], max: add(at, [step, step, step]) as [number, number, number] },
  size: [2, 2, 2] as [number, number, number], maxRayDistance: 8, raysPerProbe: RAYS,
});

// Floor y = 0 (+y) as mesh 0, wall x = 0 (+x) as mesh 1, and for a corner wall z = 0 (+z) as mesh 2: the room is the
// half-space or octant on their front sides, and the probe sits where they meet.
const FLOOR = { ...rectangle([0, 0, -4], [0, 0, 8], [4, 0, 0]), albedo: GREY };
const WALL_X = { ...rectangle([0, 0, -4], [0, 4, 0], [0, 0, 8]), albedo: [0.6, 0.4, 0.3] };

const edge = (lights: DiffuseGiLight[], meshes: DiffuseGiMesh[] = [FLOOR, WALL_X]): DiffuseGiOptions =>
  ({ ...grid([0, 0, 0]), meshes, lights });
/** A corner at `at`; point lights are given relative to it. */
function corner(lights: DiffuseGiLight[], at: Vec3 = [0, 0, 0]): DiffuseGiOptions {
  const meshes = [
    { ...rectangle(at, [0, 0, 4], [4, 0, 0]), albedo: GREY },
    { ...rectangle(at, [0, 4, 0], [0, 0, 4]), albedo: [0.6, 0.4, 0.3] },
    { ...rectangle(at, [4, 0, 0], [0, 4, 0]), albedo: [0.3, 0.5, 0.6] },
  ];
  return { ...grid(at), meshes, lights: lights.map(l => l.kind === 'point' ? { ...l, position: add(at, l.position as unknown as Vec3) } : l) };
}

/**
 * The floor and wall of `edge` in one frame that is turned, stretched and mirrored: local x is mirrored (the room is
 * local x < 0) and scaled by 2.5, local z by 0.75, and both meshes sit at `at` with the same general rotation, so the
 * edge passes through the probe at their local origin. Lights are given as in `edge`, before the mirror and stretch.
 */
const TURN = [0.3, 0.8, 0.2, 0.5], TURN_MATRIX = rotationMatrix(TURN);
function turned(at: Vec3, localLights: { kind: 'sun' | 'point'; v: Vec3 }[], withCorner = false): DiffuseGiOptions {
  const s = (v: Vec3): Vec3 => [-2.5 * v[0], v[1], 0.75 * v[2]];
  // Mirroring x reverses the winding, so each rectangle swaps u and v to keep facing the room. A corner keeps local
  // z ≥ 0 and adds the wall z = 0.
  const from = withCorner ? 0 : -4, span = withCorner ? 4 : 8;
  const place = { position: at, rotation: TURN };
  const meshes: DiffuseGiMesh[] = [
    { ...rectangle(s([0, 0, from]), s([4, 0, 0]), s([0, 0, span])), albedo: GREY, ...place },
    { ...rectangle(s([0, 0, from]), s([0, 0, span]), s([0, 4, 0])), albedo: [0.6, 0.4, 0.3], ...place },
  ];
  if (withCorner) meshes.push({ ...rectangle(s([0, 0, 0]), s([0, 4, 0]), s([4, 0, 0])), albedo: [0.3, 0.5, 0.6], ...place });
  const lights = localLights.map(({ kind, v }) => {
    const world = rotate(TURN_MATRIX, s(v));
    return kind === 'sun' ? sun(world) : point(add(at, world));
  });
  // Probe 0 at the edge or corner; the grid's other probes are not read.
  return { ...grid(at), meshes, lights };
}

/**
 * Float32 meshes whose faces lie at coordinates float32 cannot hold, meeting at (0.3, 0.1, 0.7). `shift` moves the
 * floor mesh's frame along x and the corner wall's along z, so each mesh rounds the probe its own way.
 */
function rounded(lights: DiffuseGiLight[], shift: number, withCorner = false): DiffuseGiOptions {
  const f32 = (part: { positions: number[]; indices: number[] }, d: Vec3) =>
    ({ positions: Float32Array.from(part.positions.map((v, i) => v - d[i % 3])), indices: part.indices });
  const o: Vec3 = [0.3, 0.1, withCorner ? 0.7 : -3.3], span = withCorner ? 4 : 8;
  const meshes: DiffuseGiMesh[] = [
    { ...f32(rectangle(o, [0, 0, span], [4, 0, 0]), [shift, 0, 0]), albedo: GREY, position: [shift, 0, 0] },
    { ...f32(rectangle(o, [0, 4, 0], [0, 0, span]), [0, 0, 0]), albedo: [0.6, 0.4, 0.3] },
  ];
  if (withCorner) meshes.push({ ...f32(rectangle(o, [4, 0, 0], [0, 4, 0]), [0, 0, shift]), albedo: [0.3, 0.5, 0.6], position: [0, 0, shift] });
  return { ...grid([0.3, 0.1, 0.7]), meshes, lights };
}

/**
 * A room of double meshes at coordinates f32 cannot hold (test/gi/trace-edge.test.ts): f32 records move the wall
 * x = 1.2 and the ceiling y = 1.1 a rounding off the probe on their edge, or on their corner with the wall z = −1, so
 * its rays meet them at 0, a rounding away or not at all. The point light is inside the room.
 */
function roundedRoom(at: Vec3): DiffuseGiOptions {
  const lo = [1.2, -1, -1], hi = [3.2, 1.1, 1], meshes: DiffuseGiMesh[] = [];
  for (let a = 0; a < 3; a++) for (const side of [0, 1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3;
    const corner = (i: number, j: number) => {
      const p = [0, 0, 0];
      p[a] = side ? hi[a] : lo[a]; p[u] = i ? hi[u] : lo[u]; p[v] = j ? hi[v] : lo[v];
      return p;
    };
    meshes.push({ positions: [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)].flat(),
      indices: side ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3], albedo: [0.8, 0.8, 0.8] });
  }
  return { ...grid(at), meshes, lights: [point([2.4, 0.6, -0.3], 3)] };
}

/** A block's top (y = 1) and side (x = 1) in one mesh, with the probe on the convex edge between them. */
function convex(lights: DiffuseGiLight[]): DiffuseGiOptions {
  const block = merge([rectangle([-2, 1, -2], [0, 0, 4], [3, 0, 0]), rectangle([1, 0, -2], [0, 1, 0], [0, 0, 4])]);
  return { ...grid([1, 1, 0]), meshes: [{ ...block, albedo: GREY }], lights };
}

/**
 * A probe 1 above the floor of `edge`, or of `corner` with `withCorner`, placed so that one of its rays (the first going
 * down and towards the walls) lands on the floor `gap` from the wall x = 0, and from the wall z = 0 at a corner. Its
 * other rays see the room as any probe does.
 */
function nearEdge(lights: DiffuseGiLight[], gap: number, withCorner = false): DiffuseGiOptions {
  const d = directions(RAYS, 0).find(v => v[1] < -0.3 && v[0] < -0.2 && (withCorner ? v[2] < -0.2 : Math.abs(v[2]) < 0.5))!;
  const s = 1 / -d[1], at: Vec3 = [gap - s * d[0], 1, (withCorner ? gap : 0) - s * d[2]];
  const room = withCorner ? corner([]).meshes : [FLOOR, WALL_X];
  return { ...grid(at), meshes: room, lights };
}

/** A floor facing up and one facing down in the same plane, y = 0, with the probe on them. */
function backToBack(lights: DiffuseGiLight[]): DiffuseGiOptions {
  const up = { ...rectangle([-4, 0, -4], [0, 0, 8], [8, 0, 0]), albedo: GREY };
  const down = { ...rectangle([-4, 0, -4], [8, 0, 0], [0, 0, 8]), albedo: [0.3, 0.5, 0.6] };
  return { ...grid([0, 0, 0]), meshes: [up, down], lights };
}

/** A floor reaching past the ray distance, a probe 0.5 above it, and the whole scene moved by `at`. */
function grazing(elevation: number, at: number): DiffuseGiOptions {
  const e = elevation * Math.PI / 180, o: Vec3 = [at, at, at];
  const floor = { ...rectangle(add(o, [-64, 0, -64]), [0, 0, 128], [128, 0, 0]), albedo: GREY };
  return { ...grid(add(o, [0, 0.5, 0])), meshes: [floor], lights: [sun([Math.cos(e) * 0.6, -Math.sin(e), Math.cos(e) * 0.8])] };
}

/** A thin wall standing on a floor, `thickness` thick, lit from +x; the probe sits on the dark side. */
function thin(thickness: number, at: Vec3): DiffuseGiOptions {
  const dark = { ...rectangle([0, 0, -4], [0, 0, 8], [0, 4, 0]), albedo: GREY };
  const lit = { ...rectangle([thickness, 0, -4], [0, 4, 0], [0, 0, 8]), albedo: GREY };
  const floor = { ...rectangle([-4, 0, -4], [0, 0, 8], [8, 0, 0]), albedo: GREY };
  return { ...grid(at), meshes: [floor, dark, lit], lights: [sun([-1, -1.2, -0.2])] };
}

export const GROUPS = [
  'a probe on an edge or corner',
  '(a) a probe exactly on a surface',
  '(b) a hit point on an edge or corner',
  '(c) grazing light on a large flat face',
  '(d) a tessellated sphere',
  '(e) a thin plate lit from one side, the probe on the other',
  '(f) float32-rounded origins',
] as const;
const [PROBE, SURFACE, HIT, GRAZING, SPHERE, THIN, ROUNDED] = GROUPS;
/** Float32 faces lie within float32 rounding of the probe: the expectation counts them as passing through it. */
const F32 = 1e-6;

export const CASES: readonly EdgeCase[] = [
  // An edge: the floor's hits at the probe, with the wall on their edge.
  { group: PROBE, name: 'edge, sun behind the wall', leaks: true, options: edge([sun([1, -1, 0.3])]) },
  { group: PROBE, name: 'edge, sun on the room side', leaks: false, options: edge([sun([-1, -1, 0.3])]) },
  // The wall's hits at the probe, with the floor on their edge: a light below the floor reaches the wall only through it.
  { group: PROBE, name: 'edge, light below the floor', leaks: true, options: edge([sun([-1, 1, 0.3])]) },
  { group: PROBE, name: 'edge, point light behind the wall', leaks: true, options: edge([point([-1, 1, 0.5])]) },
  { group: PROBE, name: 'edge, point light on the room side', leaks: false, options: edge([point([1, 1, 0.5])]) },
  // A corner of three faces.
  { group: PROBE, name: 'corner, sun behind the x wall', leaks: true, options: corner([sun([1, -1, -0.5])]) },
  { group: PROBE, name: 'corner, sun behind the z wall', leaks: true, options: corner([sun([-0.5, -1, 1])]) },
  { group: PROBE, name: 'corner, sun on the room side', leaks: false, options: corner([sun([-1, -1, -0.5])]) },
  { group: PROBE, name: 'corner, point light behind both walls', leaks: true, options: corner([point([-1, 1, -1])]) },
  // The same corner away from the origin: the lifted points carry rounding.
  { group: PROBE, name: 'corner off the origin, sun behind the x wall', leaks: true, options: corner([sun([1, -1, -0.5])], [0.3, 0.7, -0.45]) },
  { group: PROBE, name: 'corner off the origin, sun behind the z wall', leaks: true, options: corner([sun([-0.5, -1, 1])], [0.3, 0.7, -0.45]) },
  { group: PROBE, name: 'corner off the origin, sun on the room side', leaks: false, options: corner([sun([-1, -1, -0.5])], [0.3, 0.7, -0.45]) },
  // A turned, stretched and mirrored frame: the probe's position in it, and the shadow ray's, carry rounding.
  { group: PROBE, name: 'turned edge, sun behind the wall', leaks: true, options: turned([0.25, 0.5, -0.75], [{ kind: 'sun', v: [1, -1, 0.3] }]) },
  { group: PROBE, name: 'turned edge, sun on the room side', leaks: false, options: turned([0.25, 0.5, -0.75], [{ kind: 'sun', v: [-1, -1, 0.3] }]) },
  { group: PROBE, name: 'turned edge, point light behind the wall', leaks: true, options: turned([0.25, 0.5, -0.75], [{ kind: 'point', v: [-1, 1, 0.5] }]) },
  { group: PROBE, name: 'turned corner, sun behind the x wall', leaks: true, options: turned([0.25, 0.5, -0.75], [{ kind: 'sun', v: [1, -1, -0.5] }], true) },
  { group: PROBE, name: 'turned corner, sun behind the z wall', leaks: true, options: turned([0.25, 0.5, -0.75], [{ kind: 'sun', v: [-0.5, -1, 1] }], true) },
  { group: PROBE, name: 'turned corner, sun on the room side', leaks: false, options: turned([0.25, 0.5, -0.75], [{ kind: 'sun', v: [-1, -1, -0.5] }], true) },
  // A probe on a face, away from any edge, and the lit back of a double-sided plate.
  { group: SURFACE, name: 'probe on a face', leaks: false, options: { ...grid([0, 0, 0]), meshes: [{ ...rectangle([-4, 0, -4], [0, 0, 8], [8, 0, 0]), albedo: GREY }], lights: [sun([0.5, -1, 0.25])] } },
  // Two single-sided faces back to back, a plate of no thickness: each hit at the probe keeps its own side.
  { group: SURFACE, name: 'probe on a plate of two opposite faces, sun above', leaks: false, options: backToBack([sun([0.3, -1, 0.2])]) },
  { group: SURFACE, name: 'probe on a plate of two opposite faces, sun below', leaks: false, options: backToBack([sun([0.3, 1, 0.2])]) },
  {
    group: SURFACE, name: 'probe on a double-sided plate lit from below', leaks: false,
    options: { ...grid([0, -0.25, 0]), meshes: [{ ...rectangle([-4, 0, -4], [0, 0, 8], [8, 0, 0]), albedo: GREY, doubleSided: true }], lights: [sun([0.3, 1, 0.2])] },
  },
  // A hit away from the probe within the lift of an edge or corner, and one on it.
  { group: HIT, name: 'hit near the edge, sun behind the wall', leaks: true, options: nearEdge([sun([1, -1, 0.3])], 1e-7) },
  { group: HIT, name: 'hit near the edge, sun on the room side', leaks: false, options: nearEdge([sun([-1, -1, 0.3])], 1e-7) },
  { group: HIT, name: 'hit on the edge, sun behind the wall', leaks: true, options: nearEdge([sun([1, -1, 0.3])], 0) },
  { group: HIT, name: 'hit near the corner, sun behind the x wall', leaks: true, options: nearEdge([sun([1, -1, -0.5])], 1e-7, true) },
  { group: HIT, name: 'hit near the corner, sun behind the z wall', leaks: true, options: nearEdge([sun([-0.5, -1, 1])], 1e-7, true) },
  { group: HIT, name: 'hit on the corner, sun behind the x wall', leaks: true, options: nearEdge([sun([1, -1, -0.5])], 0, true) },
  // A convex edge: light over the top from behind the side face lights the top up to the edge.
  { group: HIT, name: 'convex edge, sun over the top from behind the side', leaks: false, options: convex([sun([1, -1, 0.2])]) },
  { group: HIT, name: 'convex edge, sun in front of both faces', leaks: false, options: convex([sun([-1, -1, 0.2])]) },
  // Grazing and steep sun on a large floor, near 1 and near 1000.
  { group: GRAZING, name: 'floor, sun at 1 degree, near 1', leaks: false, options: grazing(1, 1) },
  { group: GRAZING, name: 'floor, sun at 89 degrees, near 1', leaks: false, options: grazing(89, 1) },
  { group: GRAZING, name: 'floor, sun at 1 degree, near 1000', leaks: false, options: grazing(1, 1000) },
  { group: GRAZING, name: 'floor, sun at 89 degrees, near 1000', leaks: false, options: grazing(89, 1000) },
  // A tessellated sphere, its terminator in view, near 1 and near 1000.
  { group: SPHERE, name: 'sphere', leaks: false, options: { ...grid([0.8, 1.7, 0.3]), meshes: [{ ...sphere([0, 1.5, 0], 0.5, 24, 12), albedo: GREY }], lights: [sun([0.2, -0.3, -1])] } },
  // The probe on the pole, where 24 faces meet: which of them a ray into the sphere meets at 0 is the core's tie, so
  // the expectation takes the core's hits, and nothing but the sphere can shade them.
  { group: SPHERE, name: 'probe on the pole of a sphere', leaks: false, options: { ...grid([0, 2, 0]), meshes: [{ ...sphere([0, 1.5, 0], 0.5, 24, 12), albedo: GREY }], lights: [sun([0.3, -1, 0.2])] }, unshadowed: true },
  {
    group: SPHERE, name: 'sphere near 1000', leaks: false,
    options: { ...grid([1000.8, 1001.7, 1000.3]), meshes: [{ ...sphere([1000, 1001.5, 1000], 0.5, 24, 12), albedo: GREY }], lights: [sun([0.2, -0.3, -1])] },
  },
  // A thin wall lit from one side: the probe on its dark side, on the edge with the floor and on the face.
  { group: THIN, name: 'thin wall, probe on the dark edge', leaks: false, options: thin(2 ** -10, [0, 0, 0]) },
  { group: THIN, name: 'thinner than the lift, probe on the dark edge', leaks: true, options: thin(2 ** -24, [0, 0, 0]) },
  { group: THIN, name: 'thinner than the lift, probe on the dark face', leaks: false, options: thin(2 ** -24, [0, 1, 0]) },
  // Float32 faces at coordinates float32 rounds, in one frame and in two or three.
  { group: ROUNDED, name: 'float32 edge, sun behind the wall', leaks: true, options: rounded([sun([1, -1, 0.3])], 0), slack: F32 },
  { group: ROUNDED, name: 'float32 edge, sun on the room side', leaks: false, options: rounded([sun([-1, -1, 0.3])], 0), slack: F32 },
  { group: ROUNDED, name: 'float32 edge in two frames, sun behind the wall', leaks: true, options: rounded([sun([1, -1, 0.3])], 0.03), slack: F32 },
  { group: ROUNDED, name: 'float32 edge in two frames, sun on the room side', leaks: false, options: rounded([sun([-1, -1, 0.3])], 0.03), slack: F32 },
  { group: ROUNDED, name: 'float32 corner in three frames, sun behind the x wall', leaks: true, options: rounded([sun([1, -1, -0.5])], 0.03, true), slack: F32 },
  { group: ROUNDED, name: 'float32 corner in three frames, sun behind the z wall', leaks: true, options: rounded([sun([-0.5, -1, 1])], 0.03, true), slack: F32 },
  { group: ROUNDED, name: 'float32 corner in three frames, sun on the room side', leaks: false, options: rounded([sun([-1, -1, -0.5])], 0.03, true), slack: F32 },
  // Double meshes f32 rounds: no face through the probe shades it, whichever way the rounding puts it.
  { group: ROUNDED, name: 'f32-rounded edge of double meshes, light inside', leaks: false, options: roundedRoom([1.2, 1.1, 0.3]), unshadowed: true },
  { group: ROUNDED, name: 'f32-rounded corner of double meshes, light inside', leaks: false, options: roundedRoom([1.2, 1.1, -1]), unshadowed: true },
];
