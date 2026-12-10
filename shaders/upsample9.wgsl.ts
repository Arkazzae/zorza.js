// Shared bloom tent. Uses the caller's tap function and a single source level.
export default /* wgsl */ `
fn up9(uv: vec2f, o: vec2f) -> vec3f {
  let one = vec2f(1.0);
  var s = tap(uv, one) * 4.0;
  s += (tap(uv + vec2f(-o.x, 0.0), one) + tap(uv + vec2f(o.x, 0.0), one)
      + tap(uv + vec2f(0.0, -o.y), one) + tap(uv + vec2f(0.0, o.y), one)) * 2.0;
  s += tap(uv - o, one) + tap(uv + o, one) + tap(uv + vec2f(o.x, -o.y), one) + tap(uv + vec2f(-o.x, o.y), one);
  return s * (1.0 / 16.0);
}
` as string;
