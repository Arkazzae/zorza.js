// The ambient pass (ARCHITECTURE §23, decision 2): makes one face of a scene's 16² ambient cube per render pass,
// each texel envIntensity × the environment's irradiance (E/π) at the texel's centre direction plus the hemisphere's
// E/π (decision 1). Drawn as a full-screen triangle into a face, with the face as the instance index.
//
// The direction of a texel before normalisation, major + sc·s + tc·t of its face (cubeDirection in
// src/render/environment.ts), is linear in the face coordinates and so in screen position: the vertex stage gives it
// at the triangle's corners and interpolation gives it exactly at every pixel centre. The face table below is made
// from FACE_BASIS, which test/render/ambient.test.ts checks against cubeDirection.

/** Per face (+X −X +Y −Y +Z −Z): the major axis, then the directions of sc and tc. */
export const FACE_BASIS: readonly (readonly [readonly number[], readonly number[], readonly number[]])[] = [
  [[1, 0, 0], [0, 0, -1], [0, -1, 0]],
  [[-1, 0, 0], [0, 0, 1], [0, -1, 0]],
  [[0, 1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, -1, 0], [1, 0, 0], [0, 0, -1]],
  [[0, 0, 1], [1, 0, 0], [0, -1, 0]],
  [[0, 0, -1], [-1, 0, 0], [0, -1, 0]],
];

const vec = (v: readonly number[]): string => `vec3f(${v.map((c) => c.toFixed(1)).join(', ')})`;
const table = (k: number): string => `array<vec3f, 6>(${FACE_BASIS.map((f) => vec(f[k])).join(', ')})`;

export const FACE_DIRECTION_WGSL: string = /* wgsl */ `fn faceDirection(face: u32, sc: f32, tc: f32) -> vec3f {
  var major = ${table(0)};
  var s = ${table(1)};
  var t = ${table(2)};
  return major[face] + sc * s[face] + tc * t[face];
}`;

/**
 * envIntensity × the environment's E/π and the hemisphere's E/π at unit direction d: three.js's HemisphereLight,
 * mix(ground, sky, ½·(d·up) + ½), with the colours already × intensity / π. In the subset test/render/wgsl-vector.ts
 * translates.
 */
export const AMBIENT_TEXEL_WGSL: string = /* wgsl */ `
fn ambientTexel(d: vec3f, env: vec3f, sky: vec4f, ground: vec4f, up: vec4f) -> vec3f {
  let w = 0.5 * dot(d, up.xyz) + 0.5;
  return env * sky.w + ground.xyz + (sky.xyz - ground.xyz) * w;
}
`;

export default /* wgsl */ `
struct AmbientParams {
  // rgb the sky colour × intensity / π; w envIntensity (0 when the environment is off)
  sky: vec4f,
  // rgb the ground colour × intensity / π
  ground: vec4f,
  // xyz the unit direction towards the sky
  up: vec4f,
}

@group(0) @binding(0) var<uniform> params: AmbientParams;
@group(0) @binding(1) var irradiance: texture_cube<f32>;
// Nearest: the irradiance cube has the ambient cube's size, so each texel reads exactly its own.
@group(0) @binding(2) var irradianceSampler: sampler;

struct AmbientOut {
  @builtin(position) position: vec4f,
  @location(0) dir: vec3f,
}

${FACE_DIRECTION_WGSL}
${AMBIENT_TEXEL_WGSL}
@vertex
fn vs_ambient(@builtin(vertex_index) i: u32, @builtin(instance_index) face: u32) -> AmbientOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: AmbientOut;
  o.position = vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  o.dir = faceDirection(face, p.x * 2.0 - 1.0, p.y * 2.0 - 1.0);
  return o;
}

@fragment
fn fs_ambient(in: AmbientOut) -> @location(0) vec4f {
  let d = normalize(in.dir);
  let env = textureSampleLevel(irradiance, irradianceSampler, d, 0.0).rgb;
  return vec4f(ambientTexel(d, env, params.sky, params.ground, params.up), 1.0);
}
` as string;
