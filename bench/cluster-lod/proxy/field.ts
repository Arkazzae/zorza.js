// The probe field of a GI bake, traced on src/gi/trace directly, for scenes the public solver refuses and for ray sets
// it does not offer.
//
// createDiffuseGi took at most 32,768 triangles in one scene, all meshes together, when this benchmark was written (it
// takes 262,144 now), so a dense mesh could not be the reference for its own proxy there, and its ray set is fixed: the same Fibonacci directions for every probe, turned
// about y by the probe's own angle. bakeField repeats the bake of src/gi/index.ts with no bounce generations (the
// default) line for line: the same DiffuseMesh, ProbeScene and ProbeRayQuery, the same lighting, probe placement and
// publishing arithmetic. With `turn` 0 it traces the solver's rays and gives its grid bit for bit, which
// test/cluster-lod/proxy-gate.test.ts checks against createDiffuseGi on a scene under the limit. Any other `turn`
// seeds one random rotation per probe, applied to the directions before the probe's own turn: a ray set of the same
// size and quality, so the difference between two turns is the solver's own sampling error.
import { DIELECTRIC_F0 } from '../../../src/core/shading-constants.ts';
import { DiffuseMesh, hypotInto } from '../../../src/gi/geometry.ts';
import type { DiffuseGiOptions } from '../../../src/gi/index.ts';
import { ProbeRayQuery, ProbeScene } from '../../../src/gi/trace/probe.ts';

// Constants of src/gi/index.ts.
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const MAX_RADIANCE = 3.402823466e38;
const MARGIN = 0.1, MOVE_STEPS = 254, MOVE_LIMIT = 114;

/** The published arrays of a grid, as DiffuseGiGrid holds them. */
export interface ProbeField {
  readonly size: readonly [number, number, number];
  /** 18 values per probe: six lobes (+X, −X, +Y, −Y, +Z, −Z) of linear RGB E/π. */
  readonly irradiance: Float32Array;
  /** 12 values per probe; a probe left inside geometry publishes zeros, and the receiver leaves it out. */
  readonly visibility: Float32Array;
  readonly offsets: Float32Array;
}

/** mulberry32, as in the cluster LOD fixtures. */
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

/** The solver's directions: a Fibonacci sphere. */
function directions(rays: number): Float64Array {
  const values = new Float64Array(rays * 3);
  for (let i = 0; i < rays; i++) {
    const y = 1 - 2 * (i + 0.5) / rays, radial = Math.sqrt(1 - y * y), angle = i * GOLDEN_ANGLE;
    values[i * 3] = radial * Math.cos(angle); values[i * 3 + 1] = y; values[i * 3 + 2] = radial * Math.sin(angle);
  }
  return values;
}

/**
 * Per probe, the directions of ray set `turn`: the solver's for 0, else turned by one uniformly random rotation per
 * probe (Shoemake's quaternion from three uniform numbers), seeded by `turn`.
 */
function rayDirections(rays: number, probes: number, turn: number): Float64Array[] {
  const base = directions(rays);
  if (turn === 0) return Array.from({ length: probes }, () => base);
  const random = seeded(0x7a11 + turn * 0x9e37);
  return Array.from({ length: probes }, () => {
    const u = random(), v = 2 * Math.PI * random(), w = 2 * Math.PI * random(), a = Math.sqrt(1 - u), b = Math.sqrt(u);
    const x = a * Math.sin(v), y = a * Math.cos(v), z = b * Math.sin(w), q = b * Math.cos(w);
    const m = [1 - 2 * (y * y + z * z), 2 * (x * y - z * q), 2 * (x * z + y * q),
      2 * (x * y + z * q), 1 - 2 * (x * x + z * z), 2 * (y * z - x * q),
      2 * (x * z - y * q), 2 * (y * z + x * q), 1 - 2 * (x * x + y * y)];
    const out = new Float64Array(rays * 3);
    for (let i = 0; i < rays * 3; i += 3) {
      const dx = base[i], dy = base[i + 1], dz = base[i + 2];
      out[i] = m[0] * dx + m[1] * dy + m[2] * dz;
      out[i + 1] = m[3] * dx + m[4] * dy + m[5] * dz;
      out[i + 2] = m[6] * dx + m[7] * dy + m[8] * dz;
    }
    return out;
  });
}

function probeCoordinates(min: number, max: number, count: number): Float64Array {
  const values = new Float64Array(count);
  values[0] = min;
  for (let i = 1; i < count - 1; i++) values[i] = min + i / (count - 1) * (max - min);
  values[count - 1] = max;
  return values;
}

interface Light { point: boolean; vector: number[]; color: number[]; intensity: number; range: number }

function light(input: DiffuseGiOptions['lights'][number]): Light {
  const color = input.color ?? [1, 1, 1];
  if (input.kind === 'point') {
    const p = input.position;
    return { point: true, vector: [p[0], p[1], p[2]], color: [color[0], color[1], color[2]], intensity: input.intensity, range: input.range ?? Infinity };
  }
  const d = input.direction, unit = Float64Array.of(d[0], d[1], d[2], 0);
  hypotInto(unit, 3);
  const length = unit[3];
  return { point: false, vector: [-d[0] / length, -d[1] / length, -d[2] / length], color: [color[0], color[1], color[2]], intensity: input.intensity, range: Infinity };
}

/**
 * The grid createDiffuseGi(source).bake() publishes, traced with ray set `turn` (0 for the solver's own). Takes any
 * number of triangles. Inputs are not validated beyond what DiffuseMesh checks: pass what the solver would accept.
 */
export function bakeField(source: DiffuseGiOptions, turn = 0): ProbeField {
  if ((source.bounces ?? 0) !== 0) throw new RangeError('bakeField repeats the bake without bounce generations only');
  const lower = source.bounds.min, upper = source.bounds.max;
  const min = [Math.fround(lower[0]), Math.fround(lower[1]), Math.fround(lower[2])];
  const max = [Math.fround(upper[0]), Math.fround(upper[1]), Math.fround(upper[2])];
  const size = [source.size[0], source.size[1], source.size[2]] as const, [nx, ny, nz] = size, probes = nx * ny * nz;
  const raysPerProbe = source.raysPerProbe ?? 64, maxRayDistance = Math.fround(source.maxRayDistance);
  const sky = source.sky ? [source.sky[0], source.sky[1], source.sky[2]] : [0, 0, 0];
  const meshes = source.meshes.map(mesh => new DiffuseMesh(mesh));
  const tracing = new ProbeScene(meshes, source.meshes);
  const lights = source.lights.map(light);
  const irradiance = new Float32Array(probes * 18), visibility = new Float32Array(probes * 12).fill(1), offsets = new Float32Array(probes * 3);
  const probeX = probeCoordinates(lower[0], upper[0], nx), probeY = probeCoordinates(lower[1], upper[1], ny);
  const probeZ = probeCoordinates(lower[2], upper[2], nz);
  const sets = rayDirections(raysPerProbe, probes, turn);
  const primary = new ProbeRayQuery(tracing, meshes.length), shadow = new ProbeRayQuery(tracing);
  const totals = new Float64Array(36), sample = new Float64Array(4);
  const bias = Math.min(maxRayDistance, 1) * 1e-6;
  const ray = new Float64Array(8), lightRay = new Float64Array(8);
  ray[6] = maxRayDistance;
  lightRay[7] = bias;
  const shift = new Float64Array(3), nearest = new Float64Array(4), target = new Float64Array(3);
  const inverseSpacing = min.map((lo, a) => Math.fround((size[a] - 1) / Math.fround(max[a] - lo)));
  const margin = MARGIN / Math.max(...inverseSpacing);
  let backfaces = 0;

  function bounce(): void {
    if (!primary.trace(meshes, ray, false)) {
      sample[0] = sky[0]; sample[1] = sky[1]; sample[2] = sky[2];
      sample[3] = 1;
      return;
    }
    sample[0] = sample[1] = sample[2] = 0;
    const distance = Math.max(primary.distance, 0), mesh = meshes[primary.mesh];
    sample[3] = distance / maxRayDistance;
    if (!primary.front && !mesh.doubleSided) {
      backfaces++;
      if (distance < nearest[0]) { nearest[0] = distance; nearest[1] = ray[3]; nearest[2] = ray[4]; nearest[3] = ray[5]; }
      return;
    }
    const k = primary.triangle * 3, n = mesh.normals, r = mesh.rotation, side = primary.front ? 1 : -1;
    const normalX = side * (r[0] * n[k] + r[1] * n[k + 1] + r[2] * n[k + 2]);
    const normalY = side * (r[3] * n[k] + r[4] * n[k + 1] + r[5] * n[k + 2]);
    const normalZ = side * (r[6] * n[k] + r[7] * n[k + 1] + r[8] * n[k + 2]);
    let x = ray[0] + ray[3] * distance, y = ray[1] + ray[4] * distance, z = ray[2] + ray[5] * distance;
    if (primary.rounded) {
      const shifted = primary.originOffset;
      x += shifted[0]; y += shifted[1]; z += shifted[2];
    }
    sample[0] = mesh.emission[0]; sample[1] = mesh.emission[1]; sample[2] = mesh.emission[2];
    if (mesh.albedo[0] === 0 && mesh.albedo[1] === 0 && mesh.albedo[2] === 0) return;
    const offset = Math.max(bias, 1e-12 * Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
    for (const light of lights) {
      if (light.intensity === 0) continue;
      let lx = light.vector[0], ly = light.vector[1], lz = light.vector[2], d = Infinity, attenuation = 1;
      if (light.point) {
        lx -= x; ly -= y; lz -= z;
        const d2 = lx * lx + ly * ly + lz * lz;
        d = Math.sqrt(d2);
        if (d <= bias || d >= light.range) continue;
        lx /= d; ly /= d; lz /= d;
        const stabilized = Math.max(d2, 1e-4);
        const ratio = stabilized / (light.range * light.range);
        const cutoff = Math.max(0, 1 - ratio * ratio);
        attenuation = cutoff * cutoff / stabilized;
      }
      const cosine = normalX * lx + normalY * ly + normalZ * lz;
      if (cosine <= 0) continue;
      lightRay[0] = x + offset * normalX; lightRay[1] = y + offset * normalY; lightRay[2] = z + offset * normalZ;
      lightRay[3] = lx; lightRay[4] = ly; lightRay[5] = lz; lightRay[6] = d - offset;
      if (shadow.trace(meshes, lightRay, true)) continue;
      const m = 1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 - 0.5 * (ray[3] * lx + ray[4] * ly + ray[5] * lz))));
      const m2 = m * m;
      const outgoing = light.intensity * cosine * attenuation * (1 - DIELECTRIC_F0) * (1 - m2 * m2 * m) / Math.PI;
      sample[0] += outgoing * light.color[0] * mesh.albedo[0];
      sample[1] += outgoing * light.color[1] * mesh.albedo[1];
      sample[2] += outgoing * light.color[2] * mesh.albedo[2];
    }
  }

  function origin(probe: number, offset: number): void {
    ray[0] = probeX[probe % nx] + offset * shift[0];
    ray[1] = probeY[Math.floor(probe / nx) % ny] + offset * shift[1];
    ray[2] = probeZ[Math.floor(probe / (nx * ny))] + offset * shift[2];
  }

  function place(): void {
    target[0] = target[1] = target[2] = 0;
    if (backfaces * 2 <= raysPerProbe) return;
    const reach = nearest[0] + margin;
    for (let a = 0; a < 3; a++) {
      const step = Math.round(nearest[1 + a] * reach * MOVE_STEPS * inverseSpacing[a]);
      if (step > MOVE_LIMIT || step < -MOVE_LIMIT) { target[0] = target[1] = target[2] = 0; return; }
      target[a] = step === 0 ? 0 : Math.fround(step / (MOVE_STEPS * inverseSpacing[a]));
    }
  }

  function trace(probe: number): void {
    primary.preparePrimary(meshes, ray);
    const phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase), rays = sets[probe];
    totals.fill(0);
    backfaces = 0;
    nearest[0] = Infinity;
    for (let i = 0; i < rays.length; i += 3) {
      ray[3] = cos * rays[i] - sin * rays[i + 2];
      ray[4] = rays[i + 1];
      ray[5] = sin * rays[i] + cos * rays[i + 2];
      bounce();
      const red = sample[0], green = sample[1], blue = sample[2], distance = sample[3];
      for (let axis = 0; axis < 3; axis++) {
        const direction = ray[3 + axis], weight = Math.abs(direction);
        const start = (axis * 2 + (direction >= 0 ? 0 : 1)) * 6;
        totals[start] += red * weight; totals[start + 1] += green * weight; totals[start + 2] += blue * weight;
        totals[start + 3] += distance * weight; totals[start + 4] += distance * distance * weight; totals[start + 5] += weight;
      }
    }
  }

  for (let probe = 0; probe < probes; probe++) {
    // A bake solves each probe once from its lattice point and, when most rays reach back faces, once more from
    // past its nearest back face: solve() in src/gi/index.ts on a probe with no earlier solve.
    shift[0] = shift[1] = shift[2] = 0;
    origin(probe, 0);
    trace(probe);
    place();
    if (target[0] !== 0 || target[1] !== 0 || target[2] !== 0) {
      shift[0] = target[0]; shift[1] = target[1]; shift[2] = target[2];
      origin(probe, 1);
      trace(probe);
    }
    const inside = backfaces * 2 > raysPerProbe ? 0 : 1;
    for (let a = 0; a < 3; a++) offsets[probe * 3 + a] = shift[a];
    for (let i = 0; i < 6; i++) {
      const o = i * 6, norm = 1 / totals[o + 5], color = probe * 18 + i * 3, distance = probe * 12 + i * 2;
      for (let c = 0; c < 3; c++) irradiance[color + c] = Math.min(MAX_RADIANCE, totals[o + c] * norm);
      visibility[distance] = totals[o + 3] * norm * inside;
      visibility[distance + 1] = totals[o + 4] * norm * inside;
    }
  }
  return { size, irradiance, visibility, offsets };
}

/** Whether the receiver reads a probe: a probe left inside geometry publishes zero moments (src/gi/lookup.ts). */
export function activeProbe(field: ProbeField, probe: number): boolean {
  return !(field.visibility[probe * 12 + 1] === 0 && field.visibility[probe * 12 + 3] === 0);
}

export interface FieldDifference {
  /** √(Σ (a − b)²) / √(Σ b²) over the 18 irradiance values of every probe active in the reference b. */
  readonly relativeRms: number;
  /**
   * The largest √(Σ (a − b)²) of one probe's 18 values, over the root mean square of a probe's √(Σ b²): the worst probe
   * against the field's typical probe, so a dark probe does not divide by its own near-zero light.
   */
  readonly worstProbe: number;
  readonly worstProbeIndex: number;
  /** Probes active in the reference, which both figures cover. */
  readonly activeProbes: number;
  /** Probes active in one field and not in the other, and probes whose offsets differ. */
  readonly activityChanged: number;
  readonly offsetChanged: number;
}

/**
 * Probes whose irradiance differs between two fields: with `without` the same scene less one mesh, traced with the same
 * rays, the probes that mesh changes. A ray that misses the mesh and whose shadow ray misses it gives the same bits
 * either way, so every other probe is equal.
 */
export function changedProbes(field: ProbeField, without: ProbeField): Uint8Array {
  const probes = field.irradiance.length / 18, mask = new Uint8Array(probes);
  for (let p = 0; p < probes; p++) {
    for (let k = p * 18; k < p * 18 + 18; k++) if (field.irradiance[k] !== without.irradiance[k]) { mask[p] = 1; break; }
  }
  return mask;
}

/** How far field a is from the reference b, over every probe or over the probes set in `mask`. */
export function fieldDifference(a: ProbeField, b: ProbeField, mask?: Uint8Array): FieldDifference {
  const probes = b.irradiance.length / 18;
  if (a.irradiance.length !== b.irradiance.length) throw new RangeError('Fields differ in probe count');
  let squares = 0, reference = 0, worst = 0, worstProbeIndex = -1, activeProbes = 0, activityChanged = 0, offsetChanged = 0;
  for (let p = 0; p < probes; p++) {
    if (mask && mask[p] === 0) continue;
    const active = activeProbe(b, p);
    if (active !== activeProbe(a, p)) activityChanged++;
    if (a.offsets[3 * p] !== b.offsets[3 * p] || a.offsets[3 * p + 1] !== b.offsets[3 * p + 1] || a.offsets[3 * p + 2] !== b.offsets[3 * p + 2]) offsetChanged++;
    if (!active) continue;
    activeProbes++;
    let own = 0;
    for (let k = p * 18; k < p * 18 + 18; k++) {
      const d = a.irradiance[k] - b.irradiance[k];
      own += d * d;
      reference += b.irradiance[k] * b.irradiance[k];
    }
    squares += own;
    if (own > worst) { worst = own; worstProbeIndex = p; }
  }
  const typical = Math.sqrt(reference / activeProbes);
  return {
    relativeRms: Math.sqrt(squares / reference), worstProbe: Math.sqrt(worst) / typical, worstProbeIndex, activeProbes, activityChanged, offsetChanged,
  };
}
