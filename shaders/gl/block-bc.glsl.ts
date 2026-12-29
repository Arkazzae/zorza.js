// The GLSL ES 3.00 twin of shaders/block-bc.wgsl.ts, which explains it, after block-fit.glsl.ts: BC7 blocks, or with
// BC5 defined, BC5 blocks. A change here belongs there too.

export default /* glsl */ `
float weightOf(float k, float m) {
  return floor((64.0 * k + floor(m * 0.5)) / m + 0.01);
}

vec4 blend(vec4 a, vec4 b, float w) {
  return floor(((64.0 - w) * a + w * b + 32.0) / 64.0);
}

#ifndef BC5
const vec3 CODE8 = vec3(255.0, 1.0, 256.0);
const vec3 CODE7 = vec3(127.0, 2.0, 64.0);
const vec3 CODE6 = vec3(63.0, 4.0, 16.0);
const vec3 CODE5 = vec3(31.0, 8.0, 4.0);

vec4 expand(vec4 q, vec3 code) {
  return q * code.y + floor(q / code.z);
}

vec4 nearestCode(vec4 v, vec3 code) {
  vec4 q = round(v * code.x / 255.0), best = q, least = abs(expand(q, code) - v);
  for (int s = -1; s <= 1; s += 2) {
    vec4 k = clamp(q + float(s), 0.0, code.x), d = abs(expand(k, code) - v);
    best = pick(best, k, lessThan(d, least));
    least = min(least, d);
  }
  return best;
}

struct Split {
  float err;
  uint mode;
  uint indexMode;
  uint rotation;
  vec4 a;
  vec4 b;
  uvec2 colour;
  uvec2 alpha;
};
Split kept;

vec4 flatA, flatB;
float flatK;
float flatColour(vec3 code, float m) {
  vec4 v = px[0], q = nearestCode(v, code);
  float least = WORST;
  for (float k = 0.0; k < m * 0.5; k += 1.0) {
    float w = weightOf(k, m);
    vec4 a = q, b = q, off = vec4(WORST);
    for (int i = 0; i < 25; i++) {
      vec4 qa = clamp(q + float(i % 5) - 2.0, 0.0, code.x), qb = clamp(q + float(i / 5) - 2.0, 0.0, code.x);
      vec4 d = abs(blend(expand(qa, code), expand(qb, code), w) - v);
      bvec4 nearer = lessThan(d, off);
      a = pick(a, qa, nearer);
      b = pick(b, qb, nearer);
      off = min(off, d);
    }
    float err = dot(off.xyz, off.xyz);
    if (err < least) { least = err; flatA = a; flatB = b; flatK = k; }
  }
  return least;
}

void trySplit(int n, bool oneColour, bool oneAlpha, uint rotation) {
  bool five = n == 0;
  uint mode = five ? 5u : 4u, indexMode = n == 2 ? 1u : 0u;
  vec3 colourCode = five ? CODE7 : CODE5, alphaCode = five ? CODE8 : CODE6;
  float mc = n == 2 ? 7.0 : 3.0, ma = n == 1 ? 7.0 : 3.0;
  Split s = Split(WORST, mode, indexMode, rotation, vec4(0.0), vec4(0.0), uvec2(0u), uvec2(0u));
  float colourErr = WORST;
  if (oneColour) {
    colourErr = flatColour(colourCode, mc);
    s.a = flatA;
    s.b = flatB;
    s.colour = uvec2(uint(flatK) * 0x11111111u);
  } else {
    vec4 a = lineLo, b = lineHi;
    for (int turn = 0; turn < 3; turn++) {
      vec4 ca = nearestCode(a, colourCode), cb = nearestCode(b, colourCode);
      float err = assign(expand(ca, colourCode), expand(cb, colourCode), mc, vec4(1.0, 1.0, 1.0, 0.0));
      if (err < colourErr) { colourErr = err; s.a = ca; s.b = cb; s.colour = chosen; }
      if (colourErr == 0.0 || !refit(s.colour, mc)) break;
      a = fitLo;
      b = fitHi;
    }
  }
  if (colourErr >= kept.err) return;
  vec2 pair = vec2(255.0, 0.0);
  for (int i = 0; i < 16; i++) pair = vec2(min(pair.x, px[i].w), max(pair.y, px[i].w));
  float alphaErr = WORST;
  for (int turn = 0; turn < 3; turn++) {
    vec4 c = nearestCode(vec4(pair, 0.0, 0.0), alphaCode), v = expand(c, alphaCode);
    float err = assign(vec4(v.x), vec4(v.y), ma, vec4(0.0, 0.0, 0.0, 1.0));
    if (err < alphaErr) { alphaErr = err; s.a.w = c.x; s.b.w = c.y; s.alpha = chosen; }
    if (alphaErr == 0.0 || !refit(s.alpha, ma)) break;
    pair = vec2(fitLo.w, fitHi.w);
  }
  if (rotation == 0u) {
    if (oneAlpha && alphaErr > 0.0) return;
    alphaErr *= ALPHA_WEIGHT;
  }
  s.err = colourErr + alphaErr;
  if (s.err < kept.err) kept = s;
}

void trySplits(int splits, bool oneAlpha, bool mayRotate) {
  int apart = 0;
  uint rotation = 0u;
  for (int turn = 0; turn < 2; turn++) {
    if (turn == 1) {
      if (!mayRotate || kept.err <= 16.0) break;
      for (int i = 0; i < 16; i++) {
        vec4 v = px[i];
        px[i] = apart == 0 ? v.wyzx : apart == 1 ? v.xwzy : v.xywz;
      }
      rotation = uint(apart + 1);
    }
    principal(vec4(1.0, 1.0, 1.0, 0.0));
    if (turn == 0) apart = apartChannel();
    bool oneColour = true;
    for (int i = 1; i < 16; i++) oneColour = oneColour && px[i].xyz == px[0].xyz;
    for (int n = 0; n < splits; n++) trySplit(n, oneColour, oneAlpha && turn == 0, rotation);
  }
}

void putIndices(uvec2 ids, uint bits) {
  put(indexAt(ids, 0), bits - 1u);
  for (int i = 1; i < 16; i++) put(indexAt(ids, i), bits);
}

uvec2 turned(uvec2 ids, uint m) {
  return uvec2(m * 0x11111111u) - ids;
}

void writeSplit() {
  Split s = kept;
  bool four = s.mode == 4u;
  uint colourBits = four ? 5u : 7u, alphaBits = four ? 6u : 8u;
  uint mc = s.indexMode == 1u ? 7u : 3u, ma = four && s.indexMode == 0u ? 7u : 3u;
  if (indexAt(s.colour, 0) > mc / 2u) {
    vec3 t = s.a.xyz;
    s.a.xyz = s.b.xyz;
    s.b.xyz = t;
    s.colour = turned(s.colour, mc);
  }
  if (indexAt(s.alpha, 0) > ma / 2u) {
    float t = s.a.w;
    s.a.w = s.b.w;
    s.b.w = t;
    s.alpha = turned(s.alpha, ma);
  }
  put(1u << s.mode, s.mode + 1u);
  put(s.rotation, 2u);
  if (four) put(s.indexMode, 1u);
  uvec4 a = uvec4(s.a), b = uvec4(s.b);
  for (int c = 0; c < 3; c++) { put(a[c], colourBits); put(b[c], colourBits); }
  put(a.w, alphaBits);
  put(b.w, alphaBits);
  uint colourWide = mc == 7u ? 3u : 2u, alphaWide = ma == 7u ? 3u : 2u;
  for (int n = 0; n < 2; n++) {
    bool ofColour = (s.indexMode == 0u) == (n == 0);
    putIndices(ofColour ? s.colour : s.alpha, ofColour ? colourWide : alphaWide);
  }
}

void encodeBlock() {
  bool oneColour = true, oneAlpha = true;
  for (int i = 1; i < 16; i++) {
    oneColour = oneColour && px[i].xyz == px[0].xyz;
    oneAlpha = oneAlpha && px[i].w == px[0].w;
  }
  float flatAlpha = px[0].w;
  bool oneValue = oneColour && oneAlpha;
  kept = Split(WORST, 6u, 0u, 0u, vec4(0.0), vec4(0.0), uvec2(0u), uvec2(0u));
  vec4 a6 = vec4(0.0), b6 = vec4(0.0);
  uvec2 ids6 = uvec2(0u);
  if (!oneValue) {
    principal(vec4(1.0));
    float err6 = WORST;
    vec4 lo = lineLo, hi = lineHi;
    for (int turn = 0; turn < 3; turn++) {
      for (int p = 0; p < 4; p++) {
        float lowA = float(p & 1), lowB = float(p >> 1), parity = float(uint(flatAlpha) & 1u);
        if (oneAlpha && (lowA != parity || lowB != parity)) continue;
        vec4 a = clamp(round((lo - lowA) * 0.5), 0.0, 127.0) * 2.0 + lowA;
        vec4 b = clamp(round((hi - lowB) * 0.5), 0.0, 127.0) * 2.0 + lowB;
        float err = assign(a, b, 15.0, vec4(1.0, 1.0, 1.0, ALPHA_WEIGHT));
        if (err < err6) { err6 = err; a6 = a; b6 = b; ids6 = chosen; }
      }
      if (err6 == 0.0 || !refit(ids6, 15.0)) break;
      lo = fitLo;
      hi = fitHi;
    }
    kept.err = err6;
  }
  if (kept.err > 0.0) {
    trySplits(oneValue ? 1 : 3, oneAlpha, oneAlpha && !oneColour && (flatAlpha == 0.0 || flatAlpha == 255.0));
    if (kept.mode != 6u) { writeSplit(); return; }
  }
  if (indexAt(ids6, 0) > 7u) {
    vec4 t = a6;
    a6 = b6;
    b6 = t;
    ids6 = turned(ids6, 15u);
  }
  uvec4 a = uvec4(a6), b = uvec4(b6);
  put(64u, 7u);
  for (int c = 0; c < 4; c++) { put(a[c] >> 1u, 7u); put(b[c] >> 1u, 7u); }
  put(a.x & 1u, 1u);
  put(b.x & 1u, 1u);
  putIndices(ids6, 4u);
}
#else
void encodeBlock() {
  vec2 low = vec2(255.0), high = vec2(0.0), lowIn = vec2(255.0), highIn = vec2(0.0);
  for (int i = 0; i < 16; i++) {
    vec2 v = px[i].xy;
    low = min(low, v);
    high = max(high, v);
    for (int c = 0; c < 2; c++) {
      if (v[c] > 0.0 && v[c] < 255.0) { lowIn[c] = min(lowIn[c], v[c]); highIn[c] = max(highIn[c], v[c]); }
    }
  }
  for (int c = 0; c < 2; c++) {
    float least = WORST, a = low[c], b = low[c];
    for (int n = 0; n < 9; n++) {
      float e0 = high[c] - float(n % 3), e1 = low[c] + float(n / 3), span = e0 - e1, err = 0.0;
      if (span <= 0.0) continue;
      for (int i = 0; i < 16; i++) {
        float v = px[i][c], t = clamp(round((v - e1) * 7.0 / span), 0.0, 7.0), d = e1 + t * span / 7.0 - v;
        err += d * d;
      }
      if (err < least) { least = err; a = e0; b = e1; }
    }
    if (highIn[c] >= lowIn[c]) {
      float span = highIn[c] - lowIn[c], err = 0.0;
      for (int i = 0; i < 16; i++) {
        float v = px[i][c], t = clamp(round((v - lowIn[c]) * 5.0 / max(span, 1.0)), 0.0, 5.0);
        float d = min(abs(lowIn[c] + t * span / 5.0 - v), min(v, 255.0 - v));
        err += d * d;
      }
      if (err < least) { a = lowIn[c]; b = highIn[c]; }
    }
    put(uint(a), 8u);
    put(uint(b), 8u);
    for (int i = 0; i < 16; i++) {
      float v = px[i][c];
      uint k = 0u;
      if (a > b) {
        uint t = uint(clamp(round((v - b) * 7.0 / (a - b)), 0.0, 7.0));
        k = t == 7u ? 0u : t == 0u ? 1u : 8u - t;
      } else {
        float t = clamp(round((v - a) * 5.0 / max(b - a, 1.0)), 0.0, 5.0), line = abs(a + t * (b - a) / 5.0 - v);
        k = t == 0.0 ? 0u : t == 5.0 ? 1u : uint(t) + 1u;
        if (v < line) k = 6u; else if (255.0 - v < line) k = 7u;
      }
      put(k, 3u);
    }
  }
}
#endif

void main() {
  gather(ivec2(gl_FragCoord.xy) + ivec2(0, first));
  begin();
  encodeBlock();
  store();
}
` as string;
