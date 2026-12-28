// The GLSL twin of shaders/lamp-area.wgsl.ts.

export const LAMP_AREA_GLSL: { readonly declarations: string; readonly patches: readonly (readonly [string, string])[] } = {
  declarations: /* glsl */ `
float lampF90 = 1.0;
float lampDielectric = DIELECTRIC_F0;
vec3 lampCoatN;
float lampCoatR = -1.0;
vec3 lampCoatLight = vec3(0.0);

float lampEdge(vec3 a, vec3 b) {
  vec3 x = a * inversesqrt(max(dot(a, a), 1e-12));
  vec3 y = b * inversesqrt(max(dot(b, b), 1e-12));
  vec3 c = cross(x, y);
  float s = length(c);
  if (s < 1e-6) { return 0.0; }
  return atan(s, dot(x, y)) / s * c.z;
}

struct LampPoly { vec3 p[6]; int n; };

LampPoly lampClip(mat4x3 q) {
  LampPoly result = LampPoly(vec3[6](vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0)), 0);
  for (int i = 0; i < 4; i++) {
    vec3 a = q[i];
    vec3 b = q[(i + 1) & 3];
    if (a.z > 0.0) { result.p[result.n] = a; result.n++; }
    if ((a.z > 0.0) != (b.z > 0.0)) { result.p[result.n] = a + (b - a) * (a.z / (a.z - b.z)); result.n++; }
  }
  return result;
}

float lampForm(LampPoly q) {
  float sum = 0.0;
  vec3 exit = vec3(0.0);
  vec3 entry = vec3(0.0);
  bool clipped = false;
  for (int i = 0; i < q.n; i++) {
    vec3 a = q.p[i];
    vec3 b = q.p[i + 1 == q.n ? 0 : i + 1];
    if (a.z > 0.0 && b.z > 0.0) {
      sum += lampEdge(a, b);
    } else if (a.z > 0.0) {
      exit = a + (b - a) * (a.z / (a.z - b.z));
      sum += lampEdge(a, exit);
      clipped = true;
    } else if (b.z > 0.0) {
      entry = a + (b - a) * (a.z / (a.z - b.z));
      sum += lampEdge(entry, b);
    }
  }
  if (clipped) { sum += lampEdge(exit, entry); }
  return abs(sum) * (0.5 / PI);
}

vec3 lampSpecular(uint table, float r, float NoV, vec3 f0, float f90, LampPoly q) {
  vec2 at = vec2(clamp(r, 0.0, 1.0), sqrt(clamp(1.0 - NoV, 0.0, 1.0))) * 31.0;
  uvec2 c = min(uvec2(at), uvec2(30u));
  vec2 t = at - vec2(c);
  uint i = table + (c.y * 32u + c.x) * 2u;
  vec4 m = mix(mix(lampData(i), lampData(i + 2u), t.x), mix(lampData(i + 64u), lampData(i + 66u), t.x), t.y);
  vec2 n = mix(mix(lampData(i + 1u), lampData(i + 3u), t.x), mix(lampData(i + 65u), lampData(i + 67u), t.x), t.y).xy;
  LampPoly moved = q;
  for (int k = 0; k < q.n; k++) {
    vec3 p = q.p[k];
    moved.p[k] = vec3(m.x * p.x + m.y * p.z, m.z * p.y, m.w * p.x + p.z);
  }
  return (f0 * n.x + (vec3(f90) - f0) * n.y) * lampForm(moved);
}

mat4x3 lampLocal(mat4x3 q, vec3 n, vec3 v) {
  vec3 t = v - n * dot(n, v);
  if (dot(t, t) < 1e-8) { t = cross(n, abs(n.x) > 0.7 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)); }
  t = normalize(t);
  vec3 b = cross(n, t);
  mat4x3 result;
  for (int k = 0; k < 4; k++) { result[k] = q[k] * mat3(t, b, n); }
  return result;
}

bool lampIsArea(Light light) {
  return lampData(light.info.x >> 8u).w == 65536.0;
}

vec3 lampArea(Light light, vec3 toLight, float d2, vec3 N, vec3 V, float NoV, float roughness, float footprint, vec3 f0, vec3 diffuseColor, vec3 ms) {
  uint at = light.info.x >> 8u;
  vec4 h = lampData(at);
  vec4 data = lampData(at + 1u);
  if (h.z == 0.0 && dot(light.dir.xyz, toLight) >= 0.0) { return vec3(0.0); }
  mat3 axes = lampFrame(light.dir.xyz, data.xyz);
  vec3 right = axes[0] * h.x;
  vec3 up = axes[1] * h.y;
  mat4x3 quad = mat4x3(toLight - right - up, toLight + right - up, toLight + right + up, toLight - right + up);
  uint table = uint(data.w);
  float x = d2 / (light.posRange.w * light.posRange.w);
  float window = clamp(1.0 - x * x, 0.0, 1.0);
  vec3 radiance = light.color.rgb * (window * window * layerIntensity(light.info.y) / (4.0 * h.x * h.y));
  LampPoly q = lampClip(lampLocal(quad, N, V));
  float a = roughness * roughness;
  vec3 diffuse = diffuseColor * ((1.0 - lampDielectric) * lampForm(q));
  vec3 specular = lampSpecular(table, footprintRoughness(a, footprint), NoV, f0, lampF90, q) * ms;
  if (lampCoatR >= 0.0) {
    float cv = max(dot(lampCoatN, V), 1e-4);
    lampCoatLight += lampSpecular(table, footprintRoughness(lampCoatR * lampCoatR, footprint), cv, vec3(DIELECTRIC_F0), 1.0, lampClip(lampLocal(quad, lampCoatN, V))) * radiance;
  }
  return (diffuse + specular) * radiance;
}
`,
  patches: [
    ['  float f90 = mix(s.specular.a, 1.0, s.metallic);\n', '  float f90 = mix(s.specular.a, 1.0, s.metallic);\n  lampF90 = f90;\n'],
    ['  float d0Max = max(s.specular.r, max(s.specular.g, s.specular.b));\n', '  float d0Max = max(s.specular.r, max(s.specular.g, s.specular.b));\n  lampDielectric = d0Max;\n'],
    ['  vec3 coatDirect = vec3(0.0);\n', '  vec3 coatDirect = vec3(0.0);\n  lampCoatN = s.coatN;\n  lampCoatR = s.coat.y;\n'],
    ['direct + s.emissive, coatDirect)', 'direct + s.emissive, coatDirect + lampCoatLight)'],
    ['coatDirect + coatEnvironment(', 'coatDirect + lampCoatLight + coatEnvironment('],
  ],
};
