// IES profiles (src/lights/ies.ts): the light's radiance times its profile in the direction towards the fragment. The
// table holds four values a vec4, 361 vertical angles (half a degree) for each horizontal one; header number x is how
// many horizontal ones there are, 1 or 144 (2.5 degrees, wrapping round).

export const LAMP_IES_WGSL: { readonly declarations: string } = {
  declarations: /* wgsl */ `
fn lampCandela(table: u32, i: u32) -> f32 {
  return lampData(table + (i >> 2u))[i & 3u];
}

fn lampProfile(light: Light, towards: vec3f) -> f32 {
  let at = light.info.x >> 8u;
  let h = lampData(at);
  if (h.w != 131072.0) { return 1.0; }
  let data = lampData(at + 1u);
  let p = towards * lampFrame(light.dir.xyz, data.xyz);
  let table = u32(data.w);
  let v = acos(clamp(p.z, -1.0, 1.0)) * (360.0 / PI);
  let v0 = min(u32(v), 359u);
  let t = v - f32(v0);
  var a = v0;
  var b = v0;
  var s = 0.0;
  if (h.x > 1.0) {
    var turn = atan2(-p.x, p.y) * (0.5 / PI);
    turn = fract(turn + 1.0) * 144.0;
    let k = min(u32(turn), 143u);
    s = turn - f32(k);
    a = k * 361u + v0;
    b = ((k + 1u) % 144u) * 361u + v0;
  }
  return mix(mix(lampCandela(table, a), lampCandela(table, a + 1u), t), mix(lampCandela(table, b), lampCandela(table, b + 1u), t), s);
}
`,
};
