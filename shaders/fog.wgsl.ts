// Fog in the forward fragment shader (ARCHITECTURE §17), exponential squared: f = 1 − exp(−(ρ·d)²), the factor of
// three.js FogExp2 and Babylon.js FOGMODE_EXP2. Only the fog modules contain this text (shaders/forward.wgsl.ts,
// FORWARD_FOG_EDITS); src/render/fog.ts mirrors the arithmetic and test/render/fog.test.ts translates this text to
// JavaScript to compare the two. It reads the field the fog modules' frame block adds (FrameFogStruct).
//
// d is the view depth, which three.js uses (−mvPosition.z): eyeDepth (view.wgsl.ts), near / z under the infinite
// reverse-Z perspective and linear in z under the orthographic projection, read from the fragment's own position as the light clusters and the cascades read it, so it needs no varying and holds
// at every sample count and render scale (z is the pixel centre's, the viewport only moves x and y). The fog is mixed
// into linear scene-referred HDR, before exposure and tone mapping, as three.js's WebGPU renderer does.
export const FOG_WGSL: string = /* wgsl */ `
// Fog (ARCHITECTURE §17): the share of fog in front of this fragment, 1 − exp(−(density · view depth)²).
fn fogFactor(clip: vec4f) -> f32 {
  // The floor keeps the depth finite where an MSAA edge extrapolates z to 0 or below at the horizon: such a
  // fragment is fully fogged at any density above 0, and density 0 still gives 0, not 0 · ∞.
  let x = frame.fog.w * eyeDepth(max(clip.z, 1e-30));
  return 1.0 - exp(-(x * x));
}

// Fog over a premultiplied colour (rgb · alpha, alpha): the surface hides alpha of what lies behind it, and what it
// shows in its place is the fog colour in proportion f. Opaque fragments have alpha 1 (rgb goes to the fog colour);
// a blended one goes to fog colour × alpha, so over a background at its own depth the composite is the fogged
// composite, and at f = 1 the pixel is the fog colour exactly.
fn applyFog(c: vec4f, clip: vec4f) -> vec4f {
  let f = fogFactor(clip);
  return vec4f(c.rgb * (1.0 - f) + frame.fog.rgb * (c.a * f), c.a);
}
`;
