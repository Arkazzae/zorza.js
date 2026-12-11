import { fail } from '../core/assert.ts';
import { DIELECTRIC_F0, IRRADIANCE_GRID_MAX_PROBES as MAX_PROBES } from '../core/shading-constants.ts';
import { DiffuseMesh, DiffuseRayQuery, FLOAT32_LIMIT, hypotInto, vector } from './geometry.ts';
import type { DiffuseGi, DiffuseGiGrid, DiffuseGiLight, DiffuseGiOptions, DiffuseGiUpdate, DiffuseGiUpdateTarget, DiffuseGiVec3 } from './types.ts';
export type { DiffuseGi, DiffuseGiGrid, DiffuseGiLight, DiffuseGiMesh, DiffuseGiOptions, DiffuseGiUpdate, DiffuseGiUpdateTarget, DiffuseGiVec3 } from './types.ts';

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const MAX_TRIANGLES = 32_768, MAX_VERTICES = MAX_TRIANGLES * 3;
const MAX_MESHES = 64, MAX_LIGHTS = 32, MAX_RADIANCE = 3.402823466e38;
const WHITE: DiffuseGiVec3 = [1, 1, 1];

interface Light {
  point: boolean;
  readonly vector: [number, number, number];
  readonly color: [number, number, number];
  intensity: number;
  range: number;
}

// Scratch for a directional light's length. setLight runs per frame for a moving light, and writeLight checks with
// inline comparisons against FLOAT32_LIMIT: see geometry.ts for what boxes doubles.
const unit = new Float64Array(4);

function writeLight(target: Light, input: DiffuseGiLight): void {
  const intensity = input.intensity;
  if (!(intensity >= 0 && intensity < FLOAT32_LIMIT)) fail('GI light intensity must be finite and nonnegative');
  const color = input.color ?? WHITE;
  if (color.length !== 3) fail('GI light color must have three components');
  const red = color[0], green = color[1], blue = color[2];
  if (!(red >= 0 && red < FLOAT32_LIMIT && green >= 0 && green < FLOAT32_LIMIT && blue >= 0 && blue < FLOAT32_LIMIT)) {
    fail('GI light color contains an invalid component');
  }

  const point = input.kind === 'point';
  if (!point && input.kind !== 'directional') fail('GI light must be point or directional');
  const range = input.kind === 'point' ? (input.range ?? Infinity) : Infinity;
  if (input.kind === 'point' && input.range !== undefined && !(range > 0 && range < FLOAT32_LIMIT)) {
    fail('GI point-light range must be finite and positive');
  }
  const direction = input.kind === 'point' ? input.position : input.direction, label = point ? 'light position' : 'light direction';
  if (direction.length !== 3) fail(`GI ${label} must have three components`);
  let x = direction[0], y = direction[1], z = direction[2];
  if (!(x > -FLOAT32_LIMIT && x < FLOAT32_LIMIT && y > -FLOAT32_LIMIT && y < FLOAT32_LIMIT && z > -FLOAT32_LIMIT && z < FLOAT32_LIMIT)) {
    fail(`GI ${label} contains an invalid component`);
  }
  if (!point) {
    unit[0] = x; unit[1] = y; unit[2] = z;
    hypotInto(unit, 3);
    const length = unit[3];
    if (length === 0) fail('GI light direction must be nonzero');
    x = -x / length; y = -y / length; z = -z / length;
  }

  // Commit only after every input has been checked and copied to locals.
  target.point = point;
  target.intensity = intensity;
  target.range = range;
  target.vector[0] = x; target.vector[1] = y; target.vector[2] = z;
  target.color[0] = red; target.color[1] = green; target.color[2] = blue;
}

function checkMeshes(inputs: DiffuseGiOptions['meshes']): void {
  if (inputs.length > MAX_MESHES) fail('GI supports up to 64 bounce meshes');
  let triangles = 0, vertices = 0;
  for (const mesh of inputs) {
    const v = mesh.positions.length, i = mesh.indices.length;
    if (!Number.isSafeInteger(v) || !Number.isSafeInteger(i) || v < 9 || i < 3 || v % 3 || i % 3) {
      fail('GI mesh requires complete xyz vertices and indexed triangles');
    }
    triangles += i / 3; vertices += v / 3;
    if (triangles > MAX_TRIANGLES || vertices > MAX_VERTICES) fail('GI scene exceeds the bounded triangle or vertex count');
  }
}

function directions(rays: number): Float64Array {
  const values = new Float64Array(rays * 3);
  for (let i = 0; i < rays; i++) {
    const y = 1 - 2 * (i + 0.5) / rays, radial = Math.sqrt(1 - y * y), angle = i * GOLDEN_ANGLE;
    values[i * 3] = radial * Math.cos(angle); values[i * 3 + 1] = y; values[i * 3 + 2] = radial * Math.sin(angle);
  }
  return values;
}

/** One bounce of engine-free diffuse transport over a bounded rigid scene. */
export function createDiffuseGi(options: DiffuseGiOptions): DiffuseGi {
  const lower = vector(options.bounds.min, 'grid minimum'), upper = vector(options.bounds.max, 'grid maximum');
  const min = [Math.fround(lower[0]), Math.fround(lower[1]), Math.fround(lower[2])] as const;
  const max = [Math.fround(upper[0]), Math.fround(upper[1]), Math.fround(upper[2])] as const;
  const size = vector(options.size, 'grid size', 2, 32);
  if (!size.every(Number.isInteger) || min.some((lo, i) => {
    const inverse = Math.fround((size[i] - 1) / (max[i] - lo));
    return !(inverse > 0) || !Number.isFinite(inverse);
  })) fail('GI requires increasing float32 grid bounds and integral sizes of at least two');
  const [nx, ny, nz] = size, probes = nx * ny * nz, raysPerProbe = options.raysPerProbe ?? 64;
  if (probes > MAX_PROBES) fail(`GI supports up to ${MAX_PROBES} probes`);
  if (!Number.isInteger(raysPerProbe) || raysPerProbe < 16 || raysPerProbe > 1024) fail('GI rays per probe must be an integer from 16 to 1024');
  const maxRayDistance = Math.fround(options.maxRayDistance), inverseDistance = Math.fround(1 / maxRayDistance);
  if (!(inverseDistance > 0) || !Number.isFinite(inverseDistance)) fail('GI maximum ray distance must be finite and positive');
  checkMeshes(options.meshes);
  if (options.lights.length > MAX_LIGHTS) fail('GI supports up to 32 lights');
  const meshes = options.meshes.map(mesh => new DiffuseMesh(mesh));
  const lights = options.lights.map(input => {
    const light: Light = { point: false, vector: [0, 0, 0], color: [0, 0, 0], intensity: 0, range: Infinity };
    writeLight(light, input);
    return light;
  });
  const grid: DiffuseGiGrid = {
    bounds: { min, max }, size, irradiance: new Float32Array(probes * 18), visibility: new Float32Array(probes * 12).fill(1), maxRayDistance,
  };
  const extentX = max[0] - min[0], extentY = max[1] - min[1], extentZ = max[2] - min[2];
  const rays = directions(raysPerProbe);
  const primary = new DiffuseRayQuery(), shadow = new DiffuseRayQuery();
  const totals = new Float64Array(36);
  // Keep the RGB and normalized hit distance unboxed across the ray solve.
  const sample = new Float64Array(4);
  const bias = Math.min(maxRayDistance, 1) * 1e-6;
  // A probe layer often lies exactly on a face, such as a floor at the lower bound, and float32 bounds or poses can put
  // it a rounding error to either side. Within a skin of 1e-4 of the shortest probe spacing, a probe counts as lying on
  // the face's front side: that front stops the rays entering the face's back half-space, and rays leaving through its
  // back pass, instead of the face being skipped both ways and the probe seeing light from beyond it.
  const skin = Math.max(bias, 1e-4 * Math.min(extentX / (nx - 1), extentY / (ny - 1), extentZ / (nz - 1)));
  const ray = new Float64Array(9), lightRay = new Float64Array(9);
  ray[6] = maxRayDistance; ray[7] = -skin; ray[8] = skin;
  lightRay[7] = bias; lightRay[8] = -Infinity;
  let cursor = 0, remaining = probes, rayCount = 0;

  function bounce(): void {
    sample[0] = sample[1] = sample[2] = 0;
    rayCount++;
    if (!primary.trace(meshes, ray, false)) {
      sample[3] = 1;
      return;
    }
    // A front face hit just behind the origin lies within the skin; it is at the probe.
    const distance = Math.max(primary.distance, 0), mesh = meshes[primary.mesh];
    sample[3] = distance / maxRayDistance;
    if (!primary.front && !mesh.doubleSided) return;
    const k = primary.triangle * 3, n = mesh.normals, r = mesh.rotation, side = primary.front ? 1 : -1;
    const normalX = side * (r[0] * n[k] + r[1] * n[k + 1] + r[2] * n[k + 2]);
    const normalY = side * (r[3] * n[k] + r[4] * n[k + 1] + r[5] * n[k + 2]);
    const normalZ = side * (r[6] * n[k] + r[7] * n[k + 1] + r[8] * n[k + 2]);
    const x = ray[0] + ray[3] * distance, y = ray[1] + ray[4] * distance, z = ray[2] + ray[5] * distance;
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
      rayCount++;
      lightRay[0] = x + offset * normalX; lightRay[1] = y + offset * normalY; lightRay[2] = z + offset * normalZ;
      lightRay[3] = lx; lightRay[4] = ly; lightRay[5] = lz; lightRay[6] = d - offset;
      if (shadow.trace(meshes, lightRay, true)) continue;
      // The engine's dielectric diffuse lobe as the probe sees it (brdfTerms in shaders/pbr.wgsl.ts):
      // (1 − F0)(1 − (1 − V·H)⁵) albedo / π with V = −ray direction, where V·H = √((1 + V·L) / 2).
      const m = 1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 - 0.5 * (ray[3] * lx + ray[4] * ly + ray[5] * lz))));
      const m2 = m * m;
      const outgoing = light.intensity * cosine * attenuation * (1 - DIELECTRIC_F0) * (1 - m2 * m2 * m) / Math.PI;
      sample[0] += outgoing * light.color[0] * mesh.albedo[0];
      sample[1] += outgoing * light.color[1] * mesh.albedo[1];
      sample[2] += outgoing * light.color[2] * mesh.albedo[2];
    }
  }

  function solve(probe: number): void {
    ray[0] = min[0] + (probe % nx) / (nx - 1) * extentX;
    ray[1] = min[1] + (Math.floor(probe / nx) % ny) / (ny - 1) * extentY;
    ray[2] = min[2] + Math.floor(probe / (nx * ny)) / (nz - 1) * extentZ;
    const phase = probe * GOLDEN_ANGLE, cos = Math.cos(phase), sin = Math.sin(phase);
    totals.fill(0);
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
    // Normalizing by the finite quadrature's weight preserves constant incident radiance exactly.
    for (let i = 0; i < 6; i++) {
      const o = i * 6, norm = 1 / totals[o + 5], color = probe * 18 + i * 3, distance = probe * 12 + i * 2;
      for (let c = 0; c < 3; c++) grid.irradiance[color + c] = Math.min(MAX_RADIANCE, totals[o + c] * norm);
      grid.visibility[distance] = totals[o + 3] * norm;
      grid.visibility[distance + 1] = totals[o + 4] * norm;
    }
  }

  function update(maxProbes = 8, out?: DiffuseGiUpdateTarget): DiffuseGiUpdate {
    if (!Number.isInteger(maxProbes) || maxProbes < 0) fail('GI update budget must be a nonnegative integer');
    const start = cursor, count = Math.min(maxProbes, remaining, probes - cursor);
    rayCount = 0;
    for (let i = start; i < start + count; i++) solve(i);
    cursor = (start + count) % probes;
    remaining -= count;
    const complete = remaining === 0;
    if (out === undefined) return { start, count, complete, rays: rayCount };
    out.start = start; out.count = count; out.complete = complete; out.rays = rayCount;
    return out;
  }

  return {
    grid, raysPerProbe, get pendingProbes() { return remaining; },
    setMeshTransform(index, position, rotation) {
      if (!Number.isInteger(index) || index < 0 || index >= meshes.length) fail('GI mesh index is outside the scene');
      meshes[index].setTransform(position, rotation);
      // Keep the cursor moving so frequent invalidation does not starve probes later in the grid.
      remaining = probes;
    },
    setLight(index, light) {
      if (!Number.isInteger(index) || index < 0 || index >= lights.length) fail('GI light index is outside the scene');
      writeLight(lights[index], light);
      remaining = probes;
    },
    update,
    bake() {
      cursor = 0;
      remaining = probes;
      update(probes);
      return grid;
    },
  };
}
