// The camera's projection as the shaders read it (src/scene/camera.ts): reverse-Z, perspective with an
// infinite far plane or orthographic between near and far. Both come from frame.proj, so the frame block
// needs no flag: proj[3][3] is 1 only under the orthographic projection, where w stays 1. Under perspective
// both functions give what the shaders computed before the orthographic projection existed, bit for bit.
// Included by the forward modules (common.wgsl.ts) and the particle modules; test/render/fog.test.ts
// translates eyeDepth with the fog functions.
export const VIEW_WGSL: string = /* wgsl */ `
// View depth (distance along the view axis) of a reverse-Z depth z: near / z under perspective,
// far − z · (far − near) under the orthographic projection.
fn eyeDepth(z: f32) -> f32 {
  return (frame.proj[3][2] - z * frame.proj[3][3]) / (frame.proj[2][2] - z * frame.proj[2][3]);
}

// Unit vector from world point P towards the viewer: towards the camera position under perspective, the
// view axis reversed under the orthographic projection, where every view ray is parallel.
fn viewDirection(P: vec3f) -> vec3f {
  if (frame.proj[3][3] != 0.0) { return vec3f(frame.view[0][2], frame.view[1][2], frame.view[2][2]); }
  return normalize(frame.camera.xyz - P);
}
`;
