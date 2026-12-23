// The shaped lights' shared forward text (src/lights/shapes.ts): the data behind the light slots, read as vec4s, and a
// shaped light's frame.

export const LAMP_COMMON_WGSL: string = /* wgsl */ `
// The shape data behind the light slots, one vec4 at a time (src/lights/shapes.ts).
fn lampData(i: u32) -> vec4f {
  let k = i >> 2u;
  switch (i & 3u) {
    case 0u: { return lights[k].posRange; }
    case 1u: { return lights[k].color; }
    case 2u: { return lights[k].dir; }
    default: { return bitcast<vec4f>(lights[k].info); }
  }
}

// The right and up axes of a shaped light that points along the unit vector f, from its up vector. A live direction may
// turn parallel to it: another axis then stands in.
fn lampFrame(f: vec3f, up: vec3f) -> mat3x3f {
  var r = cross(f, up);
  if (dot(r, r) < 1e-6) { r = cross(f, select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(f.x) > 0.7)); }
  r = normalize(r);
  return mat3x3f(r, cross(r, f), f);
}
`;

