// The GLSL twin of shaders/lamp-ies.wgsl.ts.

export const LAMP_IES_GLSL: { readonly declarations: string } = {
  declarations: /* glsl */ `
float lampCandela(uint table, uint i) {
  return lampData(table + (i >> 2u))[i & 3u];
}

float lampProfile(Light light, vec3 towards) {
  uint at = light.info.x >> 8u;
  vec4 h = lampData(at);
  if (h.w != 131072.0) { return 1.0; }
  vec4 data = lampData(at + 1u);
  vec3 p = towards * lampFrame(light.dir.xyz, data.xyz);
  uint table = uint(data.w);
  float v = acos(clamp(p.z, -1.0, 1.0)) * (360.0 / PI);
  uint v0 = min(uint(v), 359u);
  float t = v - float(v0);
  uint a = v0;
  uint b = v0;
  float s = 0.0;
  if (h.x > 1.0) {
    float turn = atan(-p.x, p.y) * (0.5 / PI);
    turn = fract(turn + 1.0) * 144.0;
    uint k = min(uint(turn), 143u);
    s = turn - float(k);
    a = k * 361u + v0;
    b = ((k + 1u) % 144u) * 361u + v0;
  }
  return mix(mix(lampCandela(table, a), lampCandela(table, a + 1u), t), mix(lampCandela(table, b), lampCandela(table, b + 1u), t), s);
}
`,
};
