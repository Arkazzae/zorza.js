// The GLSL ES 3.00 twin of shaders/block-astc.wgsl.ts, which explains it, after block-fit.glsl.ts: ASTC 4 × 4 blocks,
// or with NORMAL defined, those of a normal map. A change here belongs there too.

export default /* glsl */ `
float weightOf(float k, float m) {
  float w = m == 15.0 ? k * 4.0 + floor(k / 4.0) : m == 7.0 ? k * 9.0 : k * 21.0;
  return w > 32.0 ? w + 1.0 : w;
}

vec4 blend(vec4 a, vec4 b, float w) {
  return ((64.0 - w) * a + w * b) / 64.0;
}

const vec4 RANGE192 = vec4(5.0, 16.0, 16.0, 2.0);
const vec4 RANGE160 = vec4(6.0, 32.0, 8.0, 4.0);
const vec4 RANGE48 = vec4(22.0, 64.0, 1.0, 2.0);

vec4 codeOf, valueOf;
void quantise(vec4 v, vec4 range) {
  bvec4 upper = greaterThan(v, vec4(127.5));
  vec4 x = pick(v, 255.0 - v, upper), least = vec4(WORST);
  float top = 512.0 / range.y - 1.0;
  for (float d = 0.0; d <= range.w; d += 1.0) {
    vec4 u = clamp(round((4.0 * x - d * range.x) / range.y), 0.0, top);
    vec4 q = floor((d * range.x + u * range.y + floor(u / range.z)) * 0.25), off = abs(q - x);
    bvec4 nearer = lessThan(off, least);
    codeOf = pick(codeOf, d * (1024.0 / range.y) + 2.0 * u, nearer);
    valueOf = pick(valueOf, q, nearer);
    least = min(least, off);
  }
  codeOf = pick(codeOf, codeOf + 1.0, upper);
  valueOf = pick(valueOf, 255.0 - valueOf, upper);
}

struct Astc {
  float err;
  uint mode;
  uint bits;
  bool quints;
  uint m;
  int plane;
  vec4 a;
  vec4 b;
  uvec2 ids;
  uvec2 ids2;
};
Astc kept;

void tryBlock(Astc s, vec4 range, vec4 lo, vec4 hi, vec4 count) {
  float m = float(s.m);
  bvec4 own = equal(ivec4(0, 1, 2, 3), ivec4(s.plane));
  vec4 a = lo, b = hi;
  for (int turn = 0; turn < 3; turn++) {
    quantise(a, range);
    vec4 ca = codeOf, va = valueOf;
    quantise(b, range);
    vec4 cb = codeOf, vb = valueOf;
    if (dot(va.xyz, vec3(1.0)) > dot(vb.xyz, vec3(1.0))) {
      vec4 t = ca; ca = cb; cb = t;
      t = va; va = vb; vb = t;
    }
    float err = assign(va, vb, m, count * (1.0 - vec4(own)));
    uvec2 ids = chosen, ids2 = uvec2(0u);
    if (s.plane < 4) {
      err += assign(va, vb, m, count * vec4(own));
      ids2 = chosen;
    }
    if (err < s.err) { s.err = err; s.a = ca; s.b = cb; s.ids = ids; s.ids2 = ids2; }
    if (s.err == 0.0 || turn == 2) break;
    if (refit(s.ids, m)) {
      a = pick(fitLo, a, own);
      b = pick(fitHi, b, own);
    }
    if (s.plane < 4 && refit(s.ids2, m)) {
      a = pick(a, fitLo, own);
      b = pick(b, fitHi, own);
    }
  }
  if (s.err < kept.err) kept = s;
}

uint packTrits(uint t0, uint t1, uint t2, uint t3, uint t4) {
  uint c = t2 * 16u + t1 * 4u + t0;
  if (t2 == 2u) c = t1 == 2u ? 12u + t0 : 3u + t0 * 4u + t1 * 16u;
  if (t4 < 2u) return c + t3 * 32u + t4 * 128u;
  if (t3 < 2u) return c + 0x60u + t3 * 128u;
  return (c / 4u) * 32u + 0x1cu + (c & 3u);
}

uint packQuints(uint q0, uint q1, uint q2) {
  if (q0 == 4u && q1 == 4u) return q2 == 4u ? 7u : 6u + q2 * 8u;
  uint c = q1 == 4u ? q0 * 8u + 5u : q1 * 8u + q0;
  if (q2 < 4u) return q2 * 32u + c;
  return (6u - (c & 6u)) * 16u + (c & 0x18u) + 6u + (c & 1u);
}

void putEndpoints(int values) {
  uvec4 a = uvec4(kept.a), b = uvec4(kept.b);
  uint low = (1u << kept.bits) - 1u, n = kept.bits;
  int group = kept.quints ? 3 : 5;
  for (int start = 0; start < values; start += group) {
    uint v[5] = uint[5](0u, 0u, 0u, 0u, 0u);
    for (int i = 0; i < group && start + i < values; i++) {
      int at = start + i;
      v[i] = (at & 1) == 1 ? b[at >> 1] : a[at >> 1];
    }
    uint pack = kept.quints ? packQuints(v[0] >> n, v[1] >> n, v[2] >> n)
      : packTrits(v[0] >> n, v[1] >> n, v[2] >> n, v[3] >> n, v[4] >> n);
    for (int i = 0; i < group && start + i < values; i++) {
      put(v[i] & low, n);
      uint share = kept.quints ? (i == 0 ? 3u : 2u) : (i == 2 || i == 4 ? 1u : 2u);
      put(pack & ((1u << share) - 1u), share);
      pack >>= share;
    }
  }
}

void putWeight(uint at, uint k, uint bits) {
  uint turnedBits = ((k & 1u) * 8u + (k & 2u) * 2u + (k & 4u) / 2u + (k & 8u) / 8u) >> (4u - bits);
  cursor = 128u - at - bits;
  put(turnedBits, bits);
}

void encodeBlock(vec4 count) {
  bool same = true, solid = true;
  for (int i = 0; i < 16; i++) {
    same = same && px[i] == px[0];
    solid = solid && px[i].w == 255.0;
  }
  begin();
  if (same) {
    uvec4 c = uvec4(px[0]) * 257u;
    words = uint[4](0xfffffdfcu, 0xffffffffu, c.x + c.y * 65536u, c.z + c.w * 65536u);
    return;
  }
  vec4 none = vec4(0.0), mask = vec4(1.0);
  if (solid) { mask.w = 0.0; count.w = 0.0; }
  principal(mask);
  int apart = count.z == 0.0 ? 1 : apartChannel();
  kept = Astc(WORST, 0u, 0u, false, 0u, 4, none, none, uvec2(0u), uvec2(0u));
  Astc one = Astc(WORST, solid ? 0x242u : 0x53u, 6u, false, solid ? 15u : 7u, 4, none, none, uvec2(0u), uvec2(0u));
  Astc two = Astc(WORST, 0x442u, solid ? 5u : 4u, solid, 3u, solid ? apart : 3, none, none, uvec2(0u), uvec2(0u));
  Astc form = one;
  vec4 range = RANGE192, a = lineLo, b = lineHi;
  for (int turn = 0; turn < 2; turn++) {
    if (turn == 1) {
      if (kept.err == 0.0) break;
      bvec4 own = equal(ivec4(0, 1, 2, 3), ivec4(two.plane));
      principal(pick(mask, none, own));
      vec4 lo = vec4(255.0), hi = none;
      for (int i = 0; i < 16; i++) {
        lo = min(lo, px[i]);
        hi = max(hi, px[i]);
      }
      form = two;
      range = solid ? RANGE160 : RANGE48;
      a = pick(lineLo, lo, own);
      b = pick(lineHi, hi, own);
    }
    tryBlock(form, range, a, b, count);
  }
  put(kept.mode, 11u);
  put(0u, 2u);
  put(solid ? 8u : 12u, 4u);
  putEndpoints(solid ? 6 : 8);
  uint bits = kept.m == 15u ? 4u : kept.m == 7u ? 3u : 2u;
  if (kept.plane == 4) {
    for (int i = 0; i < 16; i++) putWeight(uint(i) * bits, indexAt(kept.ids, i), bits);
    return;
  }
  for (int i = 0; i < 16; i++) {
    putWeight(uint(i * 2) * bits, indexAt(kept.ids, i), bits);
    putWeight(uint(i * 2 + 1) * bits, indexAt(kept.ids2, i), bits);
  }
  cursor = 126u - 32u * bits;
  put(uint(kept.plane), 2u);
}

void main() {
  gather(ivec2(gl_FragCoord.xy) + ivec2(0, first));
#ifdef NORMAL
  for (int i = 0; i < 16; i++) px[i] = vec4(px[i].xy, 0.0, 255.0);
  encodeBlock(vec4(1.0, 1.0, 0.0, 0.0));
#else
  encodeBlock(vec4(1.0, 1.0, 1.0, ALPHA_WEIGHT));
#endif
  store();
}
` as string;
