// ASTC 4 × 4 blocks made on the device while a texture loads (TextureDesc.compress), after block-fit.wgsl.ts, for
// devices that sample ASTC and not BC. A block takes the best of a few encodings with one partition and a weight for
// every texel, far fewer than the packer's encoder tries (src/pack/astc.ts):
//
//   opaque or normal map   RGB endpoints (mode 8) of 192 values with 16 weights a texel, or of 160 values with two
//                          planes of 4 weights, the second for the channel that varies apart (a normal map's Y)
//   with alpha             RGBA endpoints (mode 12) of 192 values with 8 weights, or of 48 values with two planes of 4
//                          weights, the second for alpha
//   one colour             a void-extent block, exact
//
// The weight counts leave 47, 45, 63 and 45 bits for the endpoints, whose range is the largest that fits them.
//
// The WebGL 2 twin is shaders/gl/block-astc.glsl.ts: a change here belongs there too.
//
// Reference: the ASTC chapter of the Khronos Data Format Specification 1.3 (integer sequence encoding; Table 158,
// colour unquantisation; the layout of a block).

export default /* wgsl */ `
// The weights of 2, 3 and 4 bits (m = 3, 7, 15), whose bits repeat to six; above 32 one more.
fn weightOf(k: f32, m: f32) -> f32 {
  let w = select(select(k * 21.0, k * 9.0, m == 7.0), k * 4.0 + floor(k / 4.0), m == 15.0);
  return select(w, w + 1.0, w > 32.0);
}

fn blend(a: vec4f, b: vec4f, w: f32) -> vec4f {
  return ((64.0 - w) * a + w * b) / 64.0;
}

// An endpoint range of a trit or quint over whole bits: the factor C of its unquantisation, the step of the bits above
// the lowest (B), the divisor that repeats their top ones below, and the largest trit or quint.
const RANGE192 = vec4f(5.0, 16.0, 16.0, 2.0);
const RANGE160 = vec4f(6.0, 32.0, 8.0, 4.0);
const RANGE48 = vec4f(22.0, 64.0, 1.0, 2.0);

// The stored values nearest to v, and what they decode to, into codeOf and valueOf.
var<private> codeOf: vec4f;
var<private> valueOf: vec4f;
fn quantise(v: vec4f, range: vec4f) {
  // The lowest bit mirrors the range about its middle.
  let upper = v > vec4f(127.5);
  let x = select(v, 255.0 - v, upper);
  let top = 512.0 / range.y - 1.0;
  var least = vec4f(WORST);
  for (var d = 0.0; d <= range.w; d += 1.0) {
    let u = clamp(round((4.0 * x - d * range.x) / range.y), vec4f(0.0), vec4f(top));
    let q = floor((d * range.x + u * range.y + floor(u / range.z)) * 0.25);
    let off = abs(q - x);
    let nearer = off < least;
    codeOf = select(codeOf, d * (1024.0 / range.y) + 2.0 * u, nearer);
    valueOf = select(valueOf, q, nearer);
    least = min(least, off);
  }
  codeOf = select(codeOf, codeOf + 1.0, upper);
  valueOf = select(valueOf, 255.0 - valueOf, upper);
}

struct Astc {
  err: f32,
  // The block mode, the range's bits and whether it stores quints.
  mode: u32,
  bits: u32,
  quints: bool,
  // The last weight, and the channel on the second plane (4: none).
  m: u32,
  plane: u32,
  a: vec4f,
  b: vec4f,
  ids: vec2u,
  ids2: vec2u,
}
var<private> kept: Astc;

// Fits the block with one plane (plane 4) or with channel \`plane\` on a second one, from the ends \`lo\` and \`hi\`, and
// keeps the result when it beats \`kept\`. \`count\` is how much an error counts by channel.
fn tryBlock(form: Astc, range: vec4f, lo: vec4f, hi: vec4f, count: vec4f) {
  var s = form;
  let m = f32(s.m);
  let own = vec4f(vec4u(0u, 1u, 2u, 3u) == vec4u(s.plane));
  var a = lo;
  var b = hi;
  for (var turn = 0u; turn < 3u; turn++) {
    quantise(a, range);
    var ca = codeOf;
    var va = valueOf;
    quantise(b, range);
    var cb = codeOf;
    var vb = valueOf;
    // The endpoint of the smaller sum comes first: the other order means blue contraction.
    if (dot(va.xyz, vec3f(1.0)) > dot(vb.xyz, vec3f(1.0))) {
      let c = ca; ca = cb; cb = c;
      let v = va; va = vb; vb = v;
    }
    var err = assign(va, vb, m, count * (1.0 - own));
    let ids = chosen;
    var ids2 = vec2u(0u);
    if (s.plane < 4u) {
      err += assign(va, vb, m, count * own);
      ids2 = chosen;
    }
    if (err < s.err) { s.err = err; s.a = ca; s.b = cb; s.ids = ids; s.ids2 = ids2; }
    if (s.err == 0.0 || turn == 2u) { break; }
    // Where the indices of a plane fix no line, its ends stay as they are.
    if (refit(s.ids, m)) {
      a = select(a, fitLo, own == vec4f(0.0));
      b = select(b, fitHi, own == vec4f(0.0));
    }
    if (s.plane < 4u && refit(s.ids2, m)) {
      a = select(a, fitLo, own == vec4f(1.0));
      b = select(b, fitHi, own == vec4f(1.0));
    }
  }
  if (s.err < kept.err) { kept = s; }
}

// Five trits (missing ones 0) as the eight bits that decode to them.
fn packTrits(t: array<u32, 5>) -> u32 {
  var c = t[2] * 16u + t[1] * 4u + t[0];
  if (t[2] == 2u) { c = select(3u + t[0] * 4u + t[1] * 16u, 12u + t[0], t[1] == 2u); }
  if (t[4] < 2u) { return c + t[3] * 32u + t[4] * 128u; }
  if (t[3] < 2u) { return c + 0x60u + t[3] * 128u; }
  return (c / 4u) * 32u + 0x1cu + (c & 3u);
}

// Three quints as the seven bits that decode to them.
fn packQuints(q: array<u32, 3>) -> u32 {
  if (q[0] == 4u && q[1] == 4u) { return select(6u + q[2] * 8u, 7u, q[2] == 4u); }
  let c = select(q[1] * 8u + q[0], q[0] * 8u + 5u, q[1] == 4u);
  if (q[2] < 4u) { return q[2] * 32u + c; }
  return (6u - (c & 6u)) * 16u + (c & 0x18u) + 6u + (c & 1u);
}

// The endpoint values of \`kept\` (six, or eight with alpha) as an integer sequence at \`cursor\`.
fn putEndpoints(values: u32) {
  let a = vec4u(kept.a);
  let b = vec4u(kept.b);
  let low = (1u << kept.bits) - 1u;
  let group = select(5u, 3u, kept.quints);
  for (var first = 0u; first < values; first += group) {
    var v = array<u32, 5>();
    for (var i = 0u; i < group && first + i < values; i++) {
      let at = first + i;
      v[i] = select(a[at >> 1u], b[at >> 1u], (at & 1u) == 1u);
    }
    var pack = 0u;
    if (kept.quints) {
      pack = packQuints(array<u32, 3>(v[0] >> kept.bits, v[1] >> kept.bits, v[2] >> kept.bits));
    } else {
      pack = packTrits(array<u32, 5>(v[0] >> kept.bits, v[1] >> kept.bits, v[2] >> kept.bits, v[3] >> kept.bits, v[4] >> kept.bits));
    }
    // After each value's bits, its share of the pack: 2, 2, 1, 2 and 1 bits, or 3, 2 and 2.
    for (var i = 0u; i < group && first + i < values; i++) {
      put(v[i] & low, kept.bits);
      let share = select(select(2u, 1u, i == 2u || i == 4u), select(2u, 3u, i == 0u), kept.quints);
      put(pack & ((1u << share) - 1u), share);
      pack >>= share;
    }
  }
}

// A weight of \`bits\` bits whose stream starts at bit \`at\` from the block's top, running down.
fn putWeight(at: u32, k: u32, bits: u32) {
  let turnedBits = ((k & 1u) * 8u + (k & 2u) * 2u + (k & 4u) / 2u + (k & 8u) / 8u) >> (4u - bits);
  cursor = 128u - at - bits;
  put(turnedBits, bits);
}

fn encodeAstc(weights: vec4f) {
  var count = weights;
  var same = true;
  var opaque = true;
  for (var i = 0u; i < 16u; i++) {
    same = same && all(px[i] == px[0]);
    opaque = opaque && px[i].w == 255.0;
  }
  begin();
  if (same) {
    let c = vec4u(px[0]) * 257u;
    words = array<u32, 4>(0xfffffdfcu, 0xffffffffu, c.x + c.y * 65536u, c.z + c.w * 65536u);
    return;
  }
  kept = Astc();
  kept.err = WORST;
  var one = Astc();
  one.err = WORST;
  one.plane = 4u;
  var two = one;
  two.m = 3u;
  two.mode = 0x442u;
  var mask = vec4f(1.0);
  // RGB endpoints decode to alpha 255.
  if (opaque) { mask.w = 0.0; count.w = 0.0; }
  principal(mask);
  var wide = RANGE192;
  one.bits = 6u;
  if (opaque) {
    one.mode = 0x242u;
    one.m = 15u;
    two.plane = select(apartChannel(), 1u, count.z == 0.0);
    two.bits = 5u;
    two.quints = true;
    wide = RANGE160;
  } else {
    one.mode = 0x53u;
    one.m = 7u;
    two.plane = 3u;
    two.bits = 4u;
    wide = RANGE48;
  }
  var form = one;
  var range = RANGE192;
  var a = lineLo;
  var b = lineHi;
  // One plane, then two.
  for (var turn = 0u; turn < 2u; turn++) {
    if (turn == 1u) {
      if (kept.err == 0.0) { break; }
      let own = vec4u(0u, 1u, 2u, 3u) == vec4u(two.plane);
      principal(select(mask, vec4f(0.0), own));
      var lo = vec4f(255.0);
      var hi = vec4f(0.0);
      for (var i = 0u; i < 16u; i++) {
        lo = min(lo, px[i]);
        hi = max(hi, px[i]);
      }
      form = two;
      range = wide;
      a = select(lineLo, lo, own);
      b = select(lineHi, hi, own);
    }
    tryBlock(form, range, a, b, count);
  }
  put(kept.mode, 11u);
  put(0u, 2u);
  put(select(12u, 8u, opaque), 4u);
  putEndpoints(select(8u, 6u, opaque));
  let bits = select(select(2u, 3u, kept.m == 7u), 4u, kept.m == 15u);
  let planes = select(1u, 2u, kept.plane < 4u);
  for (var i = 0u; i < 16u; i++) {
    putWeight(i * planes * bits, indexAt(kept.ids, i), bits);
    if (planes == 2u) { putWeight((i * 2u + 1u) * bits, indexAt(kept.ids2, i), bits); }
  }
  if (planes == 2u) {
    cursor = 126u - 32u * bits;
    put(kept.plane, 2u);
  }
}

@compute @workgroup_size(8, 8)
fn astc(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= job.across || id.y >= job.rows) { return; }
  let block = vec2u(id.x, job.first + id.y);
  gather(block);
  encodeAstc(vec4f(1.0, 1.0, 1.0, ALPHA_WEIGHT));
  store(block);
}

// A normal map: X in R, Y in G, B 0 and A 255, of which R and G count.
@compute @workgroup_size(8, 8)
fn astcNormal(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= job.across || id.y >= job.rows) { return; }
  let block = vec2u(id.x, job.first + id.y);
  gather(block);
  for (var i = 0u; i < 16u; i++) { px[i] = vec4f(px[i].xy, 0.0, 255.0); }
  encodeAstc(vec4f(1.0, 1.0, 0.0, 0.0));
  store(block);
}
` as string;
