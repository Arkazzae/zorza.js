// GLSL ES 3.00 twin of ../cutoff-fade.wgsl.ts: edits of a forward program's two composed texts.

import { editText } from '../edit-text.ts';
import { withOrderedDither } from './ordered-dither.glsl.ts';

const GONE = `float cutGone(Instance inst, vec4 ps, vec4 q) {
  vec3 center = ps.xyz + quatRotate(q, (inst.posOffset.xyz + 0.5 * inst.posScale.xyz) * ps.w);
  float r = 0.5 * length(inst.posScale.xyz) * abs(ps.w);
  vec3 d = center - frame.camera.xyz;
  float d2 = dot(d, d);
  float h = frame.output_.y * abs(frame.proj[1][1]) * r;
  if (frame.proj[3][3] != 1.0) { h = h / sqrt(max(d2 - r * r, 1e-12)); }
  float size = clamp((h - frame.cut.x) * frame.cut.y, 0.0, 1.0);
  float near = clamp((frame.cut.z - (sqrt(d2) - r)) * frame.cut.w, 0.0, 1.0);
  return 1.0 - min(size, near);
}
`;

// The frame block of either kind gets the cutoff's vec4 after the fog field, found by its last lines: importing the block
// texts of common.glsl.ts would split the chunk that every WebGL 2 page loads.
const block = (text: string): string => editText(text, [text.includes('  vec4 fog;\n')
  ? ['  vec4 fog;\n', '  vec4 fog;\n  vec4 cut;\n', 1]
  : ['  uvec4 directional;\n', '  uvec4 directional;\n  vec4 fog;\n  vec4 cut;\n', 1]], 'cutoff fade frame');

const UNLIT = '#ifdef UNLIT\n  // Unlit:';

export function cutFadeGlsl(vertex: string, fragment: string): { vertex: string; fragment: string } {
  const main = 'void main() {\n';
  return {
    vertex: editText(block(vertex), [
      [main, `${GONE}${main}`, 1],
      ['f.inst.lightMask, 0u);', 'f.inst.lightMask, floatBitsToUint(cutGone(f.inst, f.ps, f.q)));', 1],
    ], 'cutoff fade vertex'),
    fragment: withOrderedDither(editText(block(fragment), [
      // After sampleSurface() and the alpha test: beside a discarded pixel GLSL ES leaves derivatives, and with them
      // the mip level of a texture(), undefined.
      [UNLIT, `  if (uintBitsToFloat(v_ids.w) > orderedDither(gl_FragCoord.xy)) { discard; }\n${UNLIT}`, 1],
    ], 'cutoff fade fragment')),
  };
}
