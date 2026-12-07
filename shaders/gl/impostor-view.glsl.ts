// GLSL ES 3.0 twin of shaders/impostor-view.wgsl.ts: a baked impostor's view grid for the WebGL 2 impostor draw to
// include (nothing is bound: pure functions, after GLSL_HEADER). Function for function the same as the WGSL and as
// src/core/math/impostor-grid.ts, which says what each is for. hemi: a grid of kind 'hemisphere'.

export default /* glsl */ `
vec2 impostorEncode(vec3 d, bool hemi) {
  float s = abs(d.x) + abs(d.y) + abs(d.z);
  if (hemi) {
    vec2 p = vec2(d.x, d.z) / s;
    float l = abs(p.x) + abs(p.y);
    float k = (d.y < 0.0 && l > 0.0) ? 1.0 / l : 1.0;
    return vec2(p.x + p.y, p.x - p.y) * k * 0.5 + 0.5;
  }
  vec2 e = d.xy / s;
  if (d.z < 0.0) {
    vec2 sgn = vec2(e.x >= 0.0 ? 1.0 : -1.0, e.y >= 0.0 ? 1.0 : -1.0);
    e = (1.0 - abs(e.yx)) * sgn;
  }
  return e * 0.5 + 0.5;
}

vec3 impostorDecode(vec2 e, bool hemi) {
  float u = e.x * 2.0 - 1.0;
  float v = e.y * 2.0 - 1.0;
  if (hemi) {
    float x = (u + v) * 0.5;
    float z = (u - v) * 0.5;
    return normalize(vec3(x, 1.0 - abs(x) - abs(z), z));
  }
  float z = 1.0 - abs(u) - abs(v);
  float t = max(-z, 0.0);
  return normalize(vec3(u + (u >= 0.0 ? -t : t), v + (v >= 0.0 ? -t : t), z));
}

// Columns: the tile camera's right, up and the direction d it sees the model from.
mat3 impostorBasis(vec3 d) {
  vec3 worldUp = abs(d.y) > 0.999 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 right = normalize(cross(worldUp, d));
  return mat3(right, cross(d, right), d);
}

struct ImpostorTiles {
  ivec2 a;
  ivec2 b;
  ivec2 c;
  vec3 weights;
};

ImpostorTiles impostorTiles(vec3 d, int grid, bool hemi) {
  vec2 g = impostorEncode(d, hemi) * float(grid) - 0.5;
  ivec2 base = ivec2(floor(g));
  vec2 f = g - floor(g);
  ivec2 hi = ivec2(grid - 1);
  ImpostorTiles t;
  t.b = clamp(base + ivec2(1, 0), ivec2(0), hi);
  t.c = clamp(base + ivec2(0, 1), ivec2(0), hi);
  if (f.x + f.y < 1.0) {
    t.a = clamp(base, ivec2(0), hi);
    t.weights = vec3(1.0 - f.x - f.y, f.x, f.y);
  } else {
    t.a = clamp(base + ivec2(1, 1), ivec2(0), hi);
    t.weights = vec3(f.x + f.y - 1.0, 1.0 - f.y, 1.0 - f.x);
  }
  return t;
}

vec3 impostorTileUv(ivec2 tile, int grid, bool hemi, float radius, vec3 o, vec3 r) {
  vec3 d = impostorDecode((vec2(tile) + 0.5) / float(grid), hemi);
  float den = dot(r, d);
  if (abs(den) < 1.0e-12) return vec3(0.0);
  vec3 q = o + r * (-dot(o, d) / den);
  mat3 b = impostorBasis(d);
  return vec3(dot(q, b[0]) / radius * 0.5 + 0.5, 0.5 - dot(q, b[1]) / radius * 0.5, 1.0);
}

vec4 impostorHitPosition(ivec2 tile, int grid, bool hemi, float radius, float depth01, vec3 o, vec3 r) {
  vec3 d = impostorDecode((vec2(tile) + 0.5) / float(grid), hemi);
  float den = dot(r, d);
  if (abs(den) < 1.0e-12) return vec4(0.0);
  float z = (depth01 - 0.5) * 2.0 * radius;
  return vec4(o + r * ((z - dot(o, d)) / den), 1.0);
}

vec3 impostorParallaxUv(ivec2 tile, int grid, bool hemi, float radius, float depth01, vec3 o, vec3 r) {
  vec4 h = impostorHitPosition(tile, grid, hemi, radius, depth01, o, r);
  if (h.w == 0.0) return vec3(0.0);
  mat3 b = impostorBasis(impostorDecode((vec2(tile) + 0.5) / float(grid), hemi));
  return vec3(dot(h.xyz, b[0]) / radius * 0.5 + 0.5, 0.5 - dot(h.xyz, b[1]) / radius * 0.5, 1.0);
}

vec4 impostorBlend(vec4 a, vec4 b, vec4 c, vec3 w) {
  vec3 wc = w * vec3(a.a, b.a, c.a);
  float cov = wc.x + wc.y + wc.z;
  vec3 rgb = a.rgb * wc.x + b.rgb * wc.y + c.rgb * wc.z;
  return vec4(cov > 0.0 ? rgb / cov : vec3(0.0), cov);
}
` as string;
