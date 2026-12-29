// The material states (state-layout.ts): the edits that turn a composed forward module text into its text for the states
// the second word names, applied to the finished module text as the lobes are (lobes.wgsl.ts).
//
// A separate occlusion map replaces the ORM texture's R: occlusion = 1 + strength (ao - 1), the glTF occlusionTexture
// formula (glTF 2.0 § 3.9.3). A height map (EXT_materials_bump) bends the shading normal (bumpEdits below).
import { countShaderAnchor, editText, type ShaderEdit } from './edit-text.ts';
import { fail } from '../src/core/assert.ts';
import { withOrderedDither } from './ordered-dither.wgsl.ts';
import { bindingsWgsl } from '../src/render/bindings.ts';
import { materialFloatsWgsl } from '../src/render/material-layout.ts';
import {
  AO_BINDINGS, BUMP_BINDINGS, FEATURE_AO, FEATURE_AO_UV1, FEATURE_BUMP, FEATURE_COVERAGE, FEATURE_HASH, ME_AO_LINEAR, ME_AO_OFFSET, ME_BUMP_FACTOR, ME_BUMP_LINEAR,
  ME_BUMP_OFFSET, REGION_STATES,
} from '../src/render/state-layout.ts';

/** The states block of the fragment's material, in the fragment stage. */
const BLOCK = `let states = materials[${REGION_STATES}u * frame.counts.w + in.ids.x];`;

/**
 * The height map bends the shading normal by its surface gradient (Mikkelsen, "Surface Gradient-Based Bump Mapping"),
 * from screen derivatives of the position and four height taps one texel apart, or a pixel apart where that is more.
 * `bumpAxis` is where a unit of height takes a point in the world: the model's linear part applied to the mesh's normal
 * for an object-space height, which is exact under a scale that differs by axis, and the world normal for a world-space
 * one. A normal map and the height blend by reoriented normal mapping (Barré-Brisebois and Hill, "Blending in Detail").
 */
function bumpEdits(base: string): ShaderEdit[] {
  // The stretched module's ratios r: n is r's cofactor applied to the mesh's normal, and n r² / |det r| is r applied to it.
  const axis = base.includes('fn stretchRatios(')
    ? 'let bumpRatios = stretchRatios(f);\n  o.bumpAxis = quatRotate(f.q, n * bumpRatios * bumpRatios / max(abs(bumpRatios.x * bumpRatios.y * bumpRatios.z), 1e-12)) * f.ps.w;'
    : 'o.bumpAxis = quatRotate(f.q, n) * f.ps.w;';
  const uv = base.includes('secondaryUv: vec2f') ? 'select(uv, in.secondaryUv, bumpMore.baseColor.z > 0.5)' : 'uv';
  return [
    ['struct VsOut {', 'struct VsOut {\n  @location(8) bumpAxis: vec3f,', 1],
    ['  o.tint = inst.tint;', `  ${axis}\n  o.tint = inst.tint;`, 1],
    ['fn sampleSurface(', `${bindingsWgsl(1, BUMP_BINDINGS)}\nfn sampleSurface(`, 1],
    ['  s.ng = ng;', `  s.ng = ng;
  {
    let bumpStates = materials[${REGION_STATES}u * frame.counts.w + in.ids.x];
    let bumpMore = materials[${REGION_STATES + 1}u * frame.counts.w + in.ids.x];
    let bumpIn = ${uv};
    let bumpLinear = ${materialFloatsWgsl('bumpStates', ME_BUMP_LINEAR, 4)};
    let at = vec2f(dot(bumpLinear.xy, bumpIn), dot(bumpLinear.zw, bumpIn)) + ${materialFloatsWgsl('bumpStates', ME_BUMP_OFFSET, 2)};
    let atX = dpdx(at);
    let atY = dpdy(at);
    let apart = max(1.0 / vec2f(textureDimensions(bumpTex)), 0.5 * (abs(atX) + abs(atY)));
    let east = textureSample(bumpTex, bumpSampler, at + vec2f(apart.x, 0.0)).r;
    let west = textureSample(bumpTex, bumpSampler, at - vec2f(apart.x, 0.0)).r;
    let north = textureSample(bumpTex, bumpSampler, at + vec2f(0.0, apart.y)).r;
    let south = textureSample(bumpTex, bumpSampler, at - vec2f(0.0, apart.y)).r;
    let slope = vec2f(east - west, north - south) * ${materialFloatsWgsl('bumpMore', ME_BUMP_FACTOR, 1)} / (2.0 * apart);
    let surfaceN = normalize(in.normal);
    let axis = select(in.bumpAxis, surfaceN, bumpMore.baseColor.y > 0.5);
    let px = dpdx(in.world);
    let py = dpdy(in.world);
    let along = max(dot(axis, surfaceN), 1e-12);
    let tx = px - axis * (dot(px, surfaceN) / along);
    let ty = py - axis * (dot(py, surfaceN) / along);
    let det = dot(cross(tx, ty), surfaceN);
    let tilt = dot(slope, atX) * cross(axis, ty) + dot(slope, atY) * cross(tx, axis);
    let bent = normalize(max(abs(det), 1e-20) * surfaceN + sign(det) * tilt) * select(-1.0, 1.0, front);
    let t = s.n + s.ng;
    let u = 2.0 * dot(bent, s.ng) * s.ng - bent;
    s.n = normalize(t * (dot(t, u) / max(dot(t, s.ng), 1e-6)) - u);
  }`, 1],
  ];
}

/**
 * Alpha to coverage for a mask material: the alpha is sharpened to about a pixel around the cut-off, and the pixel's
 * samples are taken one by one through `sample_mask`, which needs no alpha channel in the target and leaves the written
 * alpha alone. Sample 0 is taken from half coverage on, so a single-sample target draws the plain cut-off. The mask
 * entry point's body becomes maskColor, whose returns the later edits of the text still find.
 */
function coverageEdits(): ShaderEdit[] {
  return [
    ['@fragment\nfn fs_mask(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {', `var<private> coverMask: u32;
struct Covered { @location(0) color: vec4f, @builtin(sample_mask) mask: u32 }
@fragment
fn fs_mask(in: VsOut, @builtin(front_facing) front: bool) -> Covered {
  let c = maskColor(in, front);
  return Covered(c, coverMask);
}

fn maskColor(in: VsOut, front: bool) -> vec4f {`, 1],
    ['  if (s.alpha < materials[in.ids.x].emissive.w) { discard; }', `  let edge = (s.alpha - materials[in.ids.x].emissive.w + 1e-5) / max(fwidth(s.alpha), 1e-5) + 0.5;
  coverMask = u32(dot(step(vec4f(0.5, 0.125, 0.625, 0.875), vec4f(edge)), vec4f(1.0, 2.0, 4.0, 8.0)));
  if (coverMask == 0u) { discard; }`, 1],
  ];
}

const SHADE = 'shadeSurface(in, s)';
const DISPLAY = 'displaySurface(shadeSurface(in, s))';
/** The blended entry point's return as forward.wgsl.ts writes it: plain, fogged, in display colour, and both. */
const blended = (color: string): string => `  return vec4f(${color} * s.alpha, s.alpha);`;
const FOGGED = `  return applyFog(vec4f(${SHADE} * s.alpha, s.alpha), in.clip);`;
const fogMix = (to: string): string => `mix(${DISPLAY}, ${to}, fogFactor(in.clip))`;
/**
 * alphaMode 'multiply' (1) and 'premultiplied' (2), by the line a module has. Premultiplied takes the colour as already
 * multiplied, and the fog's share of it by the alpha. Multiply fades with the fog toward leaving what is behind as it is.
 */
const MODE_EDITS: readonly (readonly (readonly [string, string])[])[] = [
  [
    [blended(SHADE), blended(SHADE)],
    [FOGGED, `${blended(SHADE).slice(0, -1)} * (1.0 - fogFactor(in.clip));`],
    [blended(DISPLAY), blended(DISPLAY)],
    [blended(fogMix('frame.fog.rgb')), blended(fogMix('vec3f(1.0)'))],
  ],
  [
    [blended(SHADE), `  return vec4f(${SHADE}, s.alpha);`],
    [FOGGED, `  return applyFog(vec4f(${SHADE}, s.alpha), in.clip);`],
    [blended(DISPLAY), `  return vec4f(${DISPLAY}, s.alpha);`],
    [blended(fogMix('frame.fog.rgb')), `  return vec4f(${fogMix('frame.fog.rgb * s.alpha')}, s.alpha);`],
  ],
];

/** `mode`: MODE_EDITS' row plus one, for a state with an alphaMode of its own (render-states.ts). */
function blendModeWgsl(text: string, mode: number): string {
  const found = MODE_EDITS[mode - 1].filter(([line]) => countShaderAnchor(text, line) === 1);
  if (found.length !== 1) fail('material states: the blended entry point is not as alphaMode expects it');
  return editText(text, [[found[0][0], found[0][1], 1]], 'material states alphaMode');
}

export function forwardStatesWgsl(base: string, word2: number, mode = 0): string {
  const edits: ShaderEdit[] = [];
  if ((word2 & FEATURE_AO) !== 0) {
    // A module for a mesh without the second set declares no such field; that mesh is never drawn by such a material.
    const source = (word2 & FEATURE_AO_UV1) !== 0 && base.includes('secondaryUv: vec2f') ? 'in.secondaryUv' : 'uv';
    edits.push(
      ['fn sampleSurface(', `${bindingsWgsl(1, AO_BINDINGS)}\nfn sampleSurface(`, 1],
      ['  s.occlusion = 1.0 + m.pbr.w * (orm.r - 1.0);', `  ${BLOCK}
  let aoLinear = ${materialFloatsWgsl('states', ME_AO_LINEAR, 4)};
  let aoUv = vec2f(dot(aoLinear.xy, ${source}), dot(aoLinear.zw, ${source})) + ${materialFloatsWgsl('states', ME_AO_OFFSET, 2)};
  s.occlusion = 1.0 + m.pbr.w * (textureSample(aoTex, aoSampler, aoUv).r - 1.0);`, 1],
    );
  }
  if ((word2 & FEATURE_BUMP) !== 0) edits.push(...bumpEdits(base));
  if ((word2 & FEATURE_COVERAGE) !== 0) edits.push(...coverageEdits());
  // Alpha hash. Against one minus the threshold, so that with the cutoff's fade, which drops the low thresholds, a
  // surface keeps the smaller of the two shares and not none.
  if ((word2 & FEATURE_HASH) !== 0) {
    edits.push(['  if (s.alpha < materials[in.ids.x].emissive.w) { discard; }', '  if (s.alpha + orderedDither(in.clip.xy) < 1.0) { discard; }', 1]);
  }
  let text = editText(base, edits, 'material states');
  if ((word2 & FEATURE_HASH) !== 0) text = withOrderedDither(text);
  return mode !== 0 ? blendModeWgsl(text, mode) : text;
}
