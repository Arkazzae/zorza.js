// The text of the fade at a size or distance cutoff (SceneOptions.cutoff with fade): the edits of a forward text that
// src/render/cutoff.ts adds to the frame sets. The vertex stage measures the sphere around the mesh's box as
// cutoff.ts measures it, and hands the share of pixels to lose on in ids.w, which every other text leaves 0. The
// fragment stage throws that share away by ordered dither. Shadow views are not cut, so their casters do not fade.

import { editText } from './edit-text.ts';
import { ORDERED_DITHER_WGSL } from './ordered-dither.wgsl.ts';
import { FrameFogStruct, FrameStruct } from '../src/render/material-layout.ts';

/** The frame block with the cutoff's numbers after the fog field: F_CUT of the buffer. */
const FRAME_CUT_WGSL = editText(FrameFogStruct.wgsl, [['fog: vec4f,', 'fog: vec4f,\n  cut: vec4f,', 1]], 'cutoff fade frame');

// frame.cut: x the height in pixels where nothing is left, y one over the band's height, z the distance where nothing
// is left, w one over the band's width.
const GONE = /* wgsl */ `
fn cutGone(inst: Instance, ps: vec4f, q: vec4f) -> f32 {
  let center = ps.xyz + quatRotate(q, (inst.posOffset.xyz + 0.5 * inst.posScale.xyz) * ps.w);
  let r = 0.5 * length(inst.posScale.xyz) * abs(ps.w);
  let d = center - frame.camera.xyz;
  let d2 = dot(d, d);
  var h = frame.output.y * abs(frame.proj[1][1]) * r;
  if (frame.proj[3][3] != 1.0) { h = h / sqrt(max(d2 - r * r, 1e-12)); }
  let size = saturate((h - frame.cut.x) * frame.cut.y);
  let near = saturate((frame.cut.z - (sqrt(d2) - r)) * frame.cut.w);
  return 1.0 - min(size, near);
}
`;

const SHADE = 'fn shadeSurface(in: VsOut, s: Surface) -> vec3f {';

/** [written, replacement, least, most] occurrences in a forward text. One of the two frame blocks is in it: with fog or without. */
export const CUTOFF_FADE_EDITS: readonly (readonly [string, string, number, number])[] = [
  [FrameFogStruct.wgsl, FRAME_CUT_WGSL, 0, 1],
  [FrameStruct.wgsl, FRAME_CUT_WGSL, 0, 1],
  ['fn finishVertex(', `${GONE}fn finishVertex(`, 1, 1],
  ['inst.lightMask, 0u);', 'inst.lightMask, bitcast<u32>(cutGone(inst, f.ps, f.q)));', 1, 1],
  [SHADE, `${SHADE}\n  if (bitcast<f32>(in.ids.w) > orderedDither(in.clip.xy)) { discard; }`, 1, 1],
  ['', ORDERED_DITHER_WGSL, 0, 0],
];
