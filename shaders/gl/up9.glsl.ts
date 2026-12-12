// Shared bloom tent. Uses the caller's tap function and a single source level.
export const UP9_GLSL: string = /* glsl */ `
vec3 up9(vec2 uv, vec2 o) {
  vec2 one = vec2(1.0);
  vec3 s = tap(uv, one) * 4.0;
  s += (tap(uv + vec2(-o.x, 0.0), one) + tap(uv + vec2(o.x, 0.0), one)
      + tap(uv + vec2(0.0, -o.y), one) + tap(uv + vec2(0.0, o.y), one)) * 2.0;
  s += tap(uv - o, one) + tap(uv + o, one) + tap(uv + vec2(o.x, -o.y), one) + tap(uv + vec2(-o.x, o.y), one);
  return s * (1.0 / 16.0);
}
`;
