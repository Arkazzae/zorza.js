// BC7 and BC5 blocks made on the device while a texture loads (TextureDesc.compress), after block-fit.wgsl.ts: the
// packer's encoder (src/pack/bc.ts, which explains the choices) as a compute shader. BC7 takes the best of mode 6 (one
// RGBA line, 4-bit indices), mode 5 and mode 4 (an RGB line and an alpha line), the last two also with alpha swapped
// for the colour channel that varies apart. BC5 is two BC4 blocks, X in R and Y in G.
//
// The WebGL 2 twin is shaders/gl/block-bc.glsl.ts: a change here belongs there too.
//
// Reference: the BPTC and RGTC chapters of the Khronos Data Format Specification 1.3 (mode bit layouts, Tables 119
// and 120).

export default /* wgsl */ `
// The interpolation weights of 2-, 3- and 4-bit indices (m = 3, 7, 15), which all follow one rounding.
fn weightOf(k: f32, m: f32) -> f32 {
  return floor((64.0 * k + floor(m * 0.5)) / m + 0.01);
}

fn blend(a: vec4f, b: vec4f, w: f32) -> vec4f {
  return floor(((64.0 - w) * a + w * b + 32.0) / 64.0);
}

// ---- BC7 ----

// Endpoint codes of a bit depth: the largest code, and the shifts that repeat its top bits below it, as factors.
const CODE8 = vec3f(255.0, 1.0, 256.0);
const CODE7 = vec3f(127.0, 2.0, 64.0);
const CODE6 = vec3f(63.0, 4.0, 16.0);
const CODE5 = vec3f(31.0, 8.0, 4.0);

fn expand(q: vec4f, code: vec3f) -> vec4f {
  return q * code.y + floor(q / code.z);
}

// The codes whose expansions are nearest to v.
fn nearestCode(v: vec4f, code: vec3f) -> vec4f {
  let q = round(v * code.x / 255.0);
  var best = q;
  var least = abs(expand(q, code) - v);
  for (var s = -1.0; s < 1.5; s += 2.0) {
    let k = clamp(q + s, vec4f(0.0), vec4f(code.x));
    let d = abs(expand(k, code) - v);
    best = select(best, k, d < least);
    least = min(least, d);
  }
  return best;
}

// A block of modes 4 and 5: endpoint codes (RGB on the colour line, A alone), indices and the header.
struct Split {
  err: f32,
  mode: u32,
  indexMode: u32,
  rotation: u32,
  a: vec4f,
  b: vec4f,
  colour: vec2u,
  alpha: vec2u,
}
var<private> split: Split;

// Codes that interpolate nearest to the block's one colour, and their index, into flatA, flatB and flatK.
var<private> flatA: vec4f;
var<private> flatB: vec4f;
var<private> flatK: f32;
fn flatColour(code: vec3f, m: f32) -> f32 {
  let v = px[0];
  let q = nearestCode(v, code);
  var least = WORST;
  for (var k = 0.0; k < m * 0.5; k += 1.0) {
    let w = weightOf(k, m);
    var a = q;
    var b = q;
    var off = vec4f(WORST);
    for (var i = 0u; i < 25u; i++) {
      let qa = clamp(q + f32(i % 5u) - 2.0, vec4f(0.0), vec4f(code.x));
      let qb = clamp(q + f32(i / 5u) - 2.0, vec4f(0.0), vec4f(code.x));
      let d = abs(blend(expand(qa, code), expand(qb, code), w) - v);
      let nearer = d < off;
      a = select(a, qa, nearer);
      b = select(b, qb, nearer);
      off = min(off, d);
    }
    let err = dot(off.xyz, off.xyz);
    if (err < least) { least = err; flatA = a; flatB = b; flatK = k; }
  }
  return least;
}

// Split \`n\` of the block in px, kept in \`split\` when it beats what is there: 0 is mode 5, 1 and 2 are mode 4 with its
// 3-bit indices on the alpha or the colour line. It starts from the ends principal() found over RGB. Rotated, the scalar
// holds a colour channel and counts as one.
fn trySplit(n: u32, oneColour: bool, oneAlpha: bool, rotation: u32) {
  let five = n == 0u;
  let mode = select(4u, 5u, five);
  let indexMode = select(0u, 1u, n == 2u);
  let colourCode = select(CODE5, CODE7, five);
  let alphaCode = select(CODE6, CODE8, five);
  // The last index of each line.
  let mc = select(3.0, 7.0, n == 2u);
  let ma = select(3.0, 7.0, n == 1u);
  let rgb = vec4f(1.0, 1.0, 1.0, 0.0);
  let alone = vec4f(0.0, 0.0, 0.0, 1.0);
  var s: Split;
  s.mode = mode;
  s.indexMode = indexMode;
  s.rotation = rotation;
  var colourErr = WORST;
  if (oneColour) {
    colourErr = flatColour(colourCode, mc);
    s.a = flatA;
    s.b = flatB;
    s.colour = vec2u(u32(flatK) * 0x11111111u);
  } else {
    var a = lineLo;
    var b = lineHi;
    for (var turn = 0u; turn < 3u; turn++) {
      let ca = nearestCode(a, colourCode);
      let cb = nearestCode(b, colourCode);
      let err = assign(expand(ca, colourCode), expand(cb, colourCode), mc, rgb);
      if (err < colourErr) { colourErr = err; s.a = ca; s.b = cb; s.colour = chosen; }
      if (colourErr == 0.0 || !refit(s.colour, mc)) { break; }
      a = fitLo;
      b = fitHi;
    }
  }
  if (colourErr >= split.err) { return; }
  var ends = vec2f(255.0, 0.0);
  for (var i = 0u; i < 16u; i++) { ends = vec2f(min(ends.x, px[i].w), max(ends.y, px[i].w)); }
  var alphaErr = WORST;
  var pair = ends;
  for (var turn = 0u; turn < 3u; turn++) {
    let c = nearestCode(vec4f(pair, 0.0, 0.0), alphaCode);
    let v = expand(c, alphaCode);
    let err = assign(vec4f(v.x), vec4f(v.y), ma, alone);
    if (err < alphaErr) { alphaErr = err; s.a.w = c.x; s.b.w = c.y; s.alpha = chosen; }
    if (alphaErr == 0.0 || !refit(s.alpha, ma)) { break; }
    pair = vec2f(fitLo.w, fitHi.w);
  }
  if (rotation == 0u) {
    // A block of one alpha keeps it exactly: an opaque texture stays opaque.
    if (oneAlpha && alphaErr > 0.0) { return; }
    alphaErr *= ALPHA_WEIGHT;
  }
  s.err = colourErr + alphaErr;
  if (s.err < split.err) { split = s; }
}

// The first \`splits\` splits of the block in px and, with \`mayRotate\`, of the block with alpha swapped for the channel
// that varies apart, where the first turn left an error worth it.
fn trySplits(splits: u32, oneAlpha: bool, mayRotate: bool) {
  var apart = 0u;
  var rotation = 0u;
  for (var turn = 0u; turn < 2u; turn++) {
    if (turn == 1u) {
      if (!mayRotate || split.err <= 16.0) { break; }
      for (var i = 0u; i < 16u; i++) {
        let v = px[i];
        if (apart == 0u) { px[i] = v.wyzx; } else if (apart == 1u) { px[i] = v.xwzy; } else { px[i] = v.xywz; }
      }
      rotation = apart + 1u;
    }
    principal(vec4f(1.0, 1.0, 1.0, 0.0));
    if (turn == 0u) { apart = apartChannel(); }
    var oneColour = true;
    for (var i = 1u; i < 16u; i++) { oneColour = oneColour && all(px[i].xyz == px[0].xyz); }
    // Alpha holds a colour channel once swapped, and need not come out exact.
    for (var n = 0u; n < splits; n++) { trySplit(n, oneColour, oneAlpha && turn == 0u, rotation); }
  }
}

// The indices of a set: the first texel's without its top bit, which is 0.
fn putIndices(ids: vec2u, bits: u32) {
  put(indexAt(ids, 0u), bits - 1u);
  for (var i = 1u; i < 16u; i++) { put(indexAt(ids, i), bits); }
}

// Indices counted from the other end.
fn turned(ids: vec2u, m: u32) -> vec2u {
  return vec2u(m * 0x11111111u) - ids;
}

fn writeSplit() {
  var s = split;
  let four = s.mode == 4u;
  let colourBits = select(7u, 5u, four);
  let alphaBits = select(8u, 6u, four);
  let mc = select(3u, 7u, s.indexMode == 1u);
  let ma = select(3u, 7u, four && s.indexMode == 0u);
  if (indexAt(s.colour, 0u) > mc / 2u) {
    let t = s.a.xyz;
    s.a = vec4f(s.b.xyz, s.a.w);
    s.b = vec4f(t, s.b.w);
    s.colour = turned(s.colour, mc);
  }
  if (indexAt(s.alpha, 0u) > ma / 2u) {
    let t = s.a.w;
    s.a.w = s.b.w;
    s.b.w = t;
    s.alpha = turned(s.alpha, ma);
  }
  put(1u << s.mode, s.mode + 1u);
  put(s.rotation, 2u);
  if (four) { put(s.indexMode, 1u); }
  let a = vec4u(s.a);
  let b = vec4u(s.b);
  for (var c = 0u; c < 3u; c++) { put(a[c], colourBits); put(b[c], colourBits); }
  put(a.w, alphaBits);
  put(b.w, alphaBits);
  // The 2-bit indices first, then the other set.
  let colourWide = select(2u, 3u, mc == 7u);
  let alphaWide = select(2u, 3u, ma == 7u);
  for (var n = 0u; n < 2u; n++) {
    let ofColour = (s.indexMode == 0u) == (n == 0u);
    putIndices(select(s.alpha, s.colour, ofColour), select(alphaWide, colourWide, ofColour));
  }
}

fn encodeBc7() {
  var oneColour = true;
  var oneAlpha = true;
  for (var i = 1u; i < 16u; i++) {
    oneColour = oneColour && all(px[i].xyz == px[0].xyz);
    oneAlpha = oneAlpha && px[i].w == px[0].w;
  }
  let flatAlpha = px[0].w;
  // A block of one colour and one alpha is exact in mode 5: it skips mode 6 and the other splits.
  let oneValue = oneColour && oneAlpha;
  split = Split();
  split.err = WORST;
  var a6 = vec4f(0.0);
  var b6 = vec4f(0.0);
  var ids6 = vec2u(0u);
  if (!oneValue) {
    // Mode 6.
    principal(vec4f(1.0));
    let count = vec4f(1.0, 1.0, 1.0, ALPHA_WEIGHT);
    var err6 = WORST;
    var lo = lineLo;
    var hi = lineHi;
    for (var turn = 0u; turn < 3u; turn++) {
      for (var p = 0u; p < 4u; p++) {
        let low = vec2f(f32(p & 1u), f32(p >> 1u));
        // One alpha is kept by low bits of its own parity.
        if (oneAlpha && any(low != vec2f(f32(u32(flatAlpha) & 1u)))) { continue; }
        let a = clamp(round((lo - low.x) * 0.5), vec4f(0.0), vec4f(127.0)) * 2.0 + low.x;
        let b = clamp(round((hi - low.y) * 0.5), vec4f(0.0), vec4f(127.0)) * 2.0 + low.y;
        let err = assign(a, b, 15.0, count);
        if (err < err6) { err6 = err; a6 = a; b6 = b; ids6 = chosen; }
      }
      if (err6 == 0.0 || !refit(ids6, 15.0)) { break; }
      lo = fitLo;
      hi = fitHi;
    }
    split.err = err6;
    split.mode = 6u;
  }
  if (split.err > 0.0) {
    trySplits(select(3u, 1u, oneValue), oneAlpha, oneAlpha && !oneColour && (flatAlpha == 0.0 || flatAlpha == 255.0));
    if (split.mode != 6u) { writeSplit(); return; }
  }
  if (indexAt(ids6, 0u) > 7u) {
    let t = a6;
    a6 = b6;
    b6 = t;
    ids6 = turned(ids6, 15u);
  }
  let a = vec4u(a6);
  let b = vec4u(b6);
  put(64u, 7u);
  for (var c = 0u; c < 4u; c++) { put(a[c] >> 1u, 7u); put(b[c] >> 1u, 7u); }
  put(a.x & 1u, 1u);
  put(b.x & 1u, 1u);
  putIndices(ids6, 4u);
}

@compute @workgroup_size(8, 8)
fn bc7(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= job.across || id.y >= job.rows) { return; }
  let block = vec2u(id.x, job.first + id.y);
  gather(block);
  begin();
  encodeBc7();
  store(block);
}

// ---- BC5 ----

@compute @workgroup_size(8, 8)
fn bc5(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= job.across || id.y >= job.rows) { return; }
  let block = vec2u(id.x, job.first + id.y);
  gather(block);
  // Both channels at once: R in x, G in y.
  var low = vec2f(255.0);
  var high = vec2f(0.0);
  var lowIn = vec2f(255.0);
  var highIn = vec2f(0.0);
  for (var i = 0u; i < 16u; i++) {
    let v = px[i].xy;
    low = min(low, v);
    high = max(high, v);
    let inside = (v > vec2f(0.0)) & (v < vec2f(255.0));
    lowIn = select(lowIn, min(lowIn, v), inside);
    highIn = select(highIn, max(highIn, v), inside);
  }
  var least = vec2f(WORST);
  var e0 = low;
  var e1 = low;
  // Eight values from the larger end down to the smaller, the ends pulled in by up to two steps each.
  for (var n = 0u; n < 9u; n++) {
    let a = high - f32(n % 3u);
    let b = low + f32(n / 3u);
    let span = max(a - b, vec2f(1.0));
    var err = vec2f(0.0);
    for (var i = 0u; i < 16u; i++) {
      let v = px[i].xy;
      let t = clamp(round((v - b) * 7.0 / span), vec2f(0.0), vec2f(7.0));
      let d = b + t * span / 7.0 - v;
      err += d * d;
    }
    let better = (a > b) & (err < least);
    least = select(least, err, better);
    e0 = select(e0, a, better);
    e1 = select(e1, b, better);
  }
  // Six values between the inner ends, with 0 and 255 exact.
  var errIn = vec2f(0.0);
  let spanIn = max(highIn - lowIn, vec2f(0.0));
  for (var i = 0u; i < 16u; i++) {
    let v = px[i].xy;
    let t = clamp(round((v - lowIn) * 5.0 / max(spanIn, vec2f(1.0))), vec2f(0.0), vec2f(5.0));
    let line = abs(lowIn + t * spanIn / 5.0 - v);
    let d = min(line, min(v, 255.0 - v));
    errIn += d * d;
  }
  let six = (highIn >= lowIn) & (errIn < least);
  e0 = select(e0, lowIn, six);
  e1 = select(e1, highIn, six);
  begin();
  for (var c = 0u; c < 2u; c++) {
    let a = e0[c];
    let b = e1[c];
    put(u32(a), 8u);
    put(u32(b), 8u);
    for (var i = 0u; i < 16u; i++) {
      let v = px[i][c];
      var k = 0u;
      if (a > b) {
        let t = u32(clamp(round((v - b) * 7.0 / (a - b)), 0.0, 7.0));
        k = select(select(8u - t, 1u, t == 0u), 0u, t == 7u);
      } else if (b > a || v == 0.0 || v == 255.0) {
        let span = max(b - a, 1.0);
        let t = u32(clamp(round((v - a) * 5.0 / span), 0.0, 5.0));
        let line = abs(a + f32(t) * (b - a) / 5.0 - v);
        k = select(select(t + 1u, 1u, t == 5u), 0u, t == 0u);
        if (v < line) { k = 6u; } else if (255.0 - v < line) { k = 7u; }
      }
      put(k, 3u);
    }
  }
  store(block);
}
` as string;
