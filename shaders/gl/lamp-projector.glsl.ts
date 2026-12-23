// The GLSL twin of shaders/lamp-projector.wgsl.ts.

export const LAMP_PROJECTOR_GLSL: { readonly declarations: string } = {
  declarations: /* glsl */ `
vec3 lampPicture(Light light, vec3 towards) {
  uint at = light.info.x >> 8u;
  vec4 h = lampData(at);
  if (h.w != 262144.0) { return vec3(1.0); }
  vec4 data = lampData(at + 1u);
  uvec2 size = uvec2(lampData(at + 2u).xy);
  vec3 p = towards * lampFrame(light.dir.xyz, data.xyz);
  if (p.z <= 0.0) { return vec3(0.0); }
  vec2 uv = vec2(0.5) + vec2(p.x / h.x, -p.y / h.y) * (0.5 / p.z);
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) { return vec3(0.0); }
  vec2 q = clamp(uv * vec2(size) - 0.5, vec2(0.0), vec2(size - 1u));
  uvec2 c = uvec2(q);
  uvec2 n = min(c + 1u, size - 1u);
  vec2 t = q - vec2(c);
  uint off = uint(data.w);
  vec3 top = mix(lampData(off + c.y * size.x + c.x).rgb, lampData(off + c.y * size.x + n.x).rgb, t.x);
  vec3 bottom = mix(lampData(off + n.y * size.x + c.x).rgb, lampData(off + n.y * size.x + n.x).rgb, t.x);
  return mix(top, bottom, t.y);
}
`,
};
