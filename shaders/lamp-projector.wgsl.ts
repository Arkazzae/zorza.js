// Projected textures (src/lights/projector.ts): a spot light's radiance times a picture through its cone. The picture is
// linear RGB, one vec4 a texel, rows from the top, filtered bilinearly with the edge texels held; outside the picture
// and behind the light there is no light. Header numbers: tan of the half angle across the width and the height.

export const LAMP_PROJECTOR_WGSL: { readonly declarations: string } = {
  declarations: /* wgsl */ `
fn lampPicture(light: Light, towards: vec3f) -> vec3f {
  let at = light.info.x >> 8u;
  let h = lampData(at);
  if (h.w != 262144.0) { return vec3f(1.0); }
  let data = lampData(at + 1u);
  let size = vec2u(lampData(at + 2u).xy);
  let p = towards * lampFrame(light.dir.xyz, data.xyz);
  if (p.z <= 0.0) { return vec3f(0.0); }
  let uv = vec2f(0.5, 0.5) + vec2f(p.x / h.x, -p.y / h.y) * (0.5 / p.z);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec3f(0.0); }
  let q = clamp(uv * vec2f(size) - 0.5, vec2f(0.0), vec2f(size - 1u));
  let c = vec2u(q);
  let n = min(c + 1u, size - 1u);
  let t = q - vec2f(c);
  let off = u32(data.w);
  let top = mix(lampData(off + c.y * size.x + c.x).rgb, lampData(off + c.y * size.x + n.x).rgb, t.x);
  let bottom = mix(lampData(off + n.y * size.x + c.x).rgb, lampData(off + n.y * size.x + n.x).rgb, t.x);
  return mix(top, bottom, t.y);
}
`,
};
