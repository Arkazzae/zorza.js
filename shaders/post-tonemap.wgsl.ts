// Tone mapping operators for the output pass. Every constant comes from
// src/render/material-layout.ts, which also holds the CPU reference
// implementations the tests check.

import {
  ACES_NUMERATOR, ACES_DENOMINATOR, ACES_INPUT_WGSL, ACES_OUTPUT_WGSL, AGX_INSET_COLUMNS, AGX_OUTSET_COLUMNS,
  AGX_SLOPE, AGX_SHADOW_STOPS, AGX_LIGHT_STOPS, AGX_TOE_POWER, AGX_SHOULDER_POWER,
  TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, wgslFloat, wgslMat3,
} from '../src/render/material-layout.ts';

const f = wgslFloat;
const [n2, n1, n0] = ACES_NUMERATOR.map(f);
const [d2, d1] = ACES_DENOMINATOR.map(f);

const tonemap: string = /* wgsl */ `
const TM_LINEAR: u32 = ${TONEMAP_LINEAR}u;
const TM_ACES: u32 = ${TONEMAP_ACES}u;
const TM_AGX: u32 = ${TONEMAP_AGX}u;

// Distances below peak brightness scale together during highlight compression.
fn pbrNeutral(c: vec3f) -> vec3f {
  let high = max(c.x, max(c.y, c.z));
  let toe = min(0.0, min(c.x, min(c.y, c.z)) - 0.08);
  let dark = 0.04 - toe * toe / 0.16;
  let peak = high - dark;
  if (peak <= 0.76) { return c - dark; }
  let excess = peak - 0.76;
  let white = 0.76 + 0.24 * (excess / (0.24 + excess));
  let chroma = (white / peak) / (1.0 + 0.15 * (peak - white));
  return white - (high - c) * chroma;
}

fn acesFitted(c: vec3f) -> vec3f {
  let light = ${ACES_INPUT_WGSL} * c;
  let t = light / (1.0 + light);
  let curve = ((${n2} * t + ${n1}) * t + ${n0}) / ((${d2} * t + ${d1}) * t + 1.0);
  return saturate(${ACES_OUTPUT_WGSL} * curve);
}

fn agx(c: vec3f) -> vec3f {
  let light = ${wgslMat3(AGX_INSET_COLUMNS)} * c;
  let stops = log2(max(light, vec3f(1e-10)) / 0.18);
  let toe = stops < vec3f(0.0);
  let slope = ${f(AGX_SLOPE)};
  let span = select(vec3f(${f(AGX_LIGHT_STOPS)}), vec3f(${f(AGX_SHADOW_STOPS)}), toe);
  let power = select(vec3f(${f(AGX_SHOULDER_POWER)}), vec3f(${f(AGX_TOE_POWER)}), toe);
  let bend = select(vec3f(${f((2 * AGX_SLOPE * AGX_LIGHT_STOPS) ** AGX_SHOULDER_POWER - 1)}),
                    vec3f(${f((2 * AGX_SLOPE * AGX_SHADOW_STOPS) ** AGX_TOE_POWER - 1)}), toe);
  let u = min(abs(stops) / span, vec3f(1.0));
  let curve = 0.5 + sign(stops) * slope * span * u / pow(1.0 + bend * pow(u, power), 1.0 / power);
  return pow(saturate(${wgslMat3(AGX_OUTSET_COLUMNS)} * curve), vec3f(2.2));
}

fn toneMap(c: vec3f, mode: u32) -> vec3f {
  switch mode {
    case TM_LINEAR: { return c; }
    case TM_ACES: { return acesFitted(c); }
    case TM_AGX: { return agx(c); }
    default: { return pbrNeutral(c); }
  }
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

fn sceneToDisplay(hdr: vec3f, exposure: f32, mode: u32) -> vec3f {
  let exposed = max(hdr * exposure, vec3f(0.0));
  return linearToSrgb(clamp(toneMap(exposed, mode), vec3f(0.0), vec3f(1.0)));
}
`;

/** Colour conversion inside forward fragments in a scene with display-space fog. */
export const DISPLAY_SURFACE_WGSL: string = `${tonemap}
fn displaySurface(hdr: vec3f) -> vec3f {
  return sceneToDisplay(hdr, frame.exposure.x, u32(frame.post.z));
}
`;

export default tonemap;
