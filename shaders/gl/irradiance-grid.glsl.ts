import { EngineError } from '../../src/core/assert.ts';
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

vec3 gridDiffuse(vec3 p, vec3 n, vec3 ng) {
  vec3 lo = gridRecord(0).xyz;
  if (any(lessThan(p, lo)) || any(greaterThan(p, gridRecord(3).xyz))) return vec3(0);
  vec4 info = gridRecord(2);
  ivec3 dims = ivec3(info.xyz);
  vec3 inverseSpacing = gridRecord(1).xyz;
  float maxInverseSpacing = max(max(inverseSpacing.x, inverseSpacing.y), inverseSpacing.z);
  vec3 q = clamp((p - lo) * inverseSpacing, vec3(0), vec3(dims - 1));
  ivec3 cell = min(ivec3(q), dims - 2);
  vec3 t = q - vec3(cell);
  ivec3 axis = gridLobes(n);
  vec3 weights = n * n;
  vec3 result = vec3(0);
  float validWeight = 0.0;
  for (int c = 0; c < 8; c++) {
    ivec3 corner = ivec3(c & 1, (c >> 1) & 1, c >> 2);
    ivec3 probe = cell + corner;
    vec3 w = mix(1.0 - t, t, notEqual(corner, ivec3(0)));
    int base = 4 + 8 * (probe.x + dims.x * (probe.y + dims.y * probe.z));
    vec3 delta = p - lo - vec3(probe) / inverseSpacing;
    // Keep probes on the receiving side of the surface, with a continuous fade near the tangent plane.
    float front = smoothstep(-0.1, 0.0, -dot(ng, delta) * maxInverseSpacing);
    if (front == 0.0) continue;
    float visibility = gridVisibility(base, delta, info.w);
    vec3 rgb = gridRecord(base + axis.x).rgb * weights.x + gridRecord(base + axis.y).rgb * weights.y + gridRecord(base + axis.z).rgb * weights.z;
    float weight = w.x * w.y * w.z * visibility * front;
    result += rgb * weight;
    validWeight += weight;
  }
  return result / max(validWeight, 0.125);
}
`;

export function irradianceGridGlsl(text: string): string {
  const branch = '  if (!lightmapped && frame.time.w == 0.0)';
  const ambient = 'indirectDiffuse = textureLod(ambientCube, N, 0.0).rgb;';
  const shade = 'vec3 shadeSurface(';
  if (!text.includes(branch) || !text.includes(ambient) || !text.includes(shade)) throw new EngineError('irradianceGrid: forward diffuse shader anchor missing');
  return text.replace(shade, GRID + shade)
    .replace(branch, `  vec3 gridLight = lightmapped ? vec3(0) : gridDiffuse(P, N, s.ng);
  if (!lightmapped && frame.time.w == 0.0 && all(equal(gridLight, vec3(0))))`)
    .replace(ambient, ambient.replace('.rgb;', '.rgb + gridLight;'));
}
