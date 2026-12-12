// The same offset drives stock colour, ORM, emissive and normal maps. The height texture is linear.
// relief.xy: full displacement in UV units, .z: reference height, .w: fade-out distance in world units.
// tile: padded min/max UVs for a single atlas cell, or all zero for repeating surfaces.
export const parallax = /* wgsl */ `
fn reliefLimit(p: vec2f, tile: vec4f) -> vec2f {
  if (tile.z > tile.x && tile.w > tile.y) { return clamp(p, tile.xy, tile.zw); }
  return p;
}
fn adjustUv(u: UvHookIn) -> vec2f {
  let du = dpdx(u.uv);
  let dv = dpdy(u.uv);
  let size = textureDimensions(reliefHeight);
  let relief = u.params.relief;
  let tile = u.params.tile;
  let n = u.geometricNormal;
  let t = u.tangent.xyz;
  let b = cross(n, t) * u.tangent.w;
  let facing = dot(n, u.view);
  // A missing texture binds the neutral 1 × 1 white texel. Ignore collapsed UV charts and tangent frames.
  if ((size.x == 1u && size.y == 1u) || abs(du.x * dv.y - du.y * dv.x) < 1e-14
      || dot(t, t) < 0.99 || dot(relief.xy, relief.xy) == 0.0 || relief.w <= 0.0) { return u.uv; }
  let fade = smoothstep(0.03, 0.28, facing)
    * (1.0 - smoothstep(0.75 * relief.w, relief.w, length(u.eye - u.world)))
    * (1.0 - smoothstep(0.024, 0.11, max(length(du), length(dv))));
  if (fade <= 0.0) { return u.uv; }
  let ray = vec2f(dot(t, u.view), dot(b, u.view)) * relief.xy * (fade / max(0.32, facing));
  let start = u.uv + (1.0 - clamp(relief.z, 0.0, 1.0)) * ray;
  var pt = reliefLimit(start, tile);
  var gap = 1.0 - textureSampleGrad(reliefHeight, hookSampler, pt, du, dv).r;
  for (var i = 1; i <= 12; i++) {
    let depth = f32(i) / 12.0;
    let next = reliefLimit(start - depth * ray, tile);
    let d = 1.0 - depth - textureSampleGrad(reliefHeight, hookSampler, next, du, dv).r;
    if (d <= 0.0) { return mix(pt, next, clamp(gap / max(1e-6, gap - d), 0.0, 1.0)); }
    gap = d;
    pt = next;
  }
  return pt;
}
`;
