// The fragment stages of the antialiasing passes (src/screen-effects): each follows the bindings an effect pass of the
// screen chain declares (src/render/screen-chain.ts composeEffectPass). shaders/gl/antialias.glsl.ts is the GLSL twin,
// src/screen-effects/filter-math.ts the CPU one, which names the papers.

const COMMON = /* wgsl */ `
fn limit() -> vec2i { return vec2i(post[1].xy) - vec2i(1); }
fn texel(p: vec2i) -> vec4f { return textureLoad(sceneColor, clamp(p, vec2i(0), limit()), 0); }
`;

/**
 * FXAA. The edge test, the direction of the edge, the pixel-or-so shift across it and the thresholds are T. Lottes,
 * "FXAA", NVIDIA white paper, 2009. The search for both ends of an edge with the offset it gives, and the sub-pixel term
 * (the 3x3 average's distance from the pixel, smoothstepped and squared) taken as a floor of that offset, follow his
 * later FXAA 3.11 (2011). The search's schedule is this engine's: unit steps for the first 4 pixels, where an edge's
 * steps are short and a skipped end shows, then each step 1.5 times the last, 10 taps a side, to reach 35 pixels.
 */
export const fxaa: string = /* wgsl */ `
${COMMON}
fn luma(c: vec4f) -> f32 { return dot(c.rgb, vec3f(0.299, 0.587, 0.114)); }
fn at(p: vec2i) -> f32 { return luma(texel(p)); }
// The colour at a position in texels (centres at halves), bilinear, inside the view.
fn tap(q: vec2f) -> vec4f {
  return textureSampleLevel(sceneColor, linearSampler, clamp(q, vec2f(0.5), post[1].xy - vec2f(0.5)) / vec2f(textureDimensions(sceneColor)), 0.0);
}

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let c = texel(p);
  let m = luma(c);
  let n = at(p + vec2i(0, -1));
  let s = at(p + vec2i(0, 1));
  let w = at(p + vec2i(-1, 0));
  let e = at(p + vec2i(1, 0));
  let top = max(m, max(max(n, s), max(w, e)));
  let contrast = top - min(m, min(min(n, s), min(w, e)));
  if (contrast < max(screenParams[0].z, top * screenParams[0].y) || contrast <= 0.0) { return c; }
  let nw = at(p + vec2i(-1, -1));
  let ne = at(p + vec2i(1, -1));
  let sw = at(p + vec2i(-1, 1));
  let se = at(p + vec2i(1, 1));
  let around = (2.0 * (n + s + w + e) + nw + ne + sw + se) / 12.0;
  let detail = smoothstep(0.0, 1.0, clamp(abs(around - m) / contrast, 0.0, 1.0));
  let under = detail * detail * screenParams[0].x;
  // An edge runs horizontally where the luma varies most down the columns.
  let horizontal = abs(nw - 2.0 * w + sw) + 2.0 * abs(n - 2.0 * m + s) + abs(ne - 2.0 * e + se)
    >= abs(nw - 2.0 * n + ne) + 2.0 * abs(w - 2.0 * m + e) + abs(sw - 2.0 * s + se);
  let before = select(w, n, horizontal);
  let after = select(e, s, horizontal);
  let back = abs(before - m) >= abs(after - m);
  let across = select(vec2f(1.0, 0.0), vec2f(0.0, 1.0), horizontal) * select(1.0, -1.0, back);
  let along = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), horizontal);
  let gradient = 0.25 * max(abs(before - m), abs(after - m));
  let level = 0.5 * (m + select(after, before, back));
  let centre = vec2f(p) + vec2f(0.5);
  let edge = centre + across * 0.5;
  var toStart = 0.0;
  var toEnd = 0.0;
  var start = 0.0;
  var end = 0.0;
  var startFound = false;
  var endFound = false;
  var stride = 1.0;
  for (var i = 0; i < 10; i++) {
    if (!startFound) {
      toStart += stride;
      start = luma(tap(edge - along * toStart)) - level;
      startFound = abs(start) >= gradient;
    }
    if (!endFound) {
      toEnd += stride;
      end = luma(tap(edge + along * toEnd)) - level;
      endFound = abs(end) >= gradient;
    }
    if (startFound && endFound) { break; }
    if (i >= 3) { stride *= 1.5; }
  }
  // The nearer end says whether this pixel is on the side the edge steps into.
  let nearest = select(end, start, toStart < toEnd);
  var offset = 0.0;
  if ((nearest < 0.0) != (m - level < 0.0)) { offset = 0.5 - min(toStart, toEnd) / (toStart + toEnd); }
  offset = max(offset, under);
  let out = tap(centre + across * offset);
  if (TRANSPARENT) { return vec4f(select(vec3f(0.0), out.rgb / out.a * c.a, out.a > 0.0), c.a); }
  return vec4f(out.rgb, c.a);
}
`;

const LUMA = /* wgsl */ `
fn at(p: vec2i) -> f32 { return dot(texel(p).rgb, vec3f(0.2126, 0.7152, 0.0722)); }
`;

/** SMAA's edges: r an edge towards the left neighbour, g towards the one above, with local contrast adaptation. */
export const smaaEdges: string = /* wgsl */ `
${COMMON}${LUMA}
@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let m = at(p);
  let l = at(p + vec2i(-1, 0));
  let t = at(p + vec2i(0, -1));
  let delta = abs(vec2f(m - l, m - t));
  var edges = step(vec2f(screenParams[0].x), delta);
  if (edges.x + edges.y > 0.0) {
    let r = abs(m - at(p + vec2i(1, 0)));
    let b = abs(m - at(p + vec2i(0, 1)));
    let ll = abs(l - at(p + vec2i(-2, 0)));
    let tt = abs(t - at(p + vec2i(0, -2)));
    let most = max(max(delta.x, delta.y), max(r, b));
    edges *= step(vec2f(max(most, ll), max(most, tt)), 2.0 * delta);
  }
  return vec4f(edges, 0.0, 0.0);
}
`;

/**
 * SMAA's blending weights from the edges: for each edge, the line's ends and the edges crossing them give the area the
 * reconstructed line cuts off this pixel and its neighbour.
 */
export const smaaWeights: string = /* wgsl */ `
const SEARCH = 16;
fn edge(p: vec2i) -> vec2f {
  if (any(p < vec2i(0)) || any(p >= vec2i(post[2].xy))) { return vec2f(0.0); }
  return step(vec2f(0.5), textureLoad(screenInput0, p, 0).rg);
}
// The integral of a straight piece from a to b, split into its part above and below zero.
fn piece(x0: f32, h0: f32, x1: f32, h1: f32, pixel: f32) -> vec2f {
  let a = max(x0, pixel);
  let b = min(x1, pixel + 1.0);
  if (b <= a) { return vec2f(0.0); }
  let u = mix(h0, h1, (a - x0) / (x1 - x0));
  let w = mix(h0, h1, (b - x0) / (x1 - x0));
  if (u * w >= 0.0) {
    let area = 0.5 * (u + w) * (b - a);
    return vec2f(max(area, 0.0), max(-area, 0.0));
  }
  let cut = u / (u - w) * (b - a);
  let first = 0.5 * u * cut;
  let second = 0.5 * w * (b - a - cut);
  return vec2f(max(first, 0.0) + max(second, 0.0), max(-first, 0.0) + max(-second, 0.0));
}
// The area the line with end heights e1 and e2 cuts off the pixel d1 from its start, in a run of d1 + d2 + 1.
fn coverage(e1: f32, e2: f32, d1: f32, d2: f32) -> vec2f {
  let length = d1 + d2 + 1.0;
  if (e1 * e2 < 0.0) { return piece(0.0, e1, length, e2, d1); }
  return piece(0.0, e1, 0.5 * length, 0.0, d1) + piece(0.5 * length, 0.0, length, e2, d1);
}
// The weights of the edge p owns: along its run (step), towards the other side (across).
fn weights(p: vec2i, along: vec2i, across: vec2i, mine: vec2f, cross: vec2f) -> vec2f {
  var start = p;
  var d1 = 0;
  while (d1 < SEARCH && dot(edge(start), cross) + dot(edge(start - across), cross) == 0.0 && dot(edge(start - along), mine) > 0.0) {
    start -= along;
    d1++;
  }
  var end = p;
  var d2 = 0;
  while (d2 < SEARCH && dot(edge(end + along), cross) + dot(edge(end + along - across), cross) == 0.0 && dot(edge(end + along), mine) > 0.0) {
    end += along;
    d2++;
  }
  let e1 = 0.5 * (dot(edge(start), cross) - dot(edge(start - across), cross));
  let e2 = 0.5 * (dot(edge(end + along), cross) - dot(edge(end + along - across), cross));
  if (e1 == 0.0 && e2 == 0.0) { return vec2f(0.0); }
  return coverage(e1, e2, f32(d1), f32(d2));
}

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let e = edge(p);
  var out = vec4f(0.0);
  if (e.y > 0.0) { out = vec4f(weights(p, vec2i(1, 0), vec2i(0, 1), vec2f(0.0, 1.0), vec2f(1.0, 0.0)), out.zw); }
  if (e.x > 0.0) { out = vec4f(out.xy, weights(p, vec2i(0, 1), vec2i(1, 0), vec2f(1.0, 0.0), vec2f(0.0, 1.0))); }
  return out;
}
`;

/** SMAA's neighbourhood blending: the pixel with the neighbours its own and theirs weights name, one direction. */
export const smaaBlend: string = /* wgsl */ `
${COMMON}
fn weight(p: vec2i) -> vec4f {
  if (any(p > limit())) { return vec4f(0.0); }
  return textureLoad(screenInput0, p, 0);
}

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let c = texel(p);
  let own = weight(p);
  let vertical = vec2f(own.r, weight(p + vec2i(0, 1)).g);
  let horizontal = vec2f(own.b, weight(p + vec2i(1, 0)).a);
  let sideways = max(horizontal.x, horizontal.y) > max(vertical.x, vertical.y);
  let w = select(vertical, horizontal, sideways);
  let sum = w.x + w.y;
  if (sum <= 0.0) { return c; }
  let step = select(vec2i(0, 1), vec2i(1, 0), sideways);
  let a = mix(c, texel(p - step), w.x);
  let b = mix(c, texel(p + step), w.y);
  let out = (a * w.x + b * w.y) / sum;
  if (TRANSPARENT) { return vec4f(select(vec3f(0.0), out.rgb / out.a * c.a, out.a > 0.0), c.a); }
  return vec4f(out.rgb, c.a);
}
`;
