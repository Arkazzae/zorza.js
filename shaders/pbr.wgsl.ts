// Metallic-roughness GGX (Filament / glTF reference terms).

export default /* wgsl */ `
const PI: f32 = 3.14159265359;
// Below this the GGX lobe is a numeric spike that aliases badly.
const MIN_ROUGHNESS: f32 = 0.045;

fn D_GGX(NoH: f32, a: f32) -> f32 {
  let a2 = a * a;
  let f = (NoH * a2 - NoH) * NoH + 1.0;
  return a2 / (PI * f * f);
}

// Height-correlated Smith visibility, already divided by 4·NoL·NoV.
fn V_SmithGGXCorrelated(NoV: f32, NoL: f32, a: f32) -> f32 {
  let a2 = a * a;
  let gv = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);
  let gl = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}

fn F_Schlick(f0: vec3f, VoH: f32) -> vec3f {
  let f = pow(1.0 - VoH, 5.0);
  return f0 + (vec3f(1.0) - f0) * f;
}

// Analytic split-sum environment BRDF (Karis, "Physically Based Shading on Mobile").
fn envBRDFApprox(f0: vec3f, roughness: f32, NoV: f32) -> vec3f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = roughness * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  let ab = vec2f(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}

// Geometric specular antialiasing (Tokuyoshi & Kaplanyan 2019, Filament form):
// widens roughness where the normal varies quickly across the pixel.
fn specularAA(n: vec3f, perceptualRoughness: f32) -> f32 {
  let du = dpdx(n);
  let dv = dpdy(n);
  let variance = 0.25 * (dot(du, du) + dot(dv, dv));
  let kernel = min(2.0 * variance, 0.18);
  let a = perceptualRoughness * perceptualRoughness;
  return sqrt(sqrt(clamp(a * a + kernel, 0.0, 1.0)));
}
`;
