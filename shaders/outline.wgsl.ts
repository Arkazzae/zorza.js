// The selected-object outline's passes (src/render/outline-pass.ts), over a mask drawn with the depth shaders:
//   ids    one triangle per outline set, where the mask's stencil holds that set (the blend constant writes its number);
//   rows   for each pixel and each row neighbourhood, the seed (masked pixel) of least dx² − (w + ½)²;
//   final  for each pixel outside the mask, the column's seeds: it is covered when some dx² + dy² < (w + ½)², which
//          the row pass's choice keeps exact for sets of different widths, and takes the colour of the best of them.
// A seed is hidden when the scene's depth around it (the farthest of five taps, so an object's own edge and the half
// pixel of temporal jitter do not count) is nearer than the mask's (reverse-Z: larger).

import { defineStruct } from '../src/render/struct-layout.ts';

import fullscreen from './fullscreen.wgsl.ts';

export const outlineIdWgsl: string = `${fullscreen}
@fragment
fn fs_id() -> @location(0) vec4f {
  return vec4f(1.0);
}
`;

// Both reading passes' uniform; the pass writes it (outline-pass.ts UNIFORM_FLOATS).
// info: radius in pixels, the view's width and height, 1 when the scene depth is read. view: the view's origin in the
// canvas, then the scene depth's rectangle in use. margin: relative and absolute depth margin of the hidden test.
// color: per set. line: per set its width and hidden opacity.
export const OutlineStruct = defineStruct('Outline', [
  ['info', 'vec4f'], ['view', 'vec4f'], ['margin', 'vec4f'], ['color', 'vec4f', 8], ['line', 'vec4f', 8],
]);
const OUTLINE_UNIFORM = `${OutlineStruct.wgsl}
@group(0) @binding(0) var<uniform> outline: Outline;
`;

export const outlineRowWgsl: string = `${fullscreen}
${OUTLINE_UNIFORM}
@group(0) @binding(1) var ids: texture_2d<f32>;
@group(0) @binding(2) var maskDepth: texture_depth_2d;
@group(0) @binding(3) var sceneDepth: texture_depth_2d;

fn hidden(q: vec2i) -> f32 {
  if (outline.info.w == 0.0) { return 0.0; }
  let m = textureLoad(maskDepth, q, 0);
  let size = outline.view.zw;
  let at = (vec2f(q) + 0.5) / outline.info.yz * size;
  let last = vec2i(size) - vec2i(1);
  let c = vec2i(at);
  var far = textureLoad(sceneDepth, clamp(c, vec2i(0), last), 0);
  for (var i = 0; i < 4; i++) {
    let d = vec2i(select(vec2i(0, 1), vec2i(1, 0), i < 2) * select(1, -1, (i & 1) == 1));
    far = min(far, textureLoad(sceneDepth, clamp(c + d, vec2i(0), last), 0));
  }
  return select(0.0, 1.0, far > m + m * outline.margin.x + outline.margin.y);
}

@fragment
fn fs_row(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy);
  let radius = i32(outline.info.x);
  let size = vec2i(outline.info.yz);
  var best = 0.0;
  var found = vec3f(0.0);
  var seed = vec2i(0);
  for (var dx = -radius; dx <= radius; dx++) {
    let q = vec2i(p.x + dx, p.y);
    if (q.x < 0 || q.x >= size.x) { continue; }
    let id = i32(textureLoad(ids, q, 0).r * 255.0 + 0.5);
    if (id == 0) { continue; }
    let reach = outline.line[id - 1].x + 0.5;
    let cost = f32(dx * dx) - reach * reach;
    if (cost < best) {
      best = cost;
      found = vec3f(f32(abs(dx)) / 255.0, f32(id) / 255.0, 0.0);
      seed = q;
    }
  }
  if (found.y != 0.0) { found.z = hidden(seed); }
  return vec4f(found, 1.0);
}
`;

export const outlineWgsl: string = `${fullscreen}
${OUTLINE_UNIFORM}
@group(0) @binding(1) var ids: texture_2d<f32>;
@group(0) @binding(2) var rows: texture_2d<f32>;

@fragment
fn fs_outline(v: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(v.position.xy - outline.view.xy);
  let size = vec2i(outline.info.yz);
  if (p.x < 0 || p.y < 0 || p.x >= size.x || p.y >= size.y || textureLoad(ids, p, 0).r != 0.0) { discard; }
  let radius = i32(outline.info.x);
  var best = 0.0;
  var id = 0;
  var hidden = 0.0;
  for (var dy = -radius; dy <= radius; dy++) {
    let q = vec2i(p.x, p.y + dy);
    if (q.y < 0 || q.y >= size.y) { continue; }
    let r = textureLoad(rows, q, 0);
    let chosen = i32(r.g * 255.0 + 0.5);
    if (chosen == 0) { continue; }
    let dx = floor(r.r * 255.0 + 0.5);
    let reach = outline.line[chosen - 1].x + 0.5;
    let cost = dx * dx + f32(dy * dy) - reach * reach;
    if (cost < best) { best = cost; id = chosen; hidden = r.b; }
  }
  if (id == 0) { discard; }
  let color = outline.color[id - 1];
  let a = color.a * select(1.0, outline.line[id - 1].y, hidden > 0.5);
  return vec4f(color.rgb * a, a);
}
`;
