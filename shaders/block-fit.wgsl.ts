// What the block encoders of textures compressed at load share (TextureDesc.compress; block-bc.wgsl.ts,
// block-astc.wgsl.ts): the texels of a block, the line through them, least-squares endpoints, and the 128 bits a block
// is written into. One invocation encodes one 4 × 4 block. The WebGL 2 twin is shaders/gl/block-fit.glsl.ts.
//
// A driver writes a function out at every call. So the BC7 encoders call their large ones (trySplit, writeSplit) from one
// place each and take their cases as turns of a loop: with trySplit at seven calls, BC7 took seconds to compile. ASTC's
// tryBlock does the same in GLSL alone: in WGSL the loop made encoding take 1.4 times as long.
//
// Texels are bytes held as floats (0 to 255), in the encoding the texture stores: an sRGB texture is matched as the
// device interpolates it. The methods are those of the packer's encoders (src/pack/bc.ts), in single precision.
//
// Each format's module adds, for index k of 0 to m: weightOf(k, m), its interpolation weight out of 64, and
// blend(a, b, w), the value the device decodes between endpoints a and b.
//
// The Job struct, what one dispatch encodes, comes before this text from its table (src/render/texture-compress-webgpu.ts).

export default /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> blocks: array<vec4u>;
@group(0) @binding(2) var<uniform> job: Job;

// An alpha error counts this many times a colour error of the same size (src/pack/bc.ts).
const ALPHA_WEIGHT = 2.0;
const WORST = 1e30;

var<private> px: array<vec4f, 16>;
// The ends principal() found, and the block's covariance it found them with.
var<private> lineLo: vec4f;
var<private> lineHi: vec4f;
var<private> spread: mat4x4f;
// The endpoints refit() solved.
var<private> fitLo: vec4f;
var<private> fitHi: vec4f;
// The indices assign() chose, four bits a texel.
var<private> chosen: vec2u;
var<private> words: array<u32, 4>;
var<private> cursor: u32;

// The texels of a block; past the level's edge, the texels the block does hold are repeated.
fn gather(block: vec2u) {
  let size = textureDimensions(source, job.level);
  let held = min(vec2u(4u), size - block * 4u);
  for (var i = 0u; i < 16u; i++) {
    let at = block * 4u + vec2u(i & 3u, i >> 2u) % held;
    px[i] = round(textureLoad(source, at, job.level) * 255.0);
  }
}

fn indexAt(ids: vec2u, i: u32) -> u32 {
  return (select(ids.y, ids.x, i < 8u) >> ((i & 7u) * 4u)) & 15u;
}

// The ends of the texels' projections on their principal axis, over the channels \`mask\` keeps.
fn principal(mask: vec4f) {
  var mean = vec4f(0.0);
  for (var i = 0u; i < 16u; i++) { mean += px[i]; }
  mean = mean * mask / 16.0;
  var c = mat4x4f();
  for (var i = 0u; i < 16u; i++) {
    let d = px[i] * mask - mean;
    c[0] += d.x * d;
    c[1] += d.y * d;
    c[2] += d.z * d;
    c[3] += d.w * d;
  }
  spread = c;
  // From the column of largest norm, never orthogonal to the dominant axis unless the block is flat.
  var axis = c[0];
  var most = dot(c[0], c[0]);
  for (var k = 1u; k < 4u; k++) {
    let n = dot(c[k], c[k]);
    if (n > most) { most = n; axis = c[k]; }
  }
  if (most < 1e-6) { lineLo = mean; lineHi = mean; return; }
  axis /= sqrt(most);
  for (var k = 0u; k < 8u; k++) {
    let next = c * axis;
    let n = dot(next, next);
    if (n < 1e-12) { break; }
    axis = next / sqrt(n);
  }
  var ends = vec2f(WORST, -WORST);
  for (var i = 0u; i < 16u; i++) {
    let t = dot(px[i] * mask - mean, axis);
    ends = vec2f(min(ends.x, t), max(ends.y, t));
  }
  lineLo = clamp(mean + ends.x * axis, vec4f(0.0), vec4f(255.0));
  lineHi = clamp(mean + ends.y * axis, vec4f(0.0), vec4f(255.0));
}

// Least-squares endpoints for the indices \`ids\` of 0 to m into fitLo and fitHi; false where they fix no line.
fn refit(ids: vec2u, m: f32) -> bool {
  var aa = 0.0;
  var ab = 0.0;
  var bb = 0.0;
  var ax = vec4f(0.0);
  var bx = vec4f(0.0);
  for (var i = 0u; i < 16u; i++) {
    let b = weightOf(f32(indexAt(ids, i)), m) / 64.0;
    let a = 1.0 - b;
    aa += a * a;
    ab += a * b;
    bb += b * b;
    ax += a * px[i];
    bx += b * px[i];
  }
  let det = aa * bb - ab * ab;
  if (abs(det) < 1e-4) { return false; }
  fitLo = clamp((bb * ax - ab * bx) / det, vec4f(0.0), vec4f(255.0));
  fitHi = clamp((aa * bx - ab * ax) / det, vec4f(0.0), vec4f(255.0));
  return true;
}

// The index of 0 to m nearest each texel, into \`chosen\`, for decoded endpoints a and b; returns the squared error,
// each channel counted \`count\` times (0: not on this line).
fn assign(a: vec4f, b: vec4f, m: f32, count: vec4f) -> f32 {
  let d = (b - a) * min(count, vec4f(1.0));
  let scale = m / max(dot(d, d), 1e-6);
  var total = 0.0;
  chosen = vec2u(0u);
  for (var i = 0u; i < 16u; i++) {
    let near = clamp(round(dot(px[i] - a, d) * scale), 0.0, m);
    var best = near;
    var least = WORST;
    for (var s = -1.0; s < 1.5; s += 1.0) {
      let k = near + s;
      if (k < 0.0 || k > m) { continue; }
      let e = blend(a, b, weightOf(k, m)) - px[i];
      let err = dot(e * e, count);
      if (err < least) { least = err; best = k; }
    }
    let bits = u32(best) << ((i & 7u) * 4u);
    if (i < 8u) { chosen.x |= bits; } else { chosen.y |= bits; }
    total += least;
  }
  return total;
}

// After principal() over R, G and B: the channel to give indices of its own, the one that leaves the other two nearest
// a line.
fn apartChannel() -> u32 {
  let v = vec3f(spread[0].x, spread[1].y, spread[2].z);
  let covary = vec3f(spread[1].z, spread[0].z, spread[0].y);
  let a = v.yxx;
  let b = v.zzy;
  let left = (a + b) * 0.5 - sqrt((a - b) * (a - b) * 0.25 + covary * covary);
  if (left.x <= left.y && left.x <= left.z) { return 0u; }
  return select(2u, 1u, left.y <= left.z);
}

// Writes the low \`bits\` bits of \`value\` at \`cursor\` and moves it past them.
fn put(value: u32, bits: u32) {
  let w = cursor >> 5u;
  let s = cursor & 31u;
  words[w] |= value << s;
  if (s + bits > 32u) { words[w + 1u] |= value >> (32u - s); }
  cursor += bits;
}

fn begin() {
  words = array<u32, 4>();
  cursor = 0u;
}

fn store(block: vec2u) {
  blocks[job.offset + block.y * job.stride + block.x] = vec4u(words[0], words[1], words[2], words[3]);
}
` as string;
