// WGSL of a baked impostor's view grid, for the renderer's impostor draw to include (nothing is bound: pure
// functions): the same as src/core/math/impostor-grid.ts (encodeImpostorDirection, decodeImpostorDirection,
// impostorTileBasis, selectImpostorTiles, impostorTileUv, impostorParallaxUv, impostorHitPosition, impostorBlend),
// which says what each is for, and as shaders/gl/impostor-view.glsl.ts. hemi: a grid of kind 'hemisphere'.

export default /* wgsl */ `
fn impostorEncode(d: vec3f, hemi: bool) -> vec2f {
  let s = abs(d.x) + abs(d.y) + abs(d.z);
  if (hemi) {
    let p = vec2f(d.x, d.z) / s;
    let l = abs(p.x) + abs(p.y);
    let k = select(1.0, 1.0 / l, d.y < 0.0 && l > 0.0);
    return vec2f(p.x + p.y, p.x - p.y) * k * 0.5 + 0.5;
  }
  var e = d.xy / s;
  if (d.z < 0.0) {
    e = (1.0 - abs(e.yx)) * select(vec2f(-1.0), vec2f(1.0), e >= vec2f(0.0));
  }
  return e * 0.5 + 0.5;
}

fn impostorDecode(e: vec2f, hemi: bool) -> vec3f {
  let u = e.x * 2.0 - 1.0;
  let v = e.y * 2.0 - 1.0;
  if (hemi) {
    let x = (u + v) * 0.5;
    let z = (u - v) * 0.5;
    return normalize(vec3f(x, 1.0 - abs(x) - abs(z), z));
  }
  let z = 1.0 - abs(u) - abs(v);
  let t = max(-z, 0.0);
  return normalize(vec3f(u + select(t, -t, u >= 0.0), v + select(t, -t, v >= 0.0), z));
}

// Columns: the tile camera's right, up and the direction d it sees the model from.
fn impostorBasis(d: vec3f) -> mat3x3f {
  let worldUp = select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(d.y) > 0.999);
  let right = normalize(cross(worldUp, d));
  return mat3x3f(right, cross(d, right), d);
}

struct ImpostorTiles {
  a: vec2i,
  b: vec2i,
  c: vec2i,
  weights: vec3f,
}

fn impostorTiles(d: vec3f, grid: i32, hemi: bool) -> ImpostorTiles {
  let g = impostorEncode(d, hemi) * f32(grid) - 0.5;
  let base = vec2i(floor(g));
  let f = g - floor(g);
  let hi = vec2i(grid - 1);
  var t: ImpostorTiles;
  t.b = clamp(base + vec2i(1, 0), vec2i(0), hi);
  t.c = clamp(base + vec2i(0, 1), vec2i(0), hi);
  if (f.x + f.y < 1.0) {
    t.a = clamp(base, vec2i(0), hi);
    t.weights = vec3f(1.0 - f.x - f.y, f.x, f.y);
  } else {
    t.a = clamp(base + vec2i(1, 1), vec2i(0), hi);
    t.weights = vec3f(f.x + f.y - 1.0, 1.0 - f.y, 1.0 - f.x);
  }
  return t;
}

// The tile uv a view ray (origin o relative to the sphere's centre, direction r) lands on in tile (i, j) in xy, and 1
// in z where the ray meets the tile's plane (0 for a ray along it).
fn impostorTileUv(tile: vec2i, grid: i32, hemi: bool, radius: f32, o: vec3f, r: vec3f) -> vec3f {
  let d = impostorDecode((vec2f(tile) + 0.5) / f32(grid), hemi);
  let den = dot(r, d);
  if (abs(den) < 1.0e-12) {
    return vec3f(0.0);
  }
  let q = o + r * (-dot(o, d) / den);
  let b = impostorBasis(d);
  return vec3f(dot(q, b[0]) / radius * 0.5 + 0.5, 0.5 - dot(q, b[1]) / radius * 0.5, 1.0);
}

// The model point (relative to the sphere's centre) where the ray meets the surface at depth depth01 (the normal
// atlas's b) of the tile, in xyz, and 1 in w (0 for a ray along the tile's plane).
fn impostorHitPosition(tile: vec2i, grid: i32, hemi: bool, radius: f32, depth01: f32, o: vec3f, r: vec3f) -> vec4f {
  let d = impostorDecode((vec2f(tile) + 0.5) / f32(grid), hemi);
  let den = dot(r, d);
  if (abs(den) < 1.0e-12) {
    return vec4f(0.0);
  }
  let z = (depth01 - 0.5) * 2.0 * radius;
  return vec4f(o + r * ((z - dot(o, d)) / den), 1.0);
}

// The tile uv of that point: parallax from the depth sampled at impostorTileUv's uv.
fn impostorParallaxUv(tile: vec2i, grid: i32, hemi: bool, radius: f32, depth01: f32, o: vec3f, r: vec3f) -> vec3f {
  let h = impostorHitPosition(tile, grid, hemi, radius, depth01, o, r);
  if (h.w == 0.0) {
    return vec3f(0.0);
  }
  let b = impostorBasis(impostorDecode((vec2f(tile) + 0.5) / f32(grid), hemi));
  return vec3f(dot(h.xyz, b[0]) / radius * 0.5 + 0.5, 0.5 - dot(h.xyz, b[1]) / radius * 0.5, 1.0);
}

// Three tiles' samples (straight colour, coverage in a) blended by their weights: coverage-weighted colour, straight,
// and the blended coverage.
fn impostorBlend(a: vec4f, b: vec4f, c: vec4f, w: vec3f) -> vec4f {
  let wc = w * vec3f(a.a, b.a, c.a);
  let cov = wc.x + wc.y + wc.z;
  let rgb = a.rgb * wc.x + b.rgb * wc.y + c.rgb * wc.z;
  return vec4f(select(vec3f(0.0), rgb / cov, cov > 0.0), cov);
}
` as string;
