// Diffuse probe updates on the ray queries. `trace` answers one ray of one probe job: the radiance the CPU producer
// (src/gi/producer.ts) would gather along it, or in a bounce generation the albedo times what the receiver reads from
// the field of the generation before. `reduce` sums the rays of a job into its six lobes.

import { pathTransportWgsl } from './path-transport.wgsl.ts';
import { PATH_WORKGROUP, PROBE_FIELD_FLOATS, PROBE_RESULT_VECTORS, PathProbeStruct } from '../src/gi/path/probe-records.ts';

// A probe's direction set is the shared one turned about y by the probe's own angle.
const DIRECTIONS = /* wgsl */ `
${PathProbeStruct.wgsl}
struct ProbeJob {
  origin: vec4f,
  // cos and sin of the probe's turn.
  turn: vec4f,
}
@group(2) @binding(0) var<uniform> run: PathProbe;
@group(2) @binding(1) var<storage, read> jobs: array<ProbeJob>;
@group(2) @binding(2) var<storage, read> directions: array<vec4f>;

fn probeDirection(job: u32, ray: u32) -> vec3f {
  let d = directions[ray].xyz;
  let turn = jobs[job].turn;
  return vec3f(turn.x * d.x - turn.y * d.z, d.y, turn.y * d.x + turn.x * d.z);
}
`;

// gridDiffuse and gridVisibility of the receiver (src/gi/lookup.ts, GridLookup.sample) over a storage field.
const LOOKUP = /* wgsl */ `
@group(2) @binding(4) var<storage, read> field: array<f32>;

fn probeLookup(p: vec3f, n: vec3f) -> vec3f {
  let lo = run.lo;
  let hi = run.hi;
  let inverse = run.inverse;
  let dims = vec3i(run.dims);
  let reach = run.reach;
  if (any(p < lo - reach) || any(p > hi + reach)) { return vec3f(0.0); }
  let q = clamp((p - lo) * inverse, vec3f(0.0), vec3f(dims - 1));
  let cell = min(vec3i(floor(q)), dims - 2);
  let t = q - vec3f(cell);
  let axes = vec3u(select(0u, 1u, n.x < 0.0), select(2u, 3u, n.y < 0.0), select(4u, 5u, n.z < 0.0));
  let w2 = n * n;
  let maxInverse = max(max(inverse.x, inverse.y), inverse.z);
  var sum = vec3f(0.0);
  var valid = 0.0;
  var absent = 0.0;
  for (var c = 0; c < 8; c += 1) {
    let corner = vec3i(c & 1, (c >> 1) & 1, c >> 2);
    let blend = select(1.0 - t, t, corner == vec3i(1));
    let w = blend.x * blend.y * blend.z;
    let i = cell + corner;
    let base = u32(i.x + dims.x * (i.y + dims.y * i.z)) * ${PROBE_FIELD_FLOATS}u;
    if (field[base + 19u] == 0.0 && field[base + 21u] == 0.0) {
      absent += w;
      continue;
    }
    let offset = vec3f(field[base + 30u], field[base + 31u], field[base + 32u]);
    let at = vec3f(i) + round(offset * 254.0 * inverse) / 254.0;
    let d = p - lo - at / inverse;
    let edge = clamp((-dot(n, d) * maxInverse + 0.1) / 0.1, 0.0, 1.0);
    let front = edge * edge * (3.0 - 2.0 * edge);
    if (front == 0.0) { continue; }
    var visibility = 1.0;
    let distance = length(d);
    if (distance >= 1e-5) {
      let u = d / distance;
      let x = base + 18u + select(0u, 2u, u.x < 0.0);
      let y = base + 18u + select(4u, 6u, u.y < 0.0);
      let z = base + 18u + select(8u, 10u, u.z < 0.0);
      let u2 = u * u;
      let mean = u2.x * field[x] + u2.y * field[y] + u2.z * field[z];
      let second = u2.x * field[x + 1u] + u2.y * field[y + 1u] + u2.z * field[z + 1u];
      let excess = max(distance * run.inverseDistance - mean, 0.0);
      let variance = max(second - mean * mean, 1e-5);
      let ratio = variance / (variance + excess * excess);
      visibility = ratio * ratio * ratio;
    }
    let weight = w * visibility * front;
    for (var axis = 0; axis < 3; axis += 1) {
      let lobe = base + axes[axis] * 3u;
      sum += vec3f(field[lobe], field[lobe + 1u], field[lobe + 2u]) * w2[axis] * weight;
    }
    valid += weight;
  }
  var result = sum / max(valid, max(0.125 * (1.0 - absent), 1e-6));
  if (reach > 0.0) {
    let past = max(lo - p, p - hi);
    let outside = max(max(past.x, past.y), max(past.z, 0.0));
    let f = min(outside / reach, 1.0);
    result *= 1.0 - f * f * (3.0 - 2.0 * f);
  }
  return result;
}
`;

/**
 * The `trace` kernel. Bindings from group 2: run, jobs, directions, samples (binding 3) and the source field (4).
 * A sample's w is the hit distance over the maximum (1 for a miss), or −1 minus it for the back of a single-sided mesh.
 */
export function pathProbeTraceWgsl(): string {
  return pathTransportWgsl() + DIRECTIONS + LOOKUP + /* wgsl */ `
@group(2) @binding(3) var<storage, read_write> samples: array<vec4f>;

@compute @workgroup_size(${PATH_WORKGROUP})
fn trace(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  if (index >= run.jobs * run.rays) { return; }
  let job = index / run.rays;
  let origin = jobs[job].origin.xyz;
  let direction = probeDirection(job, index % run.rays);
  let hit = rayClosest(Ray(origin, 0.0, direction, run.maxRayDistance), true);
  if (hit.instance < 0) {
    // The sky is direct light: generation 0 holds it, and a gather adds nothing for a ray that leaves.
    samples[index] = vec4f(select(vec3f(0.0), pathSky(direction), run.generation == 0u), 1.0);
    return;
  }
  let distance = max(hit.distance, 0.0);
  let along = distance * run.inverseDistance;
  let surface = pathSurface(origin, direction, hit);
  if (!surface.lit) {
    samples[index] = vec4f(0.0, 0.0, 0.0, -1.0 - along);
    return;
  }
  let material = pathMaterials[surface.mesh];
  let reflects = any(material.albedo != vec3f(0.0));
  var radiance = vec3f(0.0);
  if (run.generation == 0u) {
    radiance = material.emission;
    if (reflects) {
      let lifted = pathLift(surface.position, surface.normal, direction, distance);
      radiance += material.albedo * pathDirect(lifted, surface.normal, -direction);
    }
  } else if (reflects) {
    radiance = material.albedo * probeLookup(surface.position + surface.normal * run.lift, surface.normal);
  }
  samples[index] = vec4f(radiance, along);
}
`;
}

/**
 * The `reduce` kernel. Bindings from group 2: run, jobs, directions, samples (binding 3, read) and results (4). A job
 * gets two vectors per lobe, (r, g, b, weight) and (distance, distance², 0, 0), then (back faces, nearest back face's
 * distance, 0, 0) and that ray's direction.
 */
export function pathProbeReduceWgsl(): string {
  return DIRECTIONS + /* wgsl */ `
@group(2) @binding(3) var<storage, read> samples: array<vec4f>;
@group(2) @binding(4) var<storage, read_write> results: array<vec4f>;

// The six lobes are spelled out. With a dynamically indexed array of them in a function variable, the two X lobes
// came out nearly equal on an NVIDIA Vulkan driver, each near the sum of both (examples/gi-probe-check compares them).
@compute @workgroup_size(${PATH_WORKGROUP})
fn reduce(@builtin(global_invocation_id) id: vec3u) {
  let job = id.x;
  if (job >= run.jobs) { return; }
  // (r, g, b, weight) of +X, −X, +Y, −Y, +Z, −Z, and (distance, distance²) of both signs of an axis.
  var px = vec4f(0.0); var nx = vec4f(0.0); var py = vec4f(0.0); var ny = vec4f(0.0); var pz = vec4f(0.0); var nz = vec4f(0.0);
  var mx = vec4f(0.0); var my = vec4f(0.0); var mz = vec4f(0.0);
  var backfaces = 0.0;
  var nearest = 3.4e38;
  var towards = vec3f(0.0);
  for (var ray = 0u; ray < run.rays; ray += 1u) {
    let value = samples[job * run.rays + ray];
    let direction = probeDirection(job, ray);
    let back = value.w < 0.0;
    let along = select(value.w, -1.0 - value.w, back);
    if (back) {
      backfaces += 1.0;
      let distance = along * run.maxRayDistance;
      if (distance < nearest) {
        nearest = distance;
        towards = direction;
      }
    }
    let plus = max(direction, vec3f(0.0));
    let minus = max(-direction, vec3f(0.0));
    let light = vec4f(value.rgb, 1.0);
    let depth = vec2f(along, along * along);
    px += light * plus.x;
    nx += light * minus.x;
    py += light * plus.y;
    ny += light * minus.y;
    pz += light * plus.z;
    nz += light * minus.z;
    mx += vec4f(depth * plus.x, depth * minus.x);
    my += vec4f(depth * plus.y, depth * minus.y);
    mz += vec4f(depth * plus.z, depth * minus.z);
  }
  let base = job * ${PROBE_RESULT_VECTORS}u;
  results[base] = px;
  results[base + 1u] = vec4f(mx.xy, 0.0, 0.0);
  results[base + 2u] = nx;
  results[base + 3u] = vec4f(mx.zw, 0.0, 0.0);
  results[base + 4u] = py;
  results[base + 5u] = vec4f(my.xy, 0.0, 0.0);
  results[base + 6u] = ny;
  results[base + 7u] = vec4f(my.zw, 0.0, 0.0);
  results[base + 8u] = pz;
  results[base + 9u] = vec4f(mz.xy, 0.0, 0.0);
  results[base + 10u] = nz;
  results[base + 11u] = vec4f(mz.zw, 0.0, 0.0);
  results[base + 12u] = vec4f(backfaces, nearest, 0.0, 0.0);
  results[base + 13u] = vec4f(towards, 0.0);
}
`;
}
