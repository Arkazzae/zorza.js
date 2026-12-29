// The GLSL of the material states, as ../material-states.wgsl.ts is on WebGPU: edits of the forward fragment text.
import { editText, type ShaderEdit } from '../edit-text.ts';
import { withOrderedDither } from './ordered-dither.glsl.ts';
import { materialFloatsWgsl } from '../../src/render/material-layout.ts';
import {
  AO_UNIT, BUMP_UNIT, FEATURE_AO, FEATURE_AO_UV1, FEATURE_BUMP, FEATURE_COVERAGE, FEATURE_HASH, ME_AO_LINEAR, ME_AO_OFFSET, ME_BUMP_FACTOR, ME_BUMP_LINEAR, ME_BUMP_OFFSET,
  REGION_STATES,
} from '../../src/render/state-layout.ts';
import { UNIT_HOOK_TEXTURES } from './forward-units.glsl.ts';

const BLOCK = `MaterialParams states = readMaterial(${REGION_STATES}u * blocks + v_ids.x);`;

/**
 * `multisampled`: the scene target has samples, over which the draw's SAMPLE_ALPHA_TO_COVERAGE (gl/renderer.ts) spreads
 * the sharpened alpha of a mask material. With one sample the stock cut-off stays.
 */
export function forwardStatesGlsl(fragment: string, word2: number, multisampled?: boolean, mode = 0): string {
  const edits: ShaderEdit[] = [];
  if ((word2 & FEATURE_AO) !== 0) {
    const second = (word2 & FEATURE_AO_UV1) !== 0;
    const source = second ? 'aoInput' : 'uv';
    // A mesh without the stream is refused (materials.ts) after the program is linked, so the text compiles without it.
    const input = second ? '#ifdef SECONDARY_UV\n    vec2 aoInput = v_secondaryUv;\n#else\n    vec2 aoInput = uv;\n#endif\n    ' : '';
    edits.push(
      ['struct Surface {', 'uniform sampler2D aoTex;\nstruct Surface {', 1],
      ['  s.occlusion = 1.0 + mp.pbr.w * (orm.r - 1.0);', `  {
    ${BLOCK}
    ${input}vec4 aoLinear = ${materialFloatsWgsl('states', ME_AO_LINEAR, 4)};
    vec2 aoUv = vec2(dot(aoLinear.xy, ${source}), dot(aoLinear.zw, ${source})) + ${materialFloatsWgsl('states', ME_AO_OFFSET, 2)};
    s.occlusion = 1.0 + mp.pbr.w * (texture(aoTex, aoUv).r - 1.0);
  }`, 1],
    );
  }
  if ((word2 & FEATURE_BUMP) !== 0) edits.push(...bumpEdits());
  if ((word2 & FEATURE_COVERAGE) !== 0 && multisampled === true) {
    edits.push(
      ['  if (s.alpha < readMaterial(v_ids.x).emissive.w) { discard; }', `  float edge = (s.alpha - readMaterial(v_ids.x).emissive.w + 1e-5) / max(fwidth(s.alpha), 1e-5) + 0.5;
  if (edge <= 0.0) { discard; }`, 1],
      ['  fragColor = vec4(color, 1.0);', '  fragColor = vec4(color, min(edge, 1.0));', 1],
    );
  }
  // Alpha hash, as material-states.wgsl.ts has it.
  if ((word2 & FEATURE_HASH) !== 0) {
    edits.push(['  if (s.alpha < readMaterial(v_ids.x).emissive.w) { discard; }', '  if (s.alpha + orderedDither(gl_FragCoord.xy) < 1.0) { discard; }', 1]);
  }
  if (mode !== 0) edits.push(...blendModeEdits(mode));
  const text = editText(fragment, edits, 'material states');
  return (word2 & FEATURE_HASH) !== 0 ? withOrderedDither(text) : text;
}

/** As material-states.wgsl.ts MODE_EDITS, in the fragment's main; `mode` 1 multiply, 2 premultiplied. */
function blendModeEdits(mode: number): ShaderEdit[] {
  const hdrFog = '  color = mix(color, frame.fog.rgb, fogF);', displayFog = '  color = mix(color, frame.fog.rgb, fogFactor());';
  const out = '  fragColor = vec4(color * s.alpha, s.alpha);';
  if (mode === 2) {
    return [
      [hdrFog, '  color = mix(color, frame.fog.rgb * s.alpha, fogF);', 1],
      [displayFog, '  color = mix(color, frame.fog.rgb * s.alpha, fogFactor());', 1],
      [out, '  fragColor = vec4(color, s.alpha);', 1],
    ];
  }
  return [
    [hdrFog, '', 1],
    [displayFog, '  color = mix(color, vec3(1.0), fogFactor());', 1],
    // The multiplier is a factor, which the 8-bit target's compressed range is not to touch.
    ['  color /= 1.0 + max(color.r, max(color.g, color.b));', '', 1],
    [out, `#if defined(FOG) && !defined(DISPLAY_COLOR)
  fragColor = vec4(color * s.alpha, s.alpha) * (1.0 - fogFactor());
#else
${out}
#endif`, 1],
  ];
}

/** As material-states.wgsl.ts bumpEdits; the vertex half is bumpVertexGlsl below. */
function bumpEdits(): ShaderEdit[] {
  return [
    ['struct Surface {', 'in vec3 v_bumpAxis;\nuniform sampler2D bumpTex;\nstruct Surface {', 1],
    ['  s.ng = ng;', `  s.ng = ng;
  {
    MaterialParams bumpStates = readMaterial(${REGION_STATES}u * blocks + v_ids.x);
    MaterialParams bumpMore = readMaterial(${REGION_STATES + 1}u * blocks + v_ids.x);
#ifdef SECONDARY_UV
    vec2 bumpIn = bumpMore.baseColor.z > 0.5 ? v_secondaryUv : uv;
#else
    vec2 bumpIn = uv;
#endif
    vec4 bumpLinear = ${materialFloatsWgsl('bumpStates', ME_BUMP_LINEAR, 4)};
    vec2 at = vec2(dot(bumpLinear.xy, bumpIn), dot(bumpLinear.zw, bumpIn)) + ${materialFloatsWgsl('bumpStates', ME_BUMP_OFFSET, 2)};
    vec2 atX = dFdx(at);
    vec2 atY = dFdy(at);
    vec2 apart = max(1.0 / vec2(textureSize(bumpTex, 0)), 0.5 * (abs(atX) + abs(atY)));
    float east = texture(bumpTex, at + vec2(apart.x, 0.0)).r;
    float west = texture(bumpTex, at - vec2(apart.x, 0.0)).r;
    float north = texture(bumpTex, at + vec2(0.0, apart.y)).r;
    float south = texture(bumpTex, at - vec2(0.0, apart.y)).r;
    vec2 slope = vec2(east - west, north - south) * ${materialFloatsWgsl('bumpMore', ME_BUMP_FACTOR, 1)} / (2.0 * apart);
    vec3 surfaceN = normalize(v_normal);
    vec3 axis = bumpMore.baseColor.y > 0.5 ? surfaceN : v_bumpAxis;
    vec3 px = dFdx(v_world);
    vec3 py = dFdy(v_world);
    float along = max(dot(axis, surfaceN), 1e-12);
    vec3 tx = px - axis * (dot(px, surfaceN) / along);
    vec3 ty = py - axis * (dot(py, surfaceN) / along);
    float det = dot(cross(tx, ty), surfaceN);
    vec3 tilt = dot(slope, atX) * cross(axis, ty) + dot(slope, atY) * cross(tx, axis);
    vec3 bent = normalize(max(abs(det), 1e-20) * surfaceN + sign(det) * tilt) * (gl_FrontFacing ? 1.0 : -1.0);
    vec3 t = s.n + s.ng;
    vec3 u = 2.0 * dot(bent, s.ng) * s.ng - bent;
    s.n = normalize(t * (dot(t, u) / max(dot(t, s.ng), 1e-6)) - u);
  }`, 1],
  ];
}

/** The vertex text's edits for a program with these states: a height map needs the model's linear part (bumpAxis). */
export function bumpVertexGlsl(vertex: string, word2: number): string {
  if ((word2 & FEATURE_BUMP) === 0) return vertex;
  return editText(vertex, [
    ['void main() {', 'out vec3 v_bumpAxis;\nvoid main() {', 1],
    ['  v_normal = normalize(quatRotate(f.q, n));', `  v_normal = normalize(quatRotate(f.q, n));
#ifdef STRETCH
  v_bumpAxis = quatRotate(f.q, n * r * r / max(abs(r.x * r.y * r.z), 1e-12)) * f.ps.w;
#else
  v_bumpAxis = quatRotate(f.q, n) * f.ps.w;
#endif`, 1],
  ], 'material states');
}

/** Points a linked program's state samplers at their units (a program without them is left as it is). */
export function bindStates(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  for (const [name, unit] of [['aoTex', AO_UNIT], ['bumpTex', BUMP_UNIT]] as const) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, UNIT_HOOK_TEXTURES + unit);
  }
}
