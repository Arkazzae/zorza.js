import { editText } from './edit-text.ts';

const GRID = /* wgsl */`
fn gridLobes(d: vec3f) -> vec3u {
  return vec3u(0, 2, 4) + select(vec3u(0), vec3u(1), d < vec3f(0));
}

fn gridVisibility(base: u32, delta: vec3f, inverseDistance: f32) -> f32 {
  let distance = length(delta);
  if (inverseDistance == 0.0 || distance < 1e-5) { return 1.0; }
  let d = delta / distance;
  let axis = gridLobes(d);
  let weights = d * d;
  let mean = dot(weights, vec3f(probes[base + axis.x].a, probes[base + axis.y].a, probes[base + axis.z].a));
  let second = dot(weights, vec3f(
    probes[base + 6u][axis.x], probes[base + 6u][axis.y],
    probes[base + 7u][axis.z - 4u],
  ));
  let excess = max(distance * inverseDistance - mean, 0.0);
  let variance = max(second - mean * mean, 1e-5);
  let visibility = variance / (variance + excess * excess);
  return visibility * visibility * visibility;
}

// E/π, and in alpha the share of the ambient it replaces: 0 unless the grid holds the sky (hi.w 1). Such a grid
// reaches one probe spacing (inverseRecord.w) past its bounds, fading out to the ambient there, and replaces less of it
// where the weight floor dims its light, so the ambient fills exactly what the floor takes away.
fn gridDiffuse(p: vec3f, n: vec3f, ng: vec3f) -> vec4f {
  let lo = probes[0].xyz;
  let hi = probes[3];
  let inverseRecord = probes[1];
  if (any(p < lo - inverseRecord.w) || any(p > hi.xyz + inverseRecord.w)) { return vec4f(0); }
  let info = probes[2];
  let dims = vec3u(info.xyz);
  let inverseSpacing = inverseRecord.xyz;
  let maxInverseSpacing = max(max(inverseSpacing.x, inverseSpacing.y), inverseSpacing.z);
  let q = clamp((p - lo) * inverseSpacing, vec3f(0), vec3f(dims - vec3u(1)));
  let cell = min(vec3u(q), dims - vec3u(2));
  let t = q - vec3f(cell);
  let axis = gridLobes(n);
  let weights = n * n;
  var result = vec3f(0);
  var validWeight = 0.0;
  for (var c = 0u; c < 8u; c++) {
    let corner = vec3u(c & 1u, (c >> 1u) & 1u, c >> 2u);
    let probe = cell + corner;
    let w = select(vec3f(1) - t, t, corner != vec3u(0));
    let base = 4u + 8u * (probe.x + dims.x * (probe.y + dims.y * probe.z));
    let delta = p - lo - vec3f(probe) / inverseSpacing;
    // Keep probes on the receiving side of the surface, with a continuous fade near the tangent plane.
    let front = smoothstep(-0.1, 0.0, -dot(ng, delta) * maxInverseSpacing);
    if (front == 0.0) { continue; }
    let visibility = gridVisibility(base, delta, info.w);
    let rgb = probes[base + axis.x].rgb * weights.x + probes[base + axis.y].rgb * weights.y + probes[base + axis.z].rgb * weights.z;
    let weight = w.x * w.y * w.z * visibility * front;
    result += rgb * weight;
    validWeight += weight;
  }
  let light = result / max(validWeight, 0.125);
  if (hi.w == 0.0) { return vec4f(light, 0.0); }
  let outside = max(max(lo - p, p - hi.xyz), vec3f(0.0));
  return vec4f(light, min(1.0, validWeight * 8.0)) * (1.0 - smoothstep(0.0, inverseRecord.w, max(outside.x, max(outside.y, outside.z))));
}
`;

/** Reuse the single-grid receiver for each contributing grid, including its own visibility normalization. */
function gridSet(): string {
  const local = editText(GRID, [
    ['fn gridDiffuse(', 'fn gridCellDiffuse(start: u32, ', 1],
    [/probes\[([0-3])\]/g, 'probes[start + $1u]', 4],
    ['let base = 4u +', 'let base = start + 4u +', 1],
  ], 'irradiance grid set');
  return local + /* wgsl */`
fn gridDiffuse(p: vec3f, n: vec3f, ng: vec3f) -> vec4f {
  var sum = vec4f(0.0);
  var total = 0.0;
  var coverage = 0.0;
  let count = u32(probes[0].w);
  for (var i = 0u; i < count; i++) {
    let entry = probes[i];
    if (entry.y <= 0.0) { continue; }
    let start = u32(entry.x);
    let edge = min(p - probes[start].xyz, probes[start + 3u].xyz - p);
    let distance = min(edge.x, min(edge.y, edge.z));
    if (distance <= 0.0) { continue; }
    let fade = smoothstep(0.0, entry.z, distance);
    let weight = fade * entry.y;
    sum += weight * gridCellDiffuse(start, p, n, ng);
    total += weight;
    coverage += fade;
  }
  if (total <= 0.0) { return vec4f(0.0); }
  return (sum / total) * min(1.0, coverage);
}
`;
}

export function irradianceGridWgsl(text: string, multiple = false): string {
  const branch = '  if (!lightmapped && frame.time.w == 0.0)';
  const ambient = 'indirectDiffuse = textureSampleLevel(ambientCube, envSampler, N, 0.0).rgb;';
  return (multiple ? gridSet() : GRID) + editText(text, [
    [branch, `  var gridLight = vec4f(0.0);
  if (!lightmapped) { gridLight = gridDiffuse(P, N, s.ng); }
  if (!lightmapped && frame.time.w == 0.0 && all(gridLight.rgb == vec3f(0.0)))`, 1],
    // Alpha is 0 unless the grid holds the sky, and x × (1 − 0) + y keeps the bits of x + y.
    [ambient, editText(ambient, [['.rgb;', '.rgb * (1.0 - gridLight.a) + gridLight.rgb;', 1]], 'irradiance ambient'), 1],
  ], 'irradiance grid');
}
