// Output pass: the one full-screen pass to the canvas. A scene with display-space fog
// already supplies sRGB through its forward pass.
//   scene colour (dynamic-resolution sub-rectangle, bilinear; contrast-adaptive sharpening when
//   upscaled) → depth of field composite → bloom (energy-conserving mix) → vignette → exposure
//   (manual × automatic) → tone mapping → sRGB → 3D LUT → film grain → dither.
// Every stage after the scene tap is switched by a flag in the post uniform (post-settings.ts);
// with all flags off the arithmetic is exactly the pre-post-chain output pass.

import { editText } from './edit-text.ts';
import fullscreen from './fullscreen.wgsl.ts';
import tonemap from './post-tonemap.wgsl.ts';
import { FRAME_WGSL } from '../src/render/material-layout.ts';
import { POST_WGSL } from '../src/render/post-settings.ts';
import { OUTPUT_GROUP } from '../src/render/output-bindings.ts';
import { bindingsWgsl } from '../src/render/bindings.ts';
import {
  DEBUG_RAMP_BANDS, DEBUG_RAMP_DARK, DEBUG_RAMP_EV_MIN, DEBUG_RAMP_EV_SPAN, DEBUG_RAMP_HUES, wgslFloat,
} from '../src/render/material-layout.ts';

const hues = DEBUG_RAMP_HUES.map(h => `vec3f(${h.map(wgslFloat).join(', ')})`).join(', ');

const OUTPUT_WGSL: string = /* wgsl */ `
${FRAME_WGSL}
${POST_WGSL}
${fullscreen}
${bindingsWgsl(0, OUTPUT_GROUP)}
${tonemap}

fn sceneTap(uv: vec2f) -> vec3f {
  return textureSampleLevel(sceneColor, linearSampler, min(uv, post.sceneUv.zw), 0.0).rgb;
}

fn maxOf(c: vec3f) -> f32 { return max(c.r, max(c.g, c.b)); }

// Upscaling tap: bilinear samples on the scene grid with contrast-adaptive sharpening (after AMD
// FidelityFX CAS). It runs on exposed values in a reversible tone-mapped space (Karis,
// c / (1 + max(c))), so HDR highlights are weighted like midtones and do not ring, and the result
// is clamped to the min/max of the cross neighbourhood, which rules out overshoot.
fn sharpenedTap(uv: vec2f, expo: f32) -> vec3f {
  let t = 1.0 / post.sceneSize.xy;
  let k = max(expo, 1e-8);
  var c = sceneTap(uv) * k;
  var n = sceneTap(uv - vec2f(0.0, t.y)) * k;
  var w = sceneTap(uv - vec2f(t.x, 0.0)) * k;
  var e = sceneTap(uv + vec2f(t.x, 0.0)) * k;
  var s = sceneTap(uv + vec2f(0.0, t.y)) * k;
  c /= 1.0 + maxOf(c); n /= 1.0 + maxOf(n); w /= 1.0 + maxOf(w); e /= 1.0 + maxOf(e); s /= 1.0 + maxOf(s);
  let mn = min(c, min(min(n, w), min(e, s)));
  let mx = max(c, max(max(n, w), max(e, s)));
  let amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3f(1e-5)), vec3f(0.0), vec3f(1.0)));
  let lobe = amp * post.misc.z;
  let r = clamp((c + (n + w + e + s) * lobe) / (1.0 + 4.0 * lobe), mn, mx);
  return r / max(1.0 - maxOf(r), 1e-4) / k;
}

fn debugRamp(uv: vec2f) -> vec3f {
  let band = min(u32(uv.y * ${DEBUG_RAMP_BANDS}.0), ${DEBUG_RAMP_BANDS - 1}u);
  if (band == ${DEBUG_RAMP_BANDS - 1}u) { return vec3f(uv.x * ${wgslFloat(DEBUG_RAMP_DARK)}); }
  var hues = array<vec3f, ${DEBUG_RAMP_HUES.length}>(${hues});
  return hues[band] * exp2(${wgslFloat(DEBUG_RAMP_EV_MIN)} + ${wgslFloat(DEBUG_RAMP_EV_SPAN)} * uv.x);
}

// Interleaved gradient noise (Jimenez 2014), in [0, 1).
fn ign(p: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

// pcg3d (Jarzynski & Olano 2020) → [0, 1).
fn hash01(p: vec3u) -> f32 {
  var v = p * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> vec3u(16u);
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return f32(v.x >> 8u) * (1.0 / 16777216.0);
}

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let flags = post.mode.y;
  let debugRampOn = (flags & FLAG_DEBUG_RAMP) != 0u;
  let displayColor = (flags & FLAG_DISPLAY_COLOR) != 0u && !debugRampOn;
  var expo = select(frame.exposure.x, 1.0, displayColor);
  if ((flags & FLAG_AUTO_EXPOSURE) != 0u) { expo *= exposureState[1]; }
  let uv = v.uv * post.sceneUv.xy;
  var hdr: vec3f;
  if ((flags & FLAG_SHARPEN) != 0u) { hdr = sharpenedTap(uv, expo); } else { hdr = sceneTap(uv); }
  if ((flags & FLAG_DOF) != 0u) {
    // 4 bilinear taps half a texel apart: a 3×3 tent over the half-resolution result, which also
    // smooths the gather's per-pixel sampling noise. Premultiplied, so averaging cannot leak colour.
    let o = 0.5 / vec2f(textureDimensions(dofTex));
    let d = 0.25 * (textureSampleLevel(dofTex, linearSampler, v.uv + vec2f(-o.x, -o.y), 0.0)
      + textureSampleLevel(dofTex, linearSampler, v.uv + vec2f(o.x, -o.y), 0.0)
      + textureSampleLevel(dofTex, linearSampler, v.uv + vec2f(-o.x, o.y), 0.0)
      + textureSampleLevel(dofTex, linearSampler, v.uv + vec2f(o.x, o.y), 0.0));
    hdr = hdr * (1.0 - d.a) + d.rgb;
  }
  if ((flags & FLAG_BLOOM) != 0u) {
    hdr = mix(hdr, textureSampleLevel(bloomTex, linearSampler, v.uv, 0.0).rgb, post.bloom.x);
  }
  if (debugRampOn) { hdr = debugRamp(v.uv); }
  if ((flags & FLAG_VIGNETTE) != 0u) {
    // 1 at the centre, 1 − vignette in the corners, quartic in the aspect-corrected radius.
    let d = (v.uv - 0.5) * vec2f(post.misc.y, 1.0);
    let r2 = dot(d, d) / (0.25 * (post.misc.y * post.misc.y + 1.0));
    hdr *= 1.0 - post.grade.y * r2 * r2;
  }
  var srgb = hdr;
  if (!displayColor) { srgb = sceneToDisplay(hdr, expo, post.mode.x); }
  if ((flags & FLAG_LUT) != 0u) {
    let n = post.misc.x;
    let graded = textureSampleLevel(lutTex, linearSampler, srgb * ((n - 1.0) / n) + 0.5 / n, 0.0).rgb;
    srgb = mix(srgb, graded, post.grade.x);
  }
  let p = v.position.xy;
  if ((flags & FLAG_GRAIN) != 0u) {
    // Monochrome, triangular-distributed grain, strongest in the midtones like film.
    let q = vec2u(p);
    let g = hash01(vec3u(q, post.mode.z)) + hash01(vec3u(q, post.mode.z ^ 0x9e3779b9u)) - 1.0;
    let l = dot(srgb, vec3f(0.2126, 0.7152, 0.0722));
    srgb += g * post.grade.z * mix(0.35, 1.0, 4.0 * l * (1.0 - l));
  }
  if ((flags & FLAG_DITHER) != 0u) {
    // Triangular-PDF dither of ±amplitude LSB, static in screen space (no temporal accumulation
    // exists to average a moving pattern), so identical scene state gives an identical image.
    let noise = ign(p) + ign(p + vec2f(37.0, 17.0)) - 1.0;
    srgb += noise * (post.grade.w / 255.0);
  }
  return vec4f(srgb, 1.0);
}
`;
export default OUTPUT_WGSL;

/**
 * The output pass of a transparent canvas (EngineOptions.transparent): the scene was cleared to alpha 0 and holds
 * premultiplied colour, and the canvas is composited premultiplied. Each scene tap is made straight (black where
 * nothing was drawn), so every stage after it runs on the colour the opaque pass would see, and the pixel's own tap
 * gives the coverage the result is multiplied by. Bloom and depth of field therefore stop at the coverage edge.
 */
export const OUTPUT_TRANSPARENT_WGSL: string = editText(OUTPUT_WGSL, [
  [`fn sceneTap(uv: vec2f) -> vec3f {
  return textureSampleLevel(sceneColor, linearSampler, min(uv, post.sceneUv.zw), 0.0).rgb;
}`, `fn sceneTap(uv: vec2f) -> vec3f {
  let c = textureSampleLevel(sceneColor, linearSampler, min(uv, post.sceneUv.zw), 0.0);
  return select(vec3f(0.0), c.rgb / c.a, c.a > 0.0);
}

fn sceneAlpha(uv: vec2f) -> f32 {
  return textureSampleLevel(sceneColor, linearSampler, min(uv, post.sceneUv.zw), 0.0).a;
}`, 1],
  ['  if ((flags & FLAG_SHARPEN) != 0u) { hdr = sharpenedTap(uv, expo); } else { hdr = sceneTap(uv); }\n',
    '  if ((flags & FLAG_SHARPEN) != 0u) { hdr = sharpenedTap(uv, expo); } else { hdr = sceneTap(uv); }\n  var alpha = sceneAlpha(uv);\n', 1],
  ['  if (debugRampOn) { hdr = debugRamp(v.uv); }', '  if (debugRampOn) { hdr = debugRamp(v.uv); alpha = 1.0; }', 1],
  ['  return vec4f(srgb, 1.0);', '  return vec4f(clamp(srgb, vec3f(0.0), vec3f(1.0)) * alpha, alpha);', 1],
], 'output.wgsl.ts transparent');
