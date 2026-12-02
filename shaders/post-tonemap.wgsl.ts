// Tone mapping operators for the output pass. Every constant comes from
// src/render/post-tonemap.ts, which also holds the CPU reference
// implementations the tests check.
//
// Ported code, full notices in THIRD_PARTY_NOTICES.md: pbrNeutral translated
// from GLSL into WGSL from Khronos's reference implementation
// (PBR_Neutral/pbrNeutral.glsl), Apache License 2.0, Copyright 2024 The
// Khronos Group, Inc.; acesFitted from Baking Lab's ACES.hlsl, MIT License,
// Copyright (c) 2016 MJP; agx from the minimal AgX of Benjamin Wrensch, MIT
// License, Copyright (c) 2024 Missing Deadlines (Benjamin Wrensch).

import {
  ACES_FIT, ACES_INPUT_WGSL, ACES_OUTPUT_WGSL, AGX_INSET_COLUMNS, AGX_MAX_EV, AGX_MIN_EV, AGX_OUTSET_COLUMNS, AGX_POLY,
  NEUTRAL_DESATURATION, NEUTRAL_START_COMPRESSION, TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, wgslFloat, wgslMat3,
} from '../src/render/post-tonemap.ts';

const f = wgslFloat;
const [A, B, C, D, E] = ACES_FIT;
const P = AGX_POLY.map(f);

const tonemap: string = /* wgsl */ `
const TM_LINEAR: u32 = ${TONEMAP_LINEAR}u;
const TM_ACES: u32 = ${TONEMAP_ACES}u;
const TM_AGX: u32 = ${TONEMAP_AGX}u;

// Khronos PBR Neutral tone mapper (reference implementation, Khronos 2024).
fn pbrNeutral(c: vec3f) -> vec3f {
  let startCompression = ${f(NEUTRAL_START_COMPRESSION)};
  let desaturation = ${f(NEUTRAL_DESATURATION)};
  let x = min(c.r, min(c.g, c.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  var color = c - offset;
  let peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) { return color; }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3f(newPeak), g);
}

// ACES fitted (Stephen Hill, BakingLab): RRT + sRGB ODT approximation.
fn acesFitted(c: vec3f) -> vec3f {
  let v = ${ACES_INPUT_WGSL} * c;
  let a = v * (v + ${f(A)}) - ${f(B)};
  let b = v * (${f(C)} * v + ${f(D)}) + ${f(E)};
  return clamp(${ACES_OUTPUT_WGSL} * (a / b), vec3f(0.0), vec3f(1.0));
}

// AgX base (Sobotka), minimal polynomial fit (Wrensch 2023); returns linear display RGB.
fn agx(c: vec3f) -> vec3f {
  let v = ${wgslMat3(AGX_INSET_COLUMNS)} * c;
  let l = clamp(log2(max(v, vec3f(1e-10))), vec3f(${f(AGX_MIN_EV)}), vec3f(${f(AGX_MAX_EV)}));
  let x = (l - ${f(AGX_MIN_EV)}) / ${f(AGX_MAX_EV - AGX_MIN_EV)};
  let p = ((((((${P[0]} * x + ${P[1]}) * x + ${P[2]}) * x + ${P[3]}) * x + ${P[4]}) * x + ${P[5]}) * x + ${P[6]});
  let o = ${wgslMat3(AGX_OUTSET_COLUMNS)} * p;
  return pow(clamp(o, vec3f(0.0), vec3f(1.0)), vec3f(2.2));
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
