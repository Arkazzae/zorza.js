// The forward outputs screen-space effects read (zorzajs/screen-effects: ambientOcclusion, screenReflections), as one
// edit of a composed forward text, applied after every other (specular, lobes, coat, hooks, fog, frame set). The stock
// text is never changed: a scene without these effects compiles what it did. Only the pipelines of opaque and masked
// materials take the edit; blended surfaces and glass draw later and receive neither effect.
//
// What the fragment keeps beside its colour, sample by sample (the targets are not resolved):
//   surface   the world normal, octahedral, and for reflections the roughness and the specular reflectance F;
//   ambient   the ambient (indirect) light in the colour, diffuse and specular together;
//   specular  the specular part of it alone, which is what a screen-space reflection replaces.

import { editText } from './edit-text.ts';

/** Ambient occlusion reads the normal and the ambient light. */
export const INPUT_AMBIENT = 1;
/** Reflections read the normal, roughness, F and the specular ambient light. */
export const INPUT_SPECULAR = 2;

/** The colour targets after the scene colour, in location order, for the outputs `inputs` (INPUT_*). */
export function inputFormats(inputs: number, hdr: GPUTextureFormat): GPUTextureFormat[] {
  // Without reflections the surface is a normal alone, and 4 bytes a sample instead of 8.
  const formats: GPUTextureFormat[] = [inputs & INPUT_SPECULAR ? 'rgba16uint' : 'rg16uint'];
  if (inputs & INPUT_AMBIENT) formats.push(hdr);
  if (inputs & INPUT_SPECULAR) formats.push(hdr);
  return formats;
}

const DECLARATIONS = `
// ---- screen-space effect inputs
var<private> screenSurfaceOut: vec4u;
var<private> screenAmbientOut: vec3f;
var<private> screenSpecularOut: vec3f;

// Two numbers in 0…1 as the bytes of one 16-bit word, the first in the low byte.
fn screenPack2(a: f32, b: f32) -> u32 {
  return u32(clamp(a, 0.0, 1.0) * 255.0 + 0.5) | (u32(clamp(b, 0.0, 1.0) * 255.0 + 0.5) << 8u);
}

// A unit normal as two numbers in 1…65535 (0 says: no surface here).
fn screenNormalCode(n: vec3f) -> vec2u {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  let fold = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  let e = select(p, fold, n.z < 0.0);
  return vec2u(clamp(e * 32767.0 + 32768.0, vec2f(1.0), vec2f(65535.0)) + vec2f(0.5));
}
`;

/** The end of shadeSurface's indirect term, studio environment: splits its specular part off. */
function splitStudio(line: string): string {
  const at = line.indexOf('prefiltered * ') + 'prefiltered * '.length;
  // The BRDF factor is the call after `prefiltered *`, with its parentheses balanced.
  let depth = 0, end = at;
  for (; end < line.length; end++) {
    if (line[end] === '(') depth++;
    else if (line[end] === ')') { if (depth === 0) break; if (--depth === 0) { end++; break; } }
  }
  const factor = line.slice(at, end);
  return `${line}  screenSpecularOut = prefiltered * ${factor} * s.occlusion;
  screenAmbientOut = indirect;
`;
}

/**
 * Entry points of opaque and masked materials made to write the extra targets: each keeps its body as a function and
 * gets an entry that returns its colour with what shadeSurface left behind. A fragment that does not shade (unlit, a
 * definition's) leaves zeros, which the effects read as no surface.
 */
function wrapEntries(text: string, inputs: number, fog: boolean, share: string): string {
  const header = /@fragment\nfn (fs_opaque|fs_mask|fs_shader_opaque|fs_shader_mask)\(([^\n]*)\) -> (@location\(0\) vec4f|Covered) \{/g;
  const fields = ['@location(0) color: vec4f', '@location(1) surface: vec4u'];
  const faded = (v: string): string => fog ? `applyFog(vec4f(${v}, 0.0), clip).rgb` : v;
  // What a reflection puts back fades with the fog between the eye and the surface, as what it takes away did.
  const fadedSurface = fog && (inputs & INPUT_SPECULAR) !== 0;
  const values: string[] = [fadedSurface ? `screenFadeF(screenSurfaceOut, ${faded('vec3f(1.0)')}.x)` : 'screenSurfaceOut'];
  if (inputs & INPUT_AMBIENT) { fields.push(`@location(${fields.length}) ambient: vec4f`); values.push(`vec4f(${faded('screenAmbientOut')}, 0.0)`); }
  if (inputs & INPUT_SPECULAR) { fields.push(`@location(${fields.length}) specular: vec4f`); values.push(`vec4f(${faded(`screenSpecularOut${share}`)}, 0.0)`); }
  let covered = false;
  const wrappers: string[] = [];
  const attribute = /@\w+\([^)]*\)\s*/;
  const entry = (_: string, name: string, params: string, result: string): string => {
    const inner = `${name}_color`;
    const body = params.split(attribute).join('');
    const args = body.split(',').map((p) => p.split(':')[0].trim());
    const cover = result === 'Covered';
    covered ||= cover;
    const type = `Screen${cover ? 'Covered' : ''}Out`;
    wrappers.push(`@fragment
fn ${name}(${params}) -> ${type} {
  let c = ${inner}(${args.join(', ')});
  ${fog ? `let clip = ${args[0]}.clip;\n  ` : ''}return ${type}(${cover ? 'c.color' : 'c'}, ${values.join(', ')}${cover ? ', c.mask' : ''});
}`);
    return `fn ${inner}(${body}) -> ${cover ? 'Covered' : 'vec4f'} {`;
  };
  // A material definition's text has its own two entry points beside the engine's.
  const out = editText(text, [[header, entry, [1, 4]]], 'screen inputs: entry points');
  const fade = fadedSurface ? `fn screenFadeF(s: vec4u, t: f32) -> vec4u {
  let a = vec2f(f32(s.z >> 8u), f32(s.w & 255u));
  let b = f32(s.w >> 8u);
  return vec4u(s.xy, (s.z & 255u) | (u32(a.x * t + 0.5) << 8u), u32(a.y * t + 0.5) | (u32(b * t + 0.5) << 8u));
}\n` : '';
  const structs = `struct ScreenOut { ${fields.join(', ')} }\n`
    + (covered ? `struct ScreenCoveredOut { ${fields.join(', ')}, @builtin(sample_mask) mask: u32 }\n` : '');
  return `${out}\n${structs}${fade}${wrappers.join('\n')}\n`;
}

/** `text`, a composed forward module of an opaque or masked material, writing the outputs `inputs`. */
export function screenInputsWgsl(text: string, inputs: number): string {
  // The reflectance a ray's hit is weighted by is the environment's own, so it holds in a scene without one too.
  const surface = inputs & INPUT_SPECULAR
    ? `vec4u(screenNormalCode(N), screenPack2(s.roughness, screenF.x), screenPack2(screenF.y, screenF.z))`
    : 'vec4u(screenNormalCode(N), 0u, 0u)';
  // A hook's SurfaceHookIn.screenReflection takes its share from the reflectance a hit is weighted by and, in
  // wrapEntries, from the specular light the hit replaces.
  const share = text.includes('var<private> hookScreenReflection') ? ' * hookScreenReflection' : '';
  const factor = inputs & INPUT_SPECULAR ? `  let screenF = clamp(envBRDFApprox(f0, s.roughness, NoV) * s.occlusion, vec3f(0.0), vec3f(1.0))${share};\n` : '';
  const out = editText(text, [
    ['\nfn shadeSurface(', `${DECLARATIONS}\nfn shadeSurface(`, 1],
    ['  var direct = vec3f(0.0);\n', `${factor}  screenSurfaceOut = ${surface};\n  var direct = vec3f(0.0);\n`, 1],
    // The studio environment's and the custom environment's ends of the indirect term.
    [/  let indirect = [^\n]*prefiltered \* [^\n]*\n/g, (line: string) => splitStudio(line), 1],
    [/    indirect \+= [^\n]*single[^\n]*\n/g, (line: string) => `${line}    screenSpecularOut = ${line.trim().slice('indirect += '.length, -1)} * s.occlusion;\n`, 1],
    [/    return [^\n]*indirect \* s\.occlusion[^\n]*\n/g, (line: string) => `    screenAmbientOut = indirect * s.occlusion;\n${line}`, 1],
  ], 'screen inputs');
  return wrapEntries(out, inputs, out.includes('fn applyFog('), share);
}
