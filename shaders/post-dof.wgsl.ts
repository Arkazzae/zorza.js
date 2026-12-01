// Depth of field at half the canvas resolution, three passes:
//   prefilter  scene colour + signed circle of confusion (CoC, half-res pixels; negative = nearer
//              than the focus plane). The CoC of a texel comes from the nearest of its 2×2 depth
//              texels, so in-focus foreground edges keep their in-focus label.
//   tiles      per 16×16 tile, the largest foreground CoC: how far a blurred foreground can reach.
//   gather     a golden-angle disc of samples (radius = own CoC or the near reach of the 3×3 tiles,
//              rotated per pixel; about 1.5 samples per pixel of radius², capped by the tier's
//              QualityKnobs.dofSamples, so cost follows the blur actually present). A sample counts when its own disc covers this pixel; a sample
//              behind the centre is limited to the centre's CoC, so a blurred background never
//              smears over an in-focus foreground (no halos) while a blurred foreground still
//              spills over in-focus background. The result is premultiplied by its blend weight,
//              so the bilinear upsample in the output pass cannot leak foreground colour either.
//
// Depth is reverse-Z with an infinite far plane: ndc depth d = near / distance, so
//   CoC = K · (1 − focus / distance) = K · (1 − (focus / near) · d)
// is finite for the sky (d = 0 gives the far-field limit K).

import fullscreen from './fullscreen.wgsl.ts';
import { DOF_TILE, POST_WGSL } from '../src/render/post-settings.ts';

export default /* wgsl */ `
${POST_WGSL}
${fullscreen}

@group(0) @binding(0) var<uniform> post: Post;
@group(0) @binding(1) var sceneColor: texture_2d<f32>;
@group(0) @binding(2) var sceneDepth: texture_depth_2d;
@group(0) @binding(3) var linearSampler: sampler;
@group(0) @binding(4) var cocTex: texture_2d<f32>;
@group(0) @binding(5) var tileTex: texture_2d<f32>;

const TILE: i32 = ${DOF_TILE};
const GOLDEN_ANGLE: f32 = 2.39996323;

fn cocOf(d: f32) -> f32 {
  return clamp(post.dof.x * (1.0 - post.dof.y * d), -post.dof.z, post.dof.z);
}

fn ign(p: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

@fragment
fn fs_dof_prefilter(v: FullscreenOut) -> @location(0) vec4f {
  let suv = v.uv * post.sceneUv.xy;
  let color = textureSampleLevel(sceneColor, linearSampler, min(suv, post.sceneUv.zw), 0.0).rgb;
  let hi = vec2i(post.sceneSize.zw) - 1;
  let p = vec2i(floor(suv * post.sceneSize.xy - 0.5));
  let d0 = textureLoad(sceneDepth, clamp(p, vec2i(0), hi), 0);
  let d1 = textureLoad(sceneDepth, clamp(p + vec2i(1, 0), vec2i(0), hi), 0);
  let d2 = textureLoad(sceneDepth, clamp(p + vec2i(0, 1), vec2i(0), hi), 0);
  let d3 = textureLoad(sceneDepth, clamp(p + vec2i(1, 1), vec2i(0), hi), 0);
  // Reverse-Z: the largest depth is the nearest surface.
  return vec4f(color, cocOf(max(max(d0, d1), max(d2, d3))));
}

@fragment
fn fs_dof_tiles(v: FullscreenOut) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(cocTex));
  let base = vec2i(v.position.xy) * TILE;
  var reach = 0.0;
  for (var y = 0; y < TILE; y++) {
    for (var x = 0; x < TILE; x++) {
      reach = max(reach, -textureLoad(cocTex, min(base + vec2i(x, y), size - 1), 0).a);
    }
  }
  return vec4f(reach, 0.0, 0.0, 1.0);
}

@fragment
fn fs_dof_gather(v: FullscreenOut) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(cocTex));
  let p = vec2i(v.position.xy);
  let c = textureLoad(cocTex, p, 0);
  let cAbs = abs(c.a);
  let tiles = vec2i(textureDimensions(tileTex));
  let tp = p / TILE;
  var reach = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      reach = max(reach, textureLoad(tileTex, clamp(tp + vec2i(i, j), vec2i(0), tiles - 1), 0).r);
    }
  }
  let radius = max(cAbs, reach);
  if (radius < 0.5) { return vec4f(0.0); }
  var sum = c.rgb;
  var wsum = 1.0;
  var nearW = 0.0;
  let n = clamp(u32(ceil(radius * radius * 1.5)), 8u, max(post.mode.w, 8u));
  let invN = 1.0 / f32(n);
  let rot = ign(v.position.xy) * 6.2831853;
  for (var k = 0u; k < n; k++) {
    let fk = f32(k) + 0.5;
    let r = radius * sqrt(fk * invN);
    let a = fk * GOLDEN_ANGLE + rot;
    let q = clamp(p + vec2i(round(vec2f(cos(a), sin(a)) * r)), vec2i(0), size - 1);
    let s = textureLoad(cocTex, q, 0);
    var sAbs = abs(s.a);
    if (s.a > c.a) { sAbs = min(sAbs, cAbs); }
    // Half-pixel ramp: an in-focus neighbour one pixel away must not count (it would speckle edges).
    let w = clamp(sAbs - r + 0.5, 0.0, 1.0);
    sum += s.rgb * w;
    wsum += w;
    if (s.a < 0.0 && s.a < c.a) { nearW += w; }
  }
  let blend = max(smoothstep(0.5, 1.5, cAbs), clamp(2.0 * nearW / wsum, 0.0, 1.0));
  return vec4f(sum / wsum * blend, blend);
}
` as string;
