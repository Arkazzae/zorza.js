// downsample13.wgsl.ts.
export const DOWN13_GLSL: string = `
float lumaOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 tap(vec2 uv, vec2 uvMax) {
  return textureLod(src, min(uv, uvMax), 0.0).rgb;
}

// Five overlapping 2×2 boxes: the centre box (weight 1/2) and four corner boxes (1/8 each).
vec3 down13(vec2 uv, vec2 o, vec2 uvMax, bool karis) {
  vec3 a = tap(uv + vec2(-2.0, -2.0) * o, uvMax);
  vec3 b = tap(uv + vec2( 0.0, -2.0) * o, uvMax);
  vec3 c = tap(uv + vec2( 2.0, -2.0) * o, uvMax);
  vec3 d = tap(uv + vec2(-2.0,  0.0) * o, uvMax);
  vec3 e = tap(uv, uvMax);
  vec3 f = tap(uv + vec2( 2.0,  0.0) * o, uvMax);
  vec3 g = tap(uv + vec2(-2.0,  2.0) * o, uvMax);
  vec3 h = tap(uv + vec2( 0.0,  2.0) * o, uvMax);
  vec3 i = tap(uv + vec2( 2.0,  2.0) * o, uvMax);
  vec3 j = tap(uv + vec2(-1.0, -1.0) * o, uvMax);
  vec3 k = tap(uv + vec2( 1.0, -1.0) * o, uvMax);
  vec3 l = tap(uv + vec2(-1.0,  1.0) * o, uvMax);
  vec3 m = tap(uv + vec2( 1.0,  1.0) * o, uvMax);
  vec3 b0 = (j + k + l + m) * 0.25;
  vec3 b1 = (a + b + d + e) * 0.25;
  vec3 b2 = (b + c + e + f) * 0.25;
  vec3 b3 = (d + e + g + h) * 0.25;
  vec3 b4 = (e + f + h + i) * 0.25;
  if (!karis) { return b0 * 0.5 + (b1 + b2 + b3 + b4) * 0.125; }
  float w0 = 0.5 / (1.0 + lumaOf(b0));
  float w1 = 0.125 / (1.0 + lumaOf(b1));
  float w2 = 0.125 / (1.0 + lumaOf(b2));
  float w3 = 0.125 / (1.0 + lumaOf(b3));
  float w4 = 0.125 / (1.0 + lumaOf(b4));
  return (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / (w0 + w1 + w2 + w3 + w4);
}
`;
