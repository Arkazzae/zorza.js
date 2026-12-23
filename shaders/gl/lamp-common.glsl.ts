// The GLSL twin of shaders/lamp-common.wgsl.ts.

export const LAMP_COMMON_GLSL: string = /* glsl */ `
vec4 lampData(uint i) { return uintBitsToFloat(texelFetch(lights, tableCoord(i), 0)); }

mat3 lampFrame(vec3 f, vec3 up) {
  vec3 r = cross(f, up);
  if (dot(r, r) < 1e-6) { r = cross(f, abs(f.x) > 0.7 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0)); }
  r = normalize(r);
  return mat3(r, cross(r, f), f);
}
`;
