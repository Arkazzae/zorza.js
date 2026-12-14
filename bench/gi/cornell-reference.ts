// A Cornell-style room and a brute-force path tracer for the diffuse GI producer (src/gi/index.ts), on the producer's
// own tracing core. bench/gi/cornell.ts prints the comparison at high sample counts and test/gi/cornell-reference.test.ts
// gates it at low ones.
//
// What a lobe holds. The producer turns each probe's rays about y and sums, per axis a and sign s, L(ω)·|ω_a| over the
// rays with sign(ω_a) = s, then divides by Σ|ω_a| over the same rays (src/gi/index.ts, trace() and publish()). That is
// the cosine-weighted mean of the incident radiance over the hemisphere around ±e_a, (1/π)∫ L(ω) (ω·e) dω = E/π, which
// src/gi/types.ts names "linear RGB E/π". L(ω) is the radiance a ray from the probe meets: the sky when it finds no
// surface within maxRayDistance, nothing at a back face of a single-sided mesh, and otherwise the hit's emission plus
// its reflection of the lights and of everything else. The lights themselves never reach a probe ray.
//
// The reference estimates that integral per lobe directly: cosine-weighted directions around ±e_a, stratified over the
// hemisphere, each followed by a path. The surfaces reflect as the producer models them: a light through the engine's
// dielectric diffuse lobe, (1 − F0)(1 − (1 − V·H)⁵) albedo/π (brdfTerms in shaders/pbr.wgsl.ts, as index.ts lights
// a hit), and everything else through albedo/π (the receiver's diffuseColor × indirectDiffuse in
// shaders/forward.wgsl.ts, as index.ts gathers a bounce). `lambert: true` lights through albedo/π instead.
//
// Paths. A path from the probe meets the sky when a segment finds nothing within maxRayDistance; at a surface vertex it
// adds a shadow ray per light and, for every emissive mesh, a shadow ray to a point drawn on it by area (next-event
// estimation), and continues in a cosine-weighted direction. Emission is counted where the probe's own ray hits it and
// otherwise only through those shadow rays, so no path is counted twice. Each contribution belongs to one path length d,
// the number of surface vertices including an emitting one: d = 1 is what the producer's direct solve holds (the sky on
// a miss, emission and lights at the first hit), and its bounce generation k adds d = k + 1. The reference keeps the
// contributions per d. Russian roulette ends paths after `roulette` vertices, with survival equal to the vertex's
// largest albedo channel, which keeps the estimate unbiased and every throughput channel at most 1. A hard cap of
// `cap` vertices bounds what roulette leaves: reaching it takes surviving cap − roulette draws of at most the largest
// albedo in the scene.
import { DIELECTRIC_F0 } from '../../src/core/shading-constants.ts';
import { DiffuseMesh } from '../../src/gi/geometry.ts';
import type { DiffuseGiGrid, DiffuseGiLight, DiffuseGiMesh, DiffuseGiOptions } from '../../src/gi/index.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';

export type Vec3 = readonly [number, number, number];

/** A single-sided rectangle with corners o, o + u, o + u + v, o + v, facing u × v. */
export function rectangle(o: Vec3, u: Vec3, v: Vec3): { positions: number[]; indices: number[] } {
  const positions = [o, [o[0] + u[0], o[1] + u[1], o[2] + u[2]], [o[0] + u[0] + v[0], o[1] + u[1] + v[1], o[2] + u[2] + v[2]],
    [o[0] + v[0], o[1] + v[1], o[2] + v[2]]].flat();
  return { positions, indices: [0, 1, 2, 0, 2, 3] };
}

/** Rectangles merged into one mesh. */
export function merge(parts: readonly { positions: number[]; indices: number[] }[]): { positions: number[]; indices: number[] } {
  const positions: number[] = [], indices: number[] = [];
  for (const part of parts) {
    const base = positions.length / 3;
    positions.push(...part.positions);
    indices.push(...part.indices.map(i => i + base));
  }
  return { positions, indices };
}

/** A closed box facing out, centred on the origin, with sizes sx, sy, sz. */
function block(sx: number, sy: number, sz: number): { positions: number[]; indices: number[] } {
  const x = sx / 2, y = sy / 2, z = sz / 2;
  return merge([
    rectangle([x, -y, -z], [0, sy, 0], [0, 0, sz]), rectangle([-x, -y, -z], [0, 0, sz], [0, sy, 0]),
    rectangle([-x, y, -z], [0, 0, sz], [sx, 0, 0]), rectangle([-x, -y, -z], [sx, 0, 0], [0, 0, sz]),
    rectangle([-x, -y, z], [sx, 0, 0], [0, sy, 0]), rectangle([-x, -y, -z], [0, sy, 0], [sx, 0, 0]),
  ]);
}

const WHITE: Vec3 = [0.75, 0.75, 0.75], RED: Vec3 = [0.63, 0.065, 0.05], GREEN: Vec3 = [0.14, 0.45, 0.091];
/** Radiance of a ray that leaves through the open side. */
export const SKY: Vec3 = [0.4, 0.5, 0.7];
/** The panel's emitted radiance. */
export const GLOW: Vec3 = [2.5, 2, 1.25];
/** The most generations the producer accepts (index.ts). */
export const MAX_BOUNCES = 8;
/** How far inside the walls the gate's probe grid starts: see cornellRoom. */
export const INSET = 1 / 64;

/**
 * The room: inner faces on x = ±1, y = 0 and 2 and z = −1, open to the sky at z = +1, with a red wall at −x, a green
 * one at +x and the rest white. The sun comes in through the opening and lights most of the floor's front, the short
 * block and the tall block's front, which shade the floor and the back wall behind them. A glowing panel fills an
 * opening in the back wall, in the room's dim half. Every coordinate is a multiple of 1/64, exact in float32.
 *
 * The 5 × 5 × 5 probes span the room from `inset` inside each wall, every 63/128 at the default 1/64, so no probe lies
 * on a face, no block holds one, and every lattice coordinate is exact. With inset 0 the boundary probes lie on the
 * walls, 32 of them on an edge between two faces; pathTrace says what such a probe reads.
 * The inset costs the bounce gather little: a wall hit lies `inset` past the bounds, where the receiver fades a field
 * that holds the sky by 1 − smoothstep(inset / spacing), 0.3% at 1/64 (lookup.ts). Without a sky the receiver reads
 * nothing past the bounds, so every configuration with bounces has one.
 */
export function cornellRoom(inset = INSET): DiffuseGiOptions {
  const meshes: DiffuseGiMesh[] = [
    { ...rectangle([-1, 0, -1], [0, 0, 2], [2, 0, 0]), albedo: WHITE }, // floor, facing +y
    { ...rectangle([-1, 2, -1], [2, 0, 0], [0, 0, 2]), albedo: WHITE }, // ceiling, facing −y
    { ...rectangle([-1, 0, -1], [0, 2, 0], [0, 0, 2]), albedo: RED }, // −x wall, facing +x
    { ...rectangle([1, 0, -1], [0, 0, 2], [0, 2, 0]), albedo: GREEN }, // +x wall, facing −x
    {
      // Back wall at −z, facing +z, around the panel's opening x ∈ [−0.375, 0.625], y ∈ [1.0625, 1.4375].
      ...merge([
        rectangle([-1, 0, -1], [2, 0, 0], [0, 1.0625, 0]), rectangle([-1, 1.4375, -1], [2, 0, 0], [0, 0.5625, 0]),
        rectangle([-1, 1.0625, -1], [0.625, 0, 0], [0, 0.375, 0]), rectangle([0.625, 1.0625, -1], [0.375, 0, 0], [0, 0.375, 0]),
      ]), albedo: WHITE,
    },
    // The short block and the tall one turned 15° about y, both sunk 1/16 into the floor so no face lies on it. Their
    // footprints stay clear of the probe lattice.
    { ...block(0.375, 0.75, 0.375), position: [0.25, 0.3125, 0.25], albedo: WHITE },
    {
      ...block(0.375, 1.3125, 0.375), position: [-0.25, 0.59375, -0.25], albedo: WHITE,
      rotation: [0, Math.sin(Math.PI / 24), 0, Math.cos(Math.PI / 24)],
    },
    // The glowing panel fills the back wall's opening.
    { ...rectangle([-0.375, 1.0625, -1], [1, 0, 0], [0, 0.375, 0]), albedo: WHITE, emission: GLOW },
  ];
  return {
    bounds: { min: [-1 + inset, inset, -1 + inset], max: [1 - inset, 2 - inset, 1 - inset] }, size: [5, 5, 5],
    maxRayDistance: 8, raysPerProbe: 1024,
    meshes, lights: [{ kind: 'directional', direction: [0.375, -1, -0.75], intensity: 3 }],
    sky: SKY, bounces: MAX_BOUNCES,
  };
}

/** One step of the gate: which of the three fixes the producer gets. */
export interface Step { readonly name: string; readonly sky: boolean; readonly bounces: number; readonly emission: boolean }

export const STEPS: readonly Step[] = [
  { name: 'none', sky: false, bounces: 0, emission: false },
  { name: '+sky', sky: true, bounces: 0, emission: false },
  { name: '+sky+bounces', sky: true, bounces: MAX_BOUNCES, emission: false },
  { name: '+sky+bounces+emission', sky: true, bounces: MAX_BOUNCES, emission: true },
];

/** The room as the producer sees it at one step: a black sky, no bounces and no emission where the step says so. */
export function stepOptions(room: DiffuseGiOptions, step: Step): DiffuseGiOptions {
  return {
    ...room, bounces: step.bounces, sky: step.sky ? room.sky : [0, 0, 0],
    meshes: step.emission ? room.meshes : room.meshes.map(mesh => ({ ...mesh, emission: [0, 0, 0] })),
  };
}

/** Per probe, 1 when the receiver reads it: lookup.ts leaves out a probe whose ±x distance moments are both zero. */
export function activeProbes(grid: DiffuseGiGrid): Uint8Array {
  const count = grid.irradiance.length / 18, active = new Uint8Array(count);
  for (let p = 0; p < count; p++) active[p] = grid.visibility[p * 12 + 1] === 0 && grid.visibility[p * 12 + 3] === 0 ? 0 : 1;
  return active;
}

/**
 * World-space probe origins: the lattice index.ts traces from (authored bounds in double, endpoints exact) plus each
 * probe's published offset.
 */
export function probeOrigins(options: DiffuseGiOptions, grid: DiffuseGiGrid): Float64Array {
  const [nx, ny, nz] = [options.size[0], options.size[1], options.size[2]], lo = options.bounds.min, hi = options.bounds.max;
  const at = (axis: number, i: number, n: number) => (i === 0 ? lo[axis] : i === n - 1 ? hi[axis] : lo[axis] + i / (n - 1) * (hi[axis] - lo[axis]));
  const origins = new Float64Array(nx * ny * nz * 3);
  for (let p = 0; p < nx * ny * nz; p++) {
    const i = p % nx, j = Math.floor(p / nx) % ny, k = Math.floor(p / (nx * ny));
    origins[p * 3] = at(0, i, nx) + (grid.offsets?.[p * 3] ?? 0);
    origins[p * 3 + 1] = at(1, j, ny) + (grid.offsets?.[p * 3 + 1] ?? 0);
    origins[p * 3 + 2] = at(2, k, nz) + (grid.offsets?.[p * 3 + 2] ?? 0);
  }
  return origins;
}

export interface ReferenceOptions {
  /** First directions per lobe: a square, stratified over the hemisphere's projected solid angle. */
  readonly samples: number;
  readonly seed: number;
  /** Light hits through albedo/π instead of the engine's dielectric diffuse lobe. */
  readonly lambert?: boolean;
  /** Vertices before Russian roulette starts (default 3), and the hard cap on vertices (default 64). */
  readonly roulette?: number;
  readonly cap?: number;
  /** The probes to trace, 1 per probe traced (default every active probe); the others read 0. */
  readonly probes?: Uint8Array;
}

export interface Reference {
  /** 18 values per probe in the grid's layout: E/π per lobe, summed over every path length. */
  readonly irradiance: Float64Array;
  /** The same per path length d = 1 … cap, at offset (d − 1) × probes × 18. */
  readonly lengths: Float64Array;
  readonly cap: number;
  /** Rays traced, paths started, and paths that ended at a back face of a single-sided mesh. */
  readonly rays: number;
  readonly paths: number;
  readonly backfaces: number;
}

/** A 32-bit integer hash (lowbias32, C. Wellons). */
function mix(x: number): number {
  x ^= x >>> 16; x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15; x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x >>> 0;
}

/**
 * Writes an orthonormal tangent pair for the unit normal n[o … o + 2] to basis[0 … 5] (Duff et al. 2017, "Building an
 * orthonormal basis, revisited").
 */
function tangents(n: Float64Array, o: number, basis: Float64Array): void {
  const x = n[o], y = n[o + 1], z = n[o + 2], sign = z >= 0 ? 1 : -1, a = -1 / (sign + z), b = x * y * a;
  basis[0] = 1 + sign * x * x * a; basis[1] = sign * b; basis[2] = -sign * x;
  basis[3] = b; basis[4] = sign + y * y * a; basis[5] = -y;
}

/** World-space triangles of the emissive meshes, for drawing points on them by area. */
interface Emitters {
  /** Per triangle: v0, e1, e2, unit normal (12 numbers). */
  readonly triangles: Float64Array;
  /** Per triangle: its mesh, and the running sum of areas up to and including it. */
  readonly mesh: Int32Array;
  readonly cumulative: Float64Array;
  readonly area: number;
}

function emitters(options: DiffuseGiOptions, meshes: readonly DiffuseMesh[]): Emitters {
  const triangles: number[] = [], owner: number[] = [], cumulative: number[] = [];
  let area = 0;
  for (let m = 0; m < meshes.length; m++) {
    const mesh = meshes[m], e = mesh.emission;
    if (e[0] === 0 && e[1] === 0 && e[2] === 0) continue;
    const r = mesh.rotation, t = mesh.position, source = options.meshes[m];
    const world = (i: number): number[] => {
      const x = +source.positions[i * 3], y = +source.positions[i * 3 + 1], z = +source.positions[i * 3 + 2];
      return [r[0] * x + r[1] * y + r[2] * z + t[0], r[3] * x + r[4] * y + r[5] * z + t[1], r[6] * x + r[7] * y + r[8] * z + t[2]];
    };
    for (let k = 0; k < source.indices.length; k += 3) {
      const a = world(source.indices[k]), b = world(source.indices[k + 1]), c = world(source.indices[k + 2]);
      const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const twice = Math.hypot(n[0], n[1], n[2]);
      area += twice / 2;
      triangles.push(...a, ...e1, ...e2, n[0] / twice, n[1] / twice, n[2] / twice);
      owner.push(m);
      cumulative.push(area);
    }
  }
  return { triangles: Float64Array.from(triangles), mesh: Int32Array.from(owner), cumulative: Float64Array.from(cumulative), area };
}

/**
 * The side a point on faces is open to: the unit sum of the distinct unit normals of every triangle the point lies on
 * (inside its edges, within rounding of its plane), written to `out`. Returns false when it lies on none, or when the
 * sum points behind one of them. Brute force over the authored triangles.
 */
function openSide(options: DiffuseGiOptions, meshes: readonly DiffuseMesh[], x: number, y: number, z: number, out: Float64Array): boolean {
  const normals: number[][] = [], slack = 1e-12 * Math.max(1, Math.abs(x), Math.abs(y), Math.abs(z));
  for (let m = 0; m < meshes.length; m++) {
    const r = meshes[m].rotation, t = meshes[m].position, source = options.meshes[m];
    const world = (i: number): number[] => {
      const px = +source.positions[i * 3], py = +source.positions[i * 3 + 1], pz = +source.positions[i * 3 + 2];
      return [r[0] * px + r[1] * py + r[2] * pz + t[0], r[3] * px + r[4] * py + r[5] * pz + t[1], r[6] * px + r[7] * py + r[8] * pz + t[2]];
    };
    for (let k = 0; k < source.indices.length; k += 3) {
      const corners = [world(source.indices[k]), world(source.indices[k + 1]), world(source.indices[k + 2])];
      const [a, b, c] = corners;
      const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const length = Math.hypot(n[0], n[1], n[2]);
      if (Math.abs((x - a[0]) * n[0] + (y - a[1]) * n[1] + (z - a[2]) * n[2]) > slack * length) continue;
      // Inside every edge: the point lies on the inner side of each edge within the face's plane.
      let inside = true;
      for (let e = 0; e < 3 && inside; e++) {
        const p = corners[e], q = corners[(e + 1) % 3], ex = q[0] - p[0], ey = q[1] - p[1], ez = q[2] - p[2];
        const wx = x - p[0], wy = y - p[1], wz = z - p[2];
        const side = (ey * wz - ez * wy) * n[0] + (ez * wx - ex * wz) * n[1] + (ex * wy - ey * wx) * n[2];
        inside = side >= -slack * length * Math.hypot(ex, ey, ez);
      }
      const unit = n.map(v => v / length);
      if (inside && !normals.some(u => u[0] * unit[0] + u[1] * unit[1] + u[2] * unit[2] > 1 - 1e-9)) normals.push(unit);
    }
  }
  const sum = [0, 1, 2].map(a => normals.reduce((total, u) => total + u[a], 0)), length = Math.hypot(sum[0], sum[1], sum[2]);
  if (normals.length === 0 || length === 0) return false;
  for (let a = 0; a < 3; a++) out[a] = sum[a] / length;
  return normals.every(u => u[0] * out[0] + u[1] * out[1] + u[2] * out[2] > 0);
}

/**
 * Path-traces the lobes of every active probe of `grid`, which a producer made from `options`: the grid gives the
 * probes' offsets and which probes are active. Reads lights, sky, emission and albedo from `options`; ignores its
 * `bounces`, which the reference does not have.
 */
export function pathTrace(options: DiffuseGiOptions, grid: DiffuseGiGrid, settings: ReferenceOptions): Reference {
  const strata = Math.round(Math.sqrt(settings.samples));
  if (strata * strata !== settings.samples || strata < 1) throw new Error('reference samples must be a square');
  const roulette = settings.roulette ?? 3, cap = settings.cap ?? 64, lambert = settings.lambert === true;
  const meshes = options.meshes.map(mesh => new DiffuseMesh(mesh));
  const tracing = new ProbeScene(meshes, options.meshes);
  // The producer's queries: a primary query that sees a front face through the probe at distance 0, and a plain one
  // for the rest of the path and for shadow rays.
  const primary = new ProbeRayQuery(tracing, meshes.length), query = new ProbeRayQuery(tracing);
  const lights = options.lights.map((light: DiffuseGiLight) => {
    if (light.kind !== 'directional') throw new Error('the reference handles directional lights only');
    const d = light.direction, length = Math.hypot(d[0], d[1], d[2]), color = light.color ?? [1, 1, 1];
    return { toward: [-d[0] / length, -d[1] / length, -d[2] / length], radiance: [0, 1, 2].map(c => light.intensity * color[c]) };
  });
  const glow = emitters(options, meshes), glowCount = glow.mesh.length;
  const sky = options.sky ?? [0, 0, 0], maxDistance = Math.fround(options.maxRayDistance);
  // Every ray that leaves a surface starts index.ts's shadow-ray offset off it, with minimum distance 0: the closest-hit
  // query then counts a front face through its origin as a hit at 0 (ORIGIN_FRONT in traverse.ts). It leaves along the
  // normal, except at a vertex on the probe that lies on faces (the probe's ray hit one at distance 0): there along the
  // probe's open side, the unit sum of the normals of the faces it lies on. A hit at a probe on an edge or corner is
  // then lit as the points approaching it along that sum are, which is what index.ts publishes there. Along the normal
  // instead, the facing at the origin decides where a face's extent ends at the probe. That matters at the two probes
  // on the rim of the room's opening, (−1, 0, 1) and (1, 2, 1), where the sun's reach on the faces beside them changes
  // with the side a point comes from: along the normal the sun is blocked at both, and the open side lights both.
  const bias = Math.min(maxDistance, 1) * 1e-6;
  const probes = grid.irradiance.length / 18, origins = probeOrigins(options, grid), active = settings.probes ?? activeProbes(grid);
  const irradiance = new Float64Array(probes * 18), lengths = new Float64Array(cap * probes * 18);
  const ray = new Float64Array(8), shadow = new Float64Array(8), normal = new Float64Array(3), basis = new Float64Array(6);
  const axes = new Float64Array([1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1]);
  const weight = new Float64Array(3), open = new Float64Array(3);
  let rays = 0, paths = 0, backfaces = 0, state = 0;
  const random = (): number => {
    state = (state + 0x9e3779b9) >>> 0;
    return mix(state) / 4294967296;
  };
  const scale = 1 / settings.samples, stride = probes * 18;
  for (let p = 0; p < probes; p++) {
    if (!active[p]) continue;
    ray[0] = origins[p * 3]; ray[1] = origins[p * 3 + 1]; ray[2] = origins[p * 3 + 2];
    primary.preparePrimary(meshes, ray);
    const onFaces = openSide(options, meshes, ray[0], ray[1], ray[2], open);
    for (let lobe = 0; lobe < 6; lobe++) {
      const ax = axes[lobe * 3], ay = axes[lobe * 3 + 1], az = axes[lobe * 3 + 2];
      for (let s = 0; s < settings.samples; s++) {
        state = mix(mix(settings.seed >>> 0) ^ mix(p * 6 + lobe) ^ mix(s + 0x51ed27));
        // Stratified cosine-weighted direction around the lobe's axis.
        tangents(axes, lobe * 3, basis);
        const u = ((s % strata) + random()) / strata, v = (Math.floor(s / strata) + random()) / strata;
        const r = Math.sqrt(u), phi = 2 * Math.PI * v, a = r * Math.cos(phi), b = r * Math.sin(phi), c = Math.sqrt(Math.max(0, 1 - u));
        ray[0] = origins[p * 3]; ray[1] = origins[p * 3 + 1]; ray[2] = origins[p * 3 + 2];
        ray[3] = a * basis[0] + b * basis[3] + c * ax;
        ray[4] = a * basis[1] + b * basis[4] + c * ay;
        ray[5] = a * basis[2] + b * basis[5] + c * az;
        ray[6] = maxDistance; ray[7] = 0;
        weight[0] = weight[1] = weight[2] = scale;
        paths++;
        for (let depth = 1; depth <= cap; depth++) {
          const at = (depth - 1) * stride + p * 18 + lobe * 3;
          const trace = depth === 1 ? primary : query;
          rays++;
          if (!trace.trace(meshes, ray, false)) {
            lengths[at] += weight[0] * sky[0]; lengths[at + 1] += weight[1] * sky[1]; lengths[at + 2] += weight[2] * sky[2];
            break;
          }
          const mesh = meshes[trace.mesh];
          if (!trace.front && !mesh.doubleSided) { backfaces++; break; }
          const k = trace.triangle * 3, n = mesh.normals, m = mesh.rotation, side = trace.front ? 1 : -1;
          normal[0] = side * (m[0] * n[k] + m[1] * n[k + 1] + m[2] * n[k + 2]);
          normal[1] = side * (m[3] * n[k] + m[4] * n[k + 1] + m[5] * n[k + 2]);
          normal[2] = side * (m[6] * n[k] + m[7] * n[k + 1] + m[8] * n[k + 2]);
          const distance = Math.max(trace.distance, 0);
          const x = ray[0] + ray[3] * distance, y = ray[1] + ray[4] * distance, z = ray[2] + ray[5] * distance;
          const albedo = mesh.albedo;
          if (depth === 1) {
            const emission = mesh.emission;
            lengths[at] += weight[0] * emission[0]; lengths[at + 1] += weight[1] * emission[1]; lengths[at + 2] += weight[2] * emission[2];
          }
          const survival = Math.max(albedo[0], albedo[1], albedo[2]);
          if (survival === 0) break;
          const offset = Math.max(bias, 1e-12 * Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
          const away = depth === 1 && distance === 0 && onFaces ? open : normal;
          const sx = x + offset * away[0], sy = y + offset * away[1], sz = z + offset * away[2];
          for (const light of lights) {
            const lx = light.toward[0], ly = light.toward[1], lz = light.toward[2];
            const cosine = normal[0] * lx + normal[1] * ly + normal[2] * lz;
            if (cosine <= 0) continue;
            shadow[0] = sx; shadow[1] = sy; shadow[2] = sz; shadow[3] = lx; shadow[4] = ly; shadow[5] = lz;
            shadow[6] = Infinity; shadow[7] = 0;
            rays++;
            if (query.trace(meshes, shadow, false)) continue;
            let response = 1;
            if (!lambert) {
              // V = −ray direction, V·H = √((1 + V·L) / 2).
              const vh = Math.sqrt(Math.min(1, Math.max(0, 0.5 - 0.5 * (ray[3] * lx + ray[4] * ly + ray[5] * lz))));
              response = (1 - DIELECTRIC_F0) * (1 - (1 - vh) ** 5);
            }
            const reflected = cosine * response / Math.PI;
            lengths[at] += weight[0] * light.radiance[0] * albedo[0] * reflected;
            lengths[at + 1] += weight[1] * light.radiance[1] * albedo[1] * reflected;
            lengths[at + 2] += weight[2] * light.radiance[2] * albedo[2] * reflected;
          }
          if (glowCount > 0 && depth < cap) {
            // A point drawn by area on the emissive triangles: its emission reaches x through albedo/π, cos at x, cos at
            // the point, 1/distance² and the total area over the one point.
            const pick = random() * glow.area;
            let t = 0;
            while (t < glowCount - 1 && glow.cumulative[t] < pick) t++;
            let e1 = random(), e2 = random();
            if (e1 + e2 > 1) { e1 = 1 - e1; e2 = 1 - e2; }
            const g = glow.triangles, o = t * 12;
            const wx = g[o] + e1 * g[o + 3] + e2 * g[o + 6] - sx, wy = g[o + 1] + e1 * g[o + 4] + e2 * g[o + 7] - sy;
            const wz = g[o + 2] + e1 * g[o + 5] + e2 * g[o + 8] - sz;
            const length = Math.sqrt(wx * wx + wy * wy + wz * wz);
            const dx = wx / length, dy = wy / length, dz = wz / length;
            const near = normal[0] * dx + normal[1] * dy + normal[2] * dz;
            const emitter = meshes[glow.mesh[t]];
            let far = -(g[o + 9] * dx + g[o + 10] * dy + g[o + 11] * dz);
            if (emitter.doubleSided) far = Math.abs(far);
            if (near > 0 && far > 0 && length > 2 * bias) {
              shadow[0] = sx; shadow[1] = sy; shadow[2] = sz; shadow[3] = dx; shadow[4] = dy; shadow[5] = dz;
              shadow[6] = length - bias; shadow[7] = 0;
              rays++;
              if (!query.trace(meshes, shadow, false)) {
                const transfer = near * far / (length * length) * glow.area / Math.PI, e = emitter.emission, next = at + stride;
                lengths[next] += weight[0] * albedo[0] * e[0] * transfer;
                lengths[next + 1] += weight[1] * albedo[1] * e[1] * transfer;
                lengths[next + 2] += weight[2] * albedo[2] * e[2] * transfer;
              }
            }
          }
          if (depth >= roulette) {
            if (random() >= survival) break;
            weight[0] *= albedo[0] / survival; weight[1] *= albedo[1] / survival; weight[2] *= albedo[2] / survival;
          } else {
            weight[0] *= albedo[0]; weight[1] *= albedo[1]; weight[2] *= albedo[2];
          }
          // Next direction, cosine-weighted about the normal: albedo/π × cos over the cosine density is the albedo.
          tangents(normal, 0, basis);
          const u2 = random(), phi2 = 2 * Math.PI * random(), r2 = Math.sqrt(u2);
          const a2 = r2 * Math.cos(phi2), b2 = r2 * Math.sin(phi2), c2 = Math.sqrt(Math.max(0, 1 - u2));
          ray[0] = sx; ray[1] = sy; ray[2] = sz;
          ray[3] = a2 * basis[0] + b2 * basis[3] + c2 * normal[0];
          ray[4] = a2 * basis[1] + b2 * basis[4] + c2 * normal[1];
          ray[5] = a2 * basis[2] + b2 * basis[5] + c2 * normal[2];
          ray[6] = maxDistance; ray[7] = 0;
        }
      }
    }
  }
  for (let d = 0; d < cap; d++) for (let i = 0; i < stride; i++) irradiance[i] += lengths[d * stride + i];
  return { irradiance, lengths, cap, rays, paths, backfaces };
}

/** How many walls of cornellRoom (x = ±1, y = 0 and 2, z = −1) a point lies on: 2 or 3 on an edge or corner. */
export function walls(x: number, y: number, z: number): number {
  return +(x === -1) + +(x === 1) + +(y === 0) + +(y === 2) + +(z === -1);
}

/** The sum of path lengths 1 … `last` of a reference: what a producer with last − 1 bounces approximates. */
export function upToLength(reference: Reference, last: number): Float64Array {
  const size = reference.irradiance.length, out = new Float64Array(size);
  for (let d = 0; d < Math.min(last, reference.cap); d++) for (let i = 0; i < size; i++) out[i] += reference.lengths[d * size + i];
  return out;
}

export interface Difference {
  /** Root mean square and largest absolute difference over active probes, lobes and channels, over `mean`. */
  readonly rms: number;
  readonly max: number;
  /** Σ(a − b) / Σ b over the same values. */
  readonly bias: number;
  /** Mean of b over the same values. */
  readonly mean: number;
}

/** How far field a is from field b over the active probes, relative to b's mean (or `mean` when given). */
export function difference(a: ArrayLike<number>, b: ArrayLike<number>, active: Uint8Array, mean?: number): Difference {
  let sum = 0, squares = 0, max = 0, signed = 0, count = 0;
  for (let p = 0; p < active.length; p++) {
    if (!active[p]) continue;
    for (let i = p * 18; i < p * 18 + 18; i++) {
      const d = a[i] - b[i];
      sum += b[i]; signed += d; squares += d * d; max = Math.max(max, Math.abs(d)); count++;
    }
  }
  const norm = mean ?? sum / count;
  return { rms: Math.sqrt(squares / count) / norm, max: max / norm, bias: signed / sum, mean: sum / count };
}

/** The mean of two fields. */
export function average(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = (a[i] + b[i]) / 2;
  return out;
}
