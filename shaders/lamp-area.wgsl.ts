// Rectangular area lights (src/lights/area.ts): the diffuse term from the polygon's exact form factor with horizon
// clipping (Lambert's sum over the edges), the specular term through linearly transformed cosines (E. Heitz, J. Dupuy,
// S. Hill and D. Neubelt, "Real-Time Polygonal-Light Shading with Linearly Transformed Cosines", SIGGRAPH 2016), with
// the table tools/fit-ltc.ts fits from the engine's GGX. src/lights/area-math.ts is the CPU twin. Header numbers: half
// width, half height, 1 for two-sided. The light's colour is its intensity straight ahead: the rectangle's radiance is
// that over its area.
//
// The patches hand the values only some forward texts have (KHR_materials_specular's f90 and dielectric f0, the clear
// coat) to the area term through private variables; a text without them is not patched.

export const LAMP_AREA_WGSL: { readonly declarations: string; readonly patches: readonly (readonly [string, string])[] } = {
  declarations: /* wgsl */ `
var<private> lampF90: f32 = 1.0;
var<private> lampDielectric: f32 = DIELECTRIC_F0;
var<private> lampCoatN: vec3f;
var<private> lampCoatR: f32 = -1.0;
var<private> lampCoatLight: vec3f;

fn lampEdge(a: vec3f, b: vec3f) -> f32 {
  let x = a * inverseSqrt(max(dot(a, a), 1e-12));
  let y = b * inverseSqrt(max(dot(b, b), 1e-12));
  let c = cross(x, y);
  let s = length(c);
  if (s < 1e-6) { return 0.0; }
  return atan2(s, dot(x, y)) / s * c.z;
}

// A polygon above the horizon z = 0: what the quad leaves of itself, at most five corners (six where rounding puts the
// quad's corners on alternate sides).
struct LampPoly { p: array<vec3f, 6>, n: u32 }

fn lampClip(q: mat4x3f) -> LampPoly {
  var out: LampPoly;
  for (var i = 0u; i < 4u; i++) {
    let a = q[i];
    let b = q[(i + 1u) & 3u];
    if (a.z > 0.0) { out.p[out.n] = a; out.n++; }
    if ((a.z > 0.0) != (b.z > 0.0)) { out.p[out.n] = a + (b - a) * (a.z / (a.z - b.z)); out.n++; }
  }
  return out;
}

// The integral of cos θ / π over a convex polygon's solid angle, clipped at the horizon z = 0.
fn lampForm(q: LampPoly) -> f32 {
  var sum = 0.0;
  var exit = vec3f(0.0);
  var entry = vec3f(0.0);
  var clipped = false;
  for (var i = 0u; i < q.n; i++) {
    let a = q.p[i];
    let b = q.p[select(i + 1u, 0u, i + 1u == q.n)];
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

// The GGX lobe of roughness r seen at NoV, over the polygon q in the frame of its normal and view: rgb weighted by f0 and
// f90. q is already clipped at the surface's horizon: the fitted distribution reaches below it, where the lobe is not.
fn lampSpecular(table: u32, r: f32, NoV: f32, f0: vec3f, f90: f32, q: LampPoly) -> vec3f {
  let at = vec2f(clamp(r, 0.0, 1.0), sqrt(clamp(1.0 - NoV, 0.0, 1.0))) * 31.0;
  let c = min(vec2u(at), vec2u(30u));
  let t = at - vec2f(c);
  let i = table + (c.y * 32u + c.x) * 2u;
  let m = mix(mix(lampData(i), lampData(i + 2u), t.x), mix(lampData(i + 64u), lampData(i + 66u), t.x), t.y);
  let n = mix(mix(lampData(i + 1u), lampData(i + 3u), t.x), mix(lampData(i + 65u), lampData(i + 67u), t.x), t.y).xy;
  var moved: LampPoly;
  moved.n = q.n;
  for (var k = 0u; k < q.n; k++) {
    let p = q.p[k];
    moved.p[k] = vec3f(m.x * p.x + m.y * p.z, m.z * p.y, m.w * p.x + p.z);
  }
  return (f0 * n.x + (vec3f(f90) - f0) * n.y) * lampForm(moved);
}

// The quad q in the frame of the normal n, x towards the view v.
fn lampLocal(q: mat4x3f, n: vec3f, v: vec3f) -> mat4x3f {
  var t = v - n * dot(n, v);
  if (dot(t, t) < 1e-8) { t = cross(n, select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(n.x) > 0.7)); }
  t = normalize(t);
  let b = cross(n, t);
  var out: mat4x3f;
  for (var k = 0u; k < 4u; k++) { out[k] = q[k] * mat3x3f(t, b, n); }
  return out;
}

fn lampIsArea(light: Light) -> bool {
  return lampData(light.info.x >> 8u).w == 65536.0;
}

fn lampArea(light: Light, toLight: vec3f, d2: f32, N: vec3f, V: vec3f, NoV: f32, roughness: f32, footprint: f32, f0: vec3f, diffuseColor: vec3f, ms: vec3f) -> vec3f {
  let at = light.info.x >> 8u;
  let h = lampData(at);
  let data = lampData(at + 1u);
  if (h.z == 0.0 && dot(light.dir.xyz, toLight) >= 0.0) { return vec3f(0.0); }
  let axes = lampFrame(light.dir.xyz, data.xyz);
  let right = axes[0] * h.x;
  let up = axes[1] * h.y;
  let quad = mat4x3f(toLight - right - up, toLight + right - up, toLight + right + up, toLight - right + up);
  let table = u32(data.w);
  let x = d2 / (light.posRange.w * light.posRange.w);
  let window = clamp(1.0 - x * x, 0.0, 1.0);
  let radiance = light.color.rgb * (window * window * layerIntensity(light.info.y) / (4.0 * h.x * h.y));
  let q = lampClip(lampLocal(quad, N, V));
  let a = roughness * roughness;
  let diffuse = diffuseColor * ((1.0 - lampDielectric) * lampForm(q));
  let specular = lampSpecular(table, footprintRoughness(a, footprint), NoV, f0, lampF90, q) * ms;
  if (lampCoatR >= 0.0) {
    let cv = max(dot(lampCoatN, V), 1e-4);
    lampCoatLight += lampSpecular(table, footprintRoughness(lampCoatR * lampCoatR, footprint), cv, vec3f(DIELECTRIC_F0), 1.0, lampClip(lampLocal(quad, lampCoatN, V))) * radiance;
  }
  return (diffuse + specular) * radiance;
}
`,
  patches: [
    ['  let f90 = mix(s.specular.a, 1.0, s.metallic);\n', '  let f90 = mix(s.specular.a, 1.0, s.metallic);\n  lampF90 = f90;\n'],
    ['  let d0Max = max(s.specular.r, max(s.specular.g, s.specular.b));\n', '  let d0Max = max(s.specular.r, max(s.specular.g, s.specular.b));\n  lampDielectric = d0Max;\n'],
    ['  var coatDirect = vec3f(0.0);\n', '  var coatDirect = vec3f(0.0);\n  lampCoatN = s.coatN;\n  lampCoatR = s.coat.y;\n'],
    ['direct + s.emissive, coatDirect)', 'direct + s.emissive, coatDirect + lampCoatLight)'],
    ['coatDirect + coatEnvironment(', 'coatDirect + lampCoatLight + coatEnvironment('],
  ],
};
