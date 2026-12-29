import { editText } from '../edit-text.ts';
export const UNIT_IRRADIANCE_GRID = 31;

export function bindGlIrradianceGrid(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  const sampler = gl.getUniformLocation(program, 'irradianceGrid');
  if (sampler !== null) gl.uniform1i(sampler, UNIT_IRRADIANCE_GRID);
}

const GRID = /* glsl */`
uniform highp sampler2D irradianceGrid;

vec4 gridRecord(int i) {
  return texelFetch(irradianceGrid, ivec2(i & 255, i >> 8), 0);
}

ivec3 gridLobes(vec3 d) {
  return ivec3(0, 2, 4) + ivec3(lessThan(d, vec3(0)));
}

float gridVisibility(int base, vec3 delta, float inverseDistance) {
  float distance = length(delta);
  if (inverseDistance == 0.0 || distance < 1e-5) return 1.0;
  vec3 d = delta / distance;
  ivec3 axis = gridLobes(d);
  vec3 weights = d * d;
  float mean = dot(weights, vec3(gridRecord(base + axis.x).a, gridRecord(base + axis.y).a, gridRecord(base + axis.z).a));
  vec4 secondXY = gridRecord(base + 6);
  float second = dot(weights, vec3(secondXY[axis.x], secondXY[axis.y], gridRecord(base + 7)[axis.z - 4]));
  float excess = max(distance * inverseDistance - mean, 0.0);
  float variance = max(second - mean * mean, 1e-5);
  float visibility = variance / (variance + excess * excess);
  return visibility * visibility * visibility;
}

// WebGL 2 twin of irradiance-grid.wgsl.ts gridOffset.
vec3 gridOffset(float encoded) {
  float z = round(encoded / 65536.0);
  float rest = encoded - z * 65536.0;
  float y = round(rest / 256.0);
  return vec3(rest - y * 256.0, y, z) / 254.0;
}

// WebGL 2 twin of irradiance-grid.wgsl.ts gridDiffuse: E/π, and in alpha the share of the ambient it replaces.
vec4 gridDiffuse(vec3 p, vec3 n, vec3 ng) {
  vec3 lo = gridRecord(0).xyz;
  vec4 hi = gridRecord(3);
  vec4 inverseRecord = gridRecord(1);
  if (any(lessThan(p, lo - inverseRecord.w)) || any(greaterThan(p, hi.xyz + inverseRecord.w))) return vec4(0);
  vec4 info = gridRecord(2);
  ivec3 dims = ivec3(info.xyz);
  vec3 inverseSpacing = inverseRecord.xyz;
  float maxInverseSpacing = max(max(inverseSpacing.x, inverseSpacing.y), inverseSpacing.z);
  vec3 q = clamp((p - lo) * inverseSpacing, vec3(0), vec3(dims - 1));
  ivec3 cell = min(ivec3(q), dims - 2);
  vec3 t = q - vec3(cell);
  ivec3 axis = gridLobes(n);
  vec3 weights = n * n;
  vec3 result = vec3(0);
  float validWeight = 0.0;
  float absent = 0.0;
  for (int c = 0; c < 8; c++) {
    ivec3 corner = ivec3(c & 1, (c >> 1) & 1, c >> 2);
    ivec3 probe = cell + corner;
    vec3 w = mix(1.0 - t, t, notEqual(corner, ivec3(0)));
    int base = 4 + 8 * (probe.x + dims.x * (probe.y + dims.y * probe.z));
    // A probe inside geometry publishes zero moments: leave it out of the interpolation and of the weight floor.
    vec4 inside = gridRecord(base + 6);
    if (inside.x == 0.0 && inside.y == 0.0) { absent += w.x * w.y * w.z; continue; }
    // A moved probe sees the point from its own position; the trilinear weights stay those of the lattice.
    vec3 delta = p - lo - (vec3(probe) + gridOffset(gridRecord(base + 7).z)) / inverseSpacing;
    // Keep probes on the receiving side of the surface, with a continuous fade near the tangent plane.
    float front = smoothstep(-0.1, 0.0, -dot(ng, delta) * maxInverseSpacing);
    if (front == 0.0) continue;
    float visibility = gridVisibility(base, delta, info.w);
    vec3 rgb = gridRecord(base + axis.x).rgb * weights.x + gridRecord(base + axis.y).rgb * weights.y + gridRecord(base + axis.z).rgb * weights.z;
    float weight = w.x * w.y * w.z * visibility * front;
    result += rgb * weight;
    validWeight += weight;
  }
  float least = max(0.125 * (1.0 - absent), 1e-6);
  vec3 light = result / max(validWeight, least);
  if (hi.w == 0.0) return vec4(light, 0.0);
  vec3 outside = max(max(lo - p, p - hi.xyz), vec3(0.0));
  return vec4(light, min(1.0, validWeight / least)) * (1.0 - smoothstep(0.0, inverseRecord.w, max(outside.x, max(outside.y, outside.z))));
}
`;

/** WebGL 2 twin of irradiance-grid.wgsl.ts gridCell. */
function gridCell(): string {
  return editText(GRID, [
    ['vec4 gridDiffuse(', 'vec4 gridCellDiffuse(int start, ', 1],
    [/gridRecord\(([0-3])\)/g, 'gridRecord(start + $1)', 4],
    ['int base = 4 +', 'int base = start + 4 +', 1],
  ], 'irradiance grid set');
}

/** WebGL 2 twin of irradiance-grid.wgsl.ts gridSet. */
function gridSet(): string {
  return gridCell() + /* glsl */`
vec4 gridDiffuse(vec3 p, vec3 n, vec3 ng) {
  vec4 sum = vec4(0);
  float total = 0.0;
  float coverage = 0.0;
  int count = int(abs(gridRecord(0).w));
  for (int i = 0; i < count; i++) {
    vec4 entry = gridRecord(i);
    if (entry.y <= 0.0) continue;
    int start = int(entry.x);
    vec3 edge = min(p - gridRecord(start).xyz, gridRecord(start + 3).xyz - p);
    float dist = min(edge.x, min(edge.y, edge.z));
    if (dist <= 0.0) continue;
    float fade = smoothstep(0.0, entry.z, dist);
    float weight = fade * entry.y;
    sum += weight * gridCellDiffuse(start, p, n, ng);
    total += weight;
    coverage += fade;
  }
  if (total <= 0.0) return vec4(0);
  return (sum / total) * min(1.0, coverage);
}
`;
}

let probeBoxes = '';

/** The receiver of probe boxes (shaders/gl/probe-boxes.glsl.ts), which the scene loads with them. */
export function useProbeBoxesGlsl(receiver: string): void { probeBoxes = receiver; }

export function irradianceGridGlsl(text: string, kind: 'grid' | 'set' | 'boxes' = 'grid'): string {
  const branch = '  if (!lightmapped && frame.time.w == 0.0)';
  const ambient = 'indirectDiffuse = textureLod(ambientCube, N, 0.0).rgb;';
  const shade = 'vec3 shadeSurface(';
  return editText(text, [
    [shade, (kind === 'boxes' ? gridCell() + probeBoxes : kind === 'set' ? gridSet() : GRID) + shade, 1],
    [branch, `  vec4 gridLight = lightmapped && gridRecord(0).w >= 0.0 ? vec4(0) : gridDiffuse(P, N, s.ng);
  if (!lightmapped && frame.time.w == 0.0 && all(equal(gridLight.rgb, vec3(0))))`, 1],
    ['indirectDiffuse = lm;', 'indirectDiffuse = lm + gridLight.xyz;', 1],
    // Alpha is 0 unless the grid holds the sky, and x × (1 − 0) + y keeps the bits of x + y.
    [ambient, editText(ambient, [['.rgb;', '.rgb * (1.0 - gridLight.a) + gridLight.rgb;', 1]], 'irradiance ambient'), 1],
  ], 'irradiance grid');
}
