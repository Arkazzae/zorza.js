// The antialiasing passes on WebGL 2: shaders/antialias.wgsl.ts line for line, in gl_FragCoord texels (rows from the
// bottom; the filters treat up and down alike), after the declarations of src/render/gl/screen-chain.ts
// composeGlEffectPass.

const COMMON = `
ivec2 limit() { return ivec2(screenRects[1].xy) - ivec2(1); }
vec4 texel(ivec2 p) { return texelFetch(sceneColor, clamp(p, ivec2(0), limit()), 0); }
`;

export const fxaa: string = `${COMMON}
float luma(vec4 c) { return dot(c.rgb, vec3(0.299, 0.587, 0.114)); }
float at(ivec2 p) { return luma(texel(p)); }
vec4 tap(vec2 q) {
  return textureLod(sceneColor, clamp(q, vec2(0.5), screenRects[1].xy - vec2(0.5)) / vec2(textureSize(sceneColor, 0)), 0.0);
}
const float STEPS[12] = float[12](1.0, 1.0, 1.0, 1.0, 1.0, 1.5, 2.0, 2.0, 2.0, 2.0, 4.0, 8.0);

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = texel(p);
  float m = luma(c);
  float n = at(p + ivec2(0, -1));
  float s = at(p + ivec2(0, 1));
  float w = at(p + ivec2(-1, 0));
  float e = at(p + ivec2(1, 0));
  float top = max(m, max(max(n, s), max(w, e)));
  float contrast = top - min(m, min(min(n, s), min(w, e)));
  if (contrast < max(screenParams[0].z, top * screenParams[0].y) || contrast <= 0.0) {
    fragColor = c;
    return;
  }
  float nw = at(p + ivec2(-1, -1));
  float ne = at(p + ivec2(1, -1));
  float sw = at(p + ivec2(-1, 1));
  float se = at(p + ivec2(1, 1));
  float around = (2.0 * (n + s + w + e) + nw + ne + sw + se) / 12.0;
  float detail = smoothstep(0.0, 1.0, clamp(abs(around - m) / contrast, 0.0, 1.0));
  float under = detail * detail * screenParams[0].x;
  bool horizontal = abs(nw - 2.0 * w + sw) + 2.0 * abs(n - 2.0 * m + s) + abs(ne - 2.0 * e + se)
    >= abs(nw - 2.0 * n + ne) + 2.0 * abs(w - 2.0 * m + e) + abs(sw - 2.0 * s + se);
  float before = horizontal ? n : w;
  float after = horizontal ? s : e;
  bool back = abs(before - m) >= abs(after - m);
  vec2 across = (horizontal ? vec2(0.0, 1.0) : vec2(1.0, 0.0)) * (back ? -1.0 : 1.0);
  vec2 along = horizontal ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  float gradient = 0.25 * max(abs(before - m), abs(after - m));
  float level = 0.5 * (m + (back ? before : after));
  vec2 centre = vec2(p) + vec2(0.5);
  vec2 edge = centre + across * 0.5;
  float toStart = 0.0, toEnd = 0.0, start = 0.0, end = 0.0;
  bool startFound = false, endFound = false;
  for (int i = 0; i < 12; i++) {
    if (!startFound) {
      toStart += STEPS[i];
      start = luma(tap(edge - along * toStart)) - level;
      startFound = abs(start) >= gradient;
    }
    if (!endFound) {
      toEnd += STEPS[i];
      end = luma(tap(edge + along * toEnd)) - level;
      endFound = abs(end) >= gradient;
    }
    if (startFound && endFound) break;
  }
  float nearest = toStart < toEnd ? start : end;
  float offset = 0.0;
  if ((nearest < 0.0) != (m - level < 0.0)) offset = 0.5 - min(toStart, toEnd) / (toStart + toEnd);
  offset = max(offset, under);
  vec4 result = tap(centre + across * offset);
  if (TRANSPARENT) fragColor = vec4(result.a > 0.0 ? result.rgb / result.a * c.a : vec3(0.0), c.a);
  else fragColor = vec4(result.rgb, c.a);
}
`;

const LUMA = `
float at(ivec2 p) { return dot(texel(p).rgb, vec3(0.2126, 0.7152, 0.0722)); }
`;

export const smaaEdges: string = `${COMMON}${LUMA}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float m = at(p);
  float l = at(p + ivec2(-1, 0));
  float t = at(p + ivec2(0, -1));
  vec2 delta = abs(vec2(m - l, m - t));
  vec2 edges = step(vec2(screenParams[0].x), delta);
  if (edges.x + edges.y > 0.0) {
    float r = abs(m - at(p + ivec2(1, 0)));
    float b = abs(m - at(p + ivec2(0, 1)));
    float ll = abs(l - at(p + ivec2(-2, 0)));
    float tt = abs(t - at(p + ivec2(0, -2)));
    float most = max(max(delta.x, delta.y), max(r, b));
    edges *= step(vec2(max(most, ll), max(most, tt)), 2.0 * delta);
  }
  fragColor = vec4(edges, 0.0, 0.0);
}
`;

export const smaaWeights: string = `
const int SEARCH = 16;
vec2 edge(ivec2 p) {
  if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, ivec2(screenRects[2].xy)))) return vec2(0.0);
  return step(vec2(0.5), texelFetch(screenInput0, p, 0).rg);
}
vec2 piece(float x0, float h0, float x1, float h1, float start) {
  float a = max(x0, start);
  float b = min(x1, start + 1.0);
  if (b <= a) return vec2(0.0);
  float u = mix(h0, h1, (a - x0) / (x1 - x0));
  float w = mix(h0, h1, (b - x0) / (x1 - x0));
  if (u * w >= 0.0) {
    float area = 0.5 * (u + w) * (b - a);
    return vec2(max(area, 0.0), max(-area, 0.0));
  }
  float cut = u / (u - w) * (b - a);
  float first = 0.5 * u * cut;
  float second = 0.5 * w * (b - a - cut);
  return vec2(max(first, 0.0) + max(second, 0.0), max(-first, 0.0) + max(-second, 0.0));
}
vec2 coverage(float e1, float e2, float d1, float d2) {
  float run = d1 + d2 + 1.0;
  if (e1 * e2 < 0.0) return piece(0.0, e1, run, e2, d1);
  return piece(0.0, e1, 0.5 * run, 0.0, d1) + piece(0.5 * run, 0.0, run, e2, d1);
}
vec2 weights(ivec2 p, ivec2 along, ivec2 across, vec2 mine, vec2 crossing) {
  ivec2 start = p;
  int d1 = 0;
  while (d1 < SEARCH && dot(edge(start), crossing) + dot(edge(start - across), crossing) == 0.0 && dot(edge(start - along), mine) > 0.0) {
    start -= along;
    d1++;
  }
  ivec2 end = p;
  int d2 = 0;
  while (d2 < SEARCH && dot(edge(end + along), crossing) + dot(edge(end + along - across), crossing) == 0.0 && dot(edge(end + along), mine) > 0.0) {
    end += along;
    d2++;
  }
  float e1 = 0.5 * (dot(edge(start), crossing) - dot(edge(start - across), crossing));
  float e2 = 0.5 * (dot(edge(end + along), crossing) - dot(edge(end + along - across), crossing));
  if (e1 == 0.0 && e2 == 0.0) return vec2(0.0);
  return coverage(e1, e2, float(d1), float(d2));
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 e = edge(p);
  vec4 result = vec4(0.0);
  if (e.y > 0.0) result.xy = weights(p, ivec2(1, 0), ivec2(0, 1), vec2(0.0, 1.0), vec2(1.0, 0.0));
  if (e.x > 0.0) result.zw = weights(p, ivec2(0, 1), ivec2(1, 0), vec2(1.0, 0.0), vec2(0.0, 1.0));
  fragColor = result;
}
`;

export const smaaBlend: string = `${COMMON}
vec4 weight(ivec2 p) {
  if (any(greaterThan(p, limit()))) return vec4(0.0);
  return texelFetch(screenInput0, p, 0);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = texel(p);
  vec4 own = weight(p);
  vec2 vertical = vec2(own.r, weight(p + ivec2(0, 1)).g);
  vec2 horizontal = vec2(own.b, weight(p + ivec2(1, 0)).a);
  bool sideways = max(horizontal.x, horizontal.y) > max(vertical.x, vertical.y);
  vec2 w = sideways ? horizontal : vertical;
  float sum = w.x + w.y;
  if (sum <= 0.0) {
    fragColor = c;
    return;
  }
  ivec2 side = sideways ? ivec2(1, 0) : ivec2(0, 1);
  vec4 a = mix(c, texel(p - side), w.x);
  vec4 b = mix(c, texel(p + side), w.y);
  vec4 result = (a * w.x + b * w.y) / sum;
  if (TRANSPARENT) fragColor = vec4(result.a > 0.0 ? result.rgb / result.a * c.a : vec3(0.0), c.a);
  else fragColor = vec4(result.rgb, c.a);
}
`;
