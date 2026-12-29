// WebGL 2 twin of ../reflection-probes.wgsl.ts.

import { editText } from '../edit-text.ts';
import { GLSL_HEADER } from './common.glsl.ts';
import { probeCellWalkGlsl } from './probe-cells.glsl.ts';

export const ROOM_DATA_UNIFORM = 'roomData';
export const ROOM_PROBES_UNIFORM = 'roomProbes';
/** Texels in a row of the table and record texture. */
export const ROOM_DATA_WIDTH = 1024;

const BODY = `    vec3 ray = vec3(dot(rowX.xyz, d), dot(rowY.xyz, d), dot(rowZ.xyz, d));
    vec3 safe = mix(ray, vec3(1e-6), lessThan(abs(ray), vec3(1e-6)));
    vec3 t3 = (extent.xyz * sign(safe) - local) / safe;
    vec3 hit = local + safe * min(t3.x, min(t3.y, t3.z)) - roomTexel(int(head.w) + payload).xyz;
    sum += share * roomSample(float(payload), hit, level);
`;

const FUNCTIONS = `
uniform highp sampler2D ${ROOM_DATA_UNIFORM};
uniform highp sampler2DArray ${ROOM_PROBES_UNIFORM};

vec4 roomTexel(int i) { return texelFetch(${ROOM_DATA_UNIFORM}, ivec2(i % ${ROOM_DATA_WIDTH}, i / ${ROOM_DATA_WIDTH}), 0); }

vec3 roomTexels(float layer, vec2 uv, float level) {
  float side = float(textureSize(${ROOM_PROBES_UNIFORM}, 0).x >> int(level));
  return textureLod(${ROOM_PROBES_UNIFORM}, vec3((uv * (side - 2.0) + 1.0) / side, layer), level).rgb;
}

vec3 roomSample(float layer, vec3 direction, float level) {
  vec3 n = direction / (abs(direction.x) + abs(direction.y) + abs(direction.z));
  vec2 fold = (1.0 - abs(n.zx)) * mix(vec2(-1.0), vec2(1.0), greaterThanEqual(n.xz, vec2(0.0)));
  vec2 uv = (n.y < 0.0 ? fold : n.xz) * 0.5 + 0.5;
  float below = floor(level);
  vec3 a = roomTexels(layer, uv, below);
  if (level == below) return a;
  return mix(a, roomTexels(layer, uv, below + 1.0), level - below);
}

vec3 roomRadiance(vec3 p, vec3 env, vec3 d, float rough) {
  vec4 head = roomTexel(0);
  float level = clamp(head.z + log2(max(rough, 1e-4)), 0.0, head.z);
  vec3 sum = vec3(0.0);
${probeCellWalkGlsl(i => `roomTexel(${i})`, BODY)}  return sum * (scale * head.y) + env * (1.0 - min(1.0, covered));
}
`;

const SAMPLE = /textureLod\(envCube, (\w+), ([^;]*?)\)\.rgb( \* frame\.exposure\.y)?/g;

/** `text`, a composed forward fragment text, reading its environment's specular samples through the probes. */
export function reflectionProbesGlsl(text: string): string {
  if (!text.includes('vec3 shadeSurface(Surface s) {') || !text.includes('textureLod(envCube')) return text;
  // The coat's and a custom environment's functions stand before shadeSurface, so ours go before the surface.
  return editText(text, [
    ['struct Surface {', `${FUNCTIONS}\nstruct Surface {`, 1],
    [SAMPLE, (_: string, direction: string, lod: string) => {
      const rough = lod === 'lod' ? 'roughness' : lod === 'maxMip' ? '1.0' : lod.split(' * maxMip')[0];
      return `roomRadiance(v_world, textureLod(envCube, ${direction}, ${lod}).rgb * frame.exposure.y, ${direction}, ${rough})`;
    }, [1, 4]],
    [/\(single \+ multiple\) \* frame\.exposure\.y/g, 'single + multiple', [0, 1]],
    [/if \(frame\.exposure\.y > 0\.0\) \{\n    vec3 R/g, '{\n    vec3 R', 1],
    [/if \(frame\.exposure\.y > 0\.0[^)]*\) \{\n    EnvironmentScatter metal/g, 'if (true) {\n    EnvironmentScatter metal', [0, 1]],
    [/if \(frame\.exposure\.y <= 0\.0[^)]*\) \{ return vec3\(0\.0\); \}/g, '', [0, 1]],
    ['!lightmapped && frame.time.w == 0.0', 'false && !lightmapped && frame.time.w == 0.0', 1],
    [/textureLod\(ambientCube, [^;]*?\)\.rgb/g, (sample: string) => `(frame.time.w != 0.0 ? ${sample} : vec3(0.0))`, [0, 2]],
  ], 'reflection probes');
}

export const REFLECTION_FILL_VERTEX_GLSL: string = `${GLSL_HEADER}
void main() {
  gl_Position = vec4(float((gl_VertexID << 1) & 2) * 2.0 - 1.0, float(gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const REFLECTION_FILL_FRAGMENT_GLSL: string = `${GLSL_HEADER}
uniform highp samplerCube sourceCube;
// The box's axes in world space, then the level's size and the cube's level to read.
uniform vec4 fill[4];
out vec4 fragColor;
vec3 fillDirection(vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0) uv = vec2(uv.x < 0.0 ? -uv.x : 2.0 - uv.x, 1.0 - uv.y);
  if (uv.y < 0.0 || uv.y > 1.0) uv = vec2(1.0 - uv.x, uv.y < 0.0 ? -uv.y : 2.0 - uv.y);
  vec2 f = uv * 2.0 - 1.0;
  vec3 d = vec3(f.x, 1.0 - abs(f.x) - abs(f.y), f.y);
  if (d.y < 0.0) d.xz = (1.0 - abs(d.zx)) * mix(vec2(-1.0), vec2(1.0), greaterThanEqual(d.xz, vec2(0.0)));
  vec3 world = normalize(fill[0].xyz * d.x + fill[1].xyz * d.y + fill[2].xyz * d.z);
  return world;
}
void main() {
  // Where the texel is coarser than the cube's, it averages fill[3].z x fill[3].z places inside itself.
  int taps = int(fill[3].z);
  vec3 sum = vec3(0.0);
  for (int j = 0; j < taps; j++) {
    for (int i = 0; i < taps; i++) {
      vec2 place = gl_FragCoord.xy + (vec2(float(i), float(j)) + 0.5) / float(taps) - 0.5;
      sum += textureLod(sourceCube, fillDirection((place - 1.0) / (fill[3].x - 2.0)), fill[3].y).rgb;
    }
  }
  fragColor = vec4(sum / float(taps * taps), 1.0);
}
`;
