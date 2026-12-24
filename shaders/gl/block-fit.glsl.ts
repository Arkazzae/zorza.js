// The GLSL ES 3.00 twin of shaders/block-fit.wgsl.ts, which explains it: a fragment shader that writes one 4 × 4 block
// into one RGBA32UI texel. WebGL 2 has no compute and no views of a texture in another format, so an sRGB picture's
// bytes are found again from the linear values it samples as.
//
// The format's module adds weightOf and blend, declared here, and main.

/** One triangle over the target. */
export const BLOCK_VERTEX_GLSL: string = `#version 300 es
void main() {
  gl_Position = vec4(float((gl_VertexID << 1) & 2) * 2.0 - 1.0, float(gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0);
}
`;

export default /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D source;
uniform int level;
// The first row of blocks of this draw.
uniform int first;
// The level's texels across and down, and 1 for an sRGB texture.
uniform ivec3 shape;
out uvec4 result;

const float ALPHA_WEIGHT = 2.0;
const float WORST = 1e30;

vec4 px[16];
vec4 lineLo, lineHi;
mat4 spread;
vec4 fitLo, fitHi;
uvec2 chosen;
uint words[4];
uint cursor;

float weightOf(float k, float m);
vec4 blend(vec4 a, vec4 b, float w);

vec4 pick(vec4 a, vec4 b, bvec4 second) { return mix(a, b, second); }

void gather(ivec2 block) {
  ivec2 held = min(ivec2(4), shape.xy - block * 4);
  for (int i = 0; i < 16; i++) {
    ivec2 at = block * 4 + ivec2(i & 3, i >> 2) % held;
    vec4 v = texelFetch(source, at, level);
    if (shape.z == 1) {
      vec3 encoded = 1.055 * pow(max(v.rgb, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
      v.rgb = mix(encoded, v.rgb * 12.92, lessThanEqual(v.rgb, vec3(0.0031308)));
    }
    px[i] = round(v * 255.0);
  }
}

uint indexAt(uvec2 ids, int i) {
  return ((i < 8 ? ids.x : ids.y) >> uint((i & 7) * 4)) & 15u;
}

void principal(vec4 mask) {
  vec4 mean = vec4(0.0);
  for (int i = 0; i < 16; i++) mean += px[i];
  mean = mean * mask / 16.0;
  vec4 c0 = vec4(0.0), c1 = vec4(0.0), c2 = vec4(0.0), c3 = vec4(0.0);
  for (int i = 0; i < 16; i++) {
    vec4 d = px[i] * mask - mean;
    c0 += d.x * d;
    c1 += d.y * d;
    c2 += d.z * d;
    c3 += d.w * d;
  }
  spread = mat4(c0, c1, c2, c3);
  vec4 axis = c0;
  float most = dot(c0, c0), n = dot(c1, c1);
  if (n > most) { most = n; axis = c1; }
  n = dot(c2, c2);
  if (n > most) { most = n; axis = c2; }
  n = dot(c3, c3);
  if (n > most) { most = n; axis = c3; }
  if (most < 1e-6) { lineLo = mean; lineHi = mean; return; }
  axis /= sqrt(most);
  for (int k = 0; k < 8; k++) {
    vec4 next = spread * axis;
    n = dot(next, next);
    if (n < 1e-12) break;
    axis = next / sqrt(n);
  }
  float near = WORST, far = -WORST;
  for (int i = 0; i < 16; i++) {
    float t = dot(px[i] * mask - mean, axis);
    near = min(near, t);
    far = max(far, t);
  }
  lineLo = clamp(mean + near * axis, 0.0, 255.0);
  lineHi = clamp(mean + far * axis, 0.0, 255.0);
}

bool refit(uvec2 ids, float m) {
  float aa = 0.0, ab = 0.0, bb = 0.0;
  vec4 ax = vec4(0.0), bx = vec4(0.0);
  for (int i = 0; i < 16; i++) {
    float b = weightOf(float(indexAt(ids, i)), m) / 64.0, a = 1.0 - b;
    aa += a * a;
    ab += a * b;
    bb += b * b;
    ax += a * px[i];
    bx += b * px[i];
  }
  float det = aa * bb - ab * ab;
  if (abs(det) < 1e-4) return false;
  fitLo = clamp((bb * ax - ab * bx) / det, 0.0, 255.0);
  fitHi = clamp((aa * bx - ab * ax) / det, 0.0, 255.0);
  return true;
}

float assign(vec4 a, vec4 b, float m, vec4 count) {
  vec4 d = (b - a) * min(count, vec4(1.0));
  float scale = m / max(dot(d, d), 1e-6), total = 0.0;
  chosen = uvec2(0u);
  for (int i = 0; i < 16; i++) {
    float near = clamp(round(dot(px[i] - a, d) * scale), 0.0, m), best = near, least = WORST;
    for (int s = -1; s <= 1; s++) {
      float k = near + float(s);
      if (k < 0.0 || k > m) continue;
      vec4 e = blend(a, b, weightOf(k, m)) - px[i];
      float err = dot(e * e, count);
      if (err < least) { least = err; best = k; }
    }
    uint bits = uint(best) << uint((i & 7) * 4);
    if (i < 8) chosen.x |= bits; else chosen.y |= bits;
    total += least;
  }
  return total;
}

int apartChannel() {
  vec3 v = vec3(spread[0].x, spread[1].y, spread[2].z);
  vec3 covary = vec3(spread[1].z, spread[0].z, spread[0].y);
  vec3 a = v.yxx, b = v.zzy;
  vec3 left = (a + b) * 0.5 - sqrt((a - b) * (a - b) * 0.25 + covary * covary);
  if (left.x <= left.y && left.x <= left.z) return 0;
  return left.y <= left.z ? 1 : 2;
}

void put(uint value, uint bits) {
  uint w = cursor >> 5u, s = cursor & 31u;
  words[w] |= value << s;
  if (s + bits > 32u) words[w + 1u] |= value >> (32u - s);
  cursor += bits;
}

void begin() {
  words = uint[4](0u, 0u, 0u, 0u);
  cursor = 0u;
}

void store() {
  result = uvec4(words[0], words[1], words[2], words[3]);
}
` as string;
