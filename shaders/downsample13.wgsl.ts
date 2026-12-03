// Shared filter for the bloom and refraction downsample passes. Uses the caller's src texture and srcSampler.
export default /* wgsl */ `
fn lumaOf(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

fn tap(uv: vec2f, uvMax: vec2f) -> vec3f {
  return textureSampleLevel(src, srcSampler, min(uv, uvMax), 0.0).rgb;
}

// Five overlapping 2×2 boxes: the centre box (weight 1/2) and four corner boxes (1/8 each).
// With a tap spacing of one source texel the footprint is 6×6 texels.
fn down13(uv: vec2f, o: vec2f, uvMax: vec2f, karis: bool) -> vec3f {
  let a = tap(uv + vec2f(-2.0, -2.0) * o, uvMax);
  let b = tap(uv + vec2f( 0.0, -2.0) * o, uvMax);
  let c = tap(uv + vec2f( 2.0, -2.0) * o, uvMax);
  let d = tap(uv + vec2f(-2.0,  0.0) * o, uvMax);
  let e = tap(uv, uvMax);
  let f = tap(uv + vec2f( 2.0,  0.0) * o, uvMax);
  let g = tap(uv + vec2f(-2.0,  2.0) * o, uvMax);
  let h = tap(uv + vec2f( 0.0,  2.0) * o, uvMax);
  let i = tap(uv + vec2f( 2.0,  2.0) * o, uvMax);
  let j = tap(uv + vec2f(-1.0, -1.0) * o, uvMax);
  let k = tap(uv + vec2f( 1.0, -1.0) * o, uvMax);
  let l = tap(uv + vec2f(-1.0,  1.0) * o, uvMax);
  let m = tap(uv + vec2f( 1.0,  1.0) * o, uvMax);
  let b0 = (j + k + l + m) * 0.25;
  let b1 = (a + b + d + e) * 0.25;
  let b2 = (b + c + e + f) * 0.25;
  let b3 = (d + e + g + h) * 0.25;
  let b4 = (e + f + h + i) * 0.25;
  if (!karis) { return b0 * 0.5 + (b1 + b2 + b3 + b4) * 0.125; }
  let w0 = 0.5 / (1.0 + lumaOf(b0));
  let w1 = 0.125 / (1.0 + lumaOf(b1));
  let w2 = 0.125 / (1.0 + lumaOf(b2));
  let w3 = 0.125 / (1.0 + lumaOf(b3));
  let w4 = 0.125 / (1.0 + lumaOf(b4));
  return (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / (w0 + w1 + w2 + w3 + w4);
}
` as string;
