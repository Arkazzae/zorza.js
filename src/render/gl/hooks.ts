// Portable hooks on WebGL 2 (RFC 20 rung 1; src/render/hooks.ts): a hooked material's forward programs are the
// engine's GLSL (shaders/gl/forward.glsl.ts) with the hook's translation (gpu/hooks/wgsl-glsl.ts) and the glue that calls it
// composed in at fixed anchors, as hooks.ts hookForwardWgsl composes the WGSL. Each anchor must occur as often as
// expected, or composing throws, so a change to the forward text cannot drop a hook silently.
//
// So far a hook's vertex and surface functions, with the frame's time, the instance's user values, the material's
// parameters, read from its hook block (region REGION_HOOK, as hooks.ts hookParamsOf reads it), and the mesh's vertex
// attributes, from the hook's stream at locations HOOK_ATTRIBUTE_LOCATION onward (gl/vertex.ts bindVao points them),
// which reach a surface hook as interpolated varyings, and its textures (HookDesc.textures, the material's, sampled
// with the material's sampler), at UNIT_HOOK_TEXTURES onward under their own names (the translation keeps them). The vertex hook moves
// the position and turns the frame between skinning and finishVertex, and in the depth programs of a hook that casts
// shadows (hookDepthGlsl), whose time and material stride come in the shadowHook uniform (shadow-views.ts `animated`).
// The user values reach the fragment stage as a flat varying, and the surface is replaced right after sampleSurface
// (before a mask's alpha test or a blend's premultiply), roughness and metallic kept in range as sampleSurface keeps
// them. The hook's names the engine's text uses too take a suffix in the translation (hookGlslNames `reserved`).

import { editText } from '../../../shaders/edit-text.ts';
import { fail } from '../../core/assert.ts';
import { MIN_ROUGHNESS } from '../material-layout.ts';
import { checkHookDesc, OUTPUT_GLOBAL, registerCheckedHooks, surfaceOutputs, type HookDef, type HookDesc, type HookRegistry, type SurfaceOutput } from '../hooks.ts';
import { HOOK_ENGINE_NAMES } from '../hook-engine-names.ts';
import { MaterialStruct, REGION_HOOK, REGION_SHARED, SHARED_STRUCTS } from '../material-layout.ts';
import { glslStruct, glslTableReader } from './struct-glsl.ts';
import {
  GL_IDS_ANCHOR, GL_LIGHT_TERM, GL_LIGHTS_ANCHOR, GL_SURFACE_ANCHOR, GL_VARYING_ANCHOR, GL_VERTEX_HOOK_ANCHOR, GL_VERTEX_MAIN_ANCHOR,
} from '../../../shaders/gl/forward.glsl.ts';
import { GL_DEPTH_HOOK_ANCHOR, GL_DEPTH_MAIN_ANCHOR } from '../../../shaders/gl/shadow.glsl.ts';
import {
  GL_LINE_ENTRY_ANCHOR, GL_LINE_POINT_ANCHOR, GL_LINE_SEGMENT_A_ANCHOR, GL_LINE_SEGMENT_B_ANCHOR, type GlLineShape,
} from '../../../shaders/gl/lines.glsl.ts';
import { LINE_HOOK_FLOATS, LINE_HOOK_PARAMS_AT } from '../line-hooks.ts';
import { glslIdentifiers } from './identifiers.ts';
import { hookGlslNames, stripGlslLineComments } from '../../gpu/hooks/wgsl-glsl.ts';

/** hooks.ts OUTPUT_START in GLSL. */
const OUTPUT_START: Readonly<Record<SurfaceOutput, string>> = { ambient: 'vec3(-1.0)', reflection: 'vec3(-1.0)', custom: 'vec2(0.0)', screenReflection: '1.0' };
const DEPTH_NAMES = ['sceneDepthAt', 'sceneWorldAt', 'sceneProject'];

/** hooks.ts DEPTH_WGSL in GLSL, as a screen hook's (screen-depth-pass.ts): the depth's rows run upwards. */
const DEPTH_GLSL = `uniform highp sampler2D sceneDepthTex;
float sceneDepthAt(vec2 uv) {
  ivec2 pixel = clamp(ivec2(uv * frame.viewport.xy), ivec2(0), ivec2(frame.viewport.xy) - ivec2(1));
  return texelFetch(sceneDepthTex, ivec2(pixel.x, int(frame.viewport.y) - 1 - pixel.y), 0).r;
}
vec3 sceneWorldAt(vec2 uv, float depth) {
  vec4 p = frame.invViewProj * vec4(uv * vec2(2.0, -2.0) + vec2(-1.0, 1.0), depth, 1.0);
  float w = max(p.w, 1e-8);
  return (p.xyz + frame.camera.xyz * (w - p.w)) / w;
}
vec4 sceneProject(vec3 world) {
  vec4 p = frame.viewProj * vec4(world, 1.0);
  return vec4(p.xy * vec2(0.5, -0.5) + vec2(0.5 * p.w), p.zw);
}
`;

// Validate the whole list before registering names. The checked modules retain their call graphs for translation.
export function registerGlHooks(reg: HookRegistry, descs: readonly HookDesc[]): Map<string, HookDef> {
  if (!Array.isArray(descs)) fail('hooks: expected an array of hook descriptions');
  const names = new Set(HOOK_ENGINE_NAMES);
  const defs = Array.from(descs, d => checkHookDesc(d, names));
  for (const def of defs) {
    const problem = glHookProblem(def);
    if (problem !== null) fail(`createScene: hook '${def.name}' has ${problem}, which the WebGL 2 renderer does not draw yet`);
  }
  return new Map(registerCheckedHooks(reg, defs).map(h => [h.name, h]));
}

/**
 * What WebGL 2 does not draw of a hook yet, as words for a refusal, or null when it draws all of it: null for every
 * hook so far (vertex, surface and light functions, parameters, attributes, instance fields, textures); the place a
 * new kind of hook WebGL 2 lags behind on is refused.
 */
export function glHookProblem(_def: Pick<HookDef, 'vertex' | 'params' | 'attributes' | 'textures' | 'instance' | 'light'>): string | null {
  return null;
}

/**
 * The names a GLSL text declares at file scope: what an unindented line declares (functions, structs, uniforms, the
 * varyings and inputs, constants), uniform block instances and #defines. Struct members and locals are indented.
 */
export function glslGlobalNames(text: string): Set<string> {
  const out = new Set<string>();
  const code = stripGlslLineComments(text);
  for (const m of code.matchAll(/^(?![\s#}])[^\n]*?\b([A-Za-z_]\w*)\s*(?:\(|;|=|\[|\{)/gm)) out.add(m[1]);
  for (const m of code.matchAll(/^struct\s+([A-Za-z_]\w*)/gm)) out.add(m[1]);
  for (const m of code.matchAll(/^}\s*([A-Za-z_]\w*)\s*;/gm)) out.add(m[1]);
  for (const m of code.matchAll(/^#define\s+([A-Za-z_]\w*)/gm)) out.add(m[1]);
  return out;
}

/**
 * Refuses a hook texture named like something the engine's GLSL declares at file scope: the environment's names keep
 * theirs in the translation, so such a name would clash where WebGPU's names do not (hook-engine-names.ts). Returns
 * `names`, the text's identifiers, which the hook's own names avoid.
 */
function checkTextureNames(def: HookDef, text: string, names: Set<string>): Set<string> {
  if (def.textures.length > 0) {
    const globals = glslGlobalNames(text);
    for (const t of def.textures) if (globals.has(t)) fail(`hook '${def.name}': its texture ${t} is a name the WebGL 2 renderer's shaders use; rename it`);
  }
  return names;
}

function replaceOnce(text: string, anchor: string, by: string, what: string): string {
  return editText(text, [[anchor, by, 1]], `hooks: ${what}`);
}

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The MaterialParams field (material-layout.ts MaterialStruct) holding floats 4k…4k+3 of a hook block (hooks.ts). */
const BLOCK_FIELDS = ['baseColor', 'emissive', 'pbr'];

/** hooks.ts hookText's hookParamsOf: the material's hook parameters, from its block of region REGION_HOOK. */
function paramsGlsl(def: HookDef): string {
  if (def.params.length === 0) return '';
  const fields = def.params.map((p) => `b.${BLOCK_FIELDS[p.offset >> 2]}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
  return `
HookParams hookParamsOf(uint material, uint stride) {
  MaterialParams b = readMaterial(${REGION_HOOK}u * stride + material);
  return HookParams(${fields.join(', ')});
}
`;
}

/** hooks.ts hookText's hookSharedOf: this hook's block of the values the scene's hooks share. */
function sharedGlsl(def: HookDef): string {
  if (def.shared === undefined) return '';
  const reads = def.shared.map((p) => `readMaterial(at + ${Math.floor((p.offset >> 2) / 3)}u).${BLOCK_FIELDS[(p.offset >> 2) % 3]}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
  return `
HookShared hookSharedOf(uint stride) {
  uint at = ${REGION_SHARED}u * stride + ${def.id * SHARED_STRUCTS}u;
  return HookShared(${reads.join(', ')});
}
`;
}

/** The instance's user values (instance-layout.ts I_USER: pad0–pad2, an f32's bits each), in a vertex stage. */
const USER = 'uintBitsToFloat(uvec3(f.inst.pad0, f.inst.pad1, f.inst.pad2))';

const GLSL_TYPES: Readonly<Record<string, string>> = { f32: 'float', vec2f: 'vec2', vec3f: 'vec3', vec4f: 'vec4' };

/** The hook's attribute inputs, at their locations (hooks.ts HookAttribute.location). */
function attributeInputs(def: HookDef): string {
  return def.attributes.map((a, k) => `layout(location = ${a.location}) in ${GLSL_TYPES[a.type]} a_hook${k};\n`).join('');
}

/** The HookAttributes a function reads, from `name`0, `name`1, … */
function attributesOf(def: HookDef, name: string): string {
  return def.attributes.length > 0 ? `, HookAttributes(${def.attributes.map((_, k) => `${name}${k}`).join(', ')})` : '';
}

/**
 * hooks.ts hookText's hookInstanceBlock: vec4 k of the instance's field block, in the region behind the transform slots
 * (instance-fields.ts: 2·N texels of slots, then N blocks of `stride`), whose start is the stretch region's, which a set
 * with fields does not have (the stretchBase uniform: 2·N).
 */
const INSTANCE_BLOCK = `
vec4 hookInstanceBlock(uint slot, uint stride, uint k) {
  return texelFetch(transforms, tableCoord(stretchBase + slot * stride + k), 0);
}
`;

/** hooks.ts hookInstanceOf and hookInstanceAt: the hook's HookInstance from the blocks it spans. */
function instanceGlsl(def: HookDef, at: boolean): string {
  if (def.instance.length === 0) return '';
  const blocks = Array.from({ length: def.instanceBlocks }, (_, k) => k);
  const fields = def.instance.map((p) => `b${p.offset >> 2}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
  return `
HookInstance hookInstanceOf(${blocks.map((k) => `vec4 b${k}`).join(', ')}) {
  return HookInstance(${fields.join(', ')});
}
${at ? `HookInstance hookInstanceAt(uint slot, uint stride) {
  return hookInstanceOf(${blocks.map((k) => `hookInstanceBlock(slot, stride, ${k}u)`).join(', ')});
}
` : ''}`;
}

/** A vertex stage's reads of the material table, for a vertex hook with parameters (the fragment stage has them). */
const VERTEX_MATERIALS = `${glslStruct(MaterialStruct)}
uniform highp sampler2D materials;
${glslTableReader(MaterialStruct, 'readMaterial', 'materials', 'float')}`;

/**
 * A vertex stage with the vertex hook's text before its entry, `apply` (the call) at `anchor`, and the material table's
 * reads for its parameters. `time` and `stride` are the expressions of the frame's time and the material stride.
 */
function withVertexHook(
  text: string, def: HookDef, main: string, anchor: string, apply: (vertex: string, params: string) => string, time: string, stride: string,
  fieldStride: string, what: string,
): string {
  const head = `${def.params.length > 0 || def.shared !== undefined ? `${VERTEX_MATERIALS}\n` : ''}${attributeInputs(def)}${def.instance.length > 0 ? INSTANCE_BLOCK : ''}`;
  const hook = hookGlslNames(def.module, {
    environment: true, entryPoints: ['vertex'], reserved: checkTextureNames(def, text + head, glslIdentifiers(text + head)),
  });
  const params = def.params.length > 0 ? `, hookParamsOf(f.inst.material, ${stride})` : '';
  const instance = (def.instance.length > 0 ? `, hookInstanceAt(f.inst.transform, ${fieldStride})` : '') + (def.shared ? `, hookSharedOf(${stride})` : '');
  let v = replaceOnce(text, main, `\n${head}// ---- hook ${def.name}\n${hook.text}${paramsGlsl(def)}${sharedGlsl(def)}${instanceGlsl(def, true)}${main}`, `${what} entry`);
  v = replaceOnce(v, anchor, `${apply(hook.name('vertex'), `VertexHookIn(local, hn, ht, a_uv.xy * f.inst.uv0.xy + f.inst.uv0.zw, ${time}, ${USER}${params}${attributesOf(def, 'a_hook')}${instance})`)}${anchor}`, what);
  return v;
}

/** hooks.ts CAMERA_AXES: the camera's right and up axes, the first two rows of the frame's view matrix. */
const CAMERA_AXES = 'vec3(frame.view[0][0], frame.view[1][0], frame.view[2][0]), vec3(frame.view[0][1], frame.view[1][1], frame.view[2][1])';

/** A forward program's vertex and fragment texts with the hook composed in (forward.glsl.ts's, without it). */
export function hookForwardGlsl(vertex: string, fragment: string, def: HookDef): { vertex: string; fragment: string } {
  // hooks.ts hookForwardWgsl: the base colour of a view target sampled where the unjittered frame would. The jitter's y
  // points down the raster and window y up, so it goes against dFdy.
  if (def.unjitter === true) {
    return {
      vertex, fragment: editText(fragment, [['  baseTex = texture(baseColorTex, uv);\n',
        '  baseTex = texture(baseColorTex, uv + dFdx(uv) * frame.jitter.x - dFdy(uv) * frame.jitter.y);\n', 1]], 'hooks: the unjittered base colour'),
    };
  }
  const problem = glHookProblem(def);
  if (problem !== null) fail(`hook '${def.name}' has ${problem}, which the WebGL 2 renderer does not draw yet`);
  // hooks.ts hookForwardWgsl: every even/even texel holds only ordinary depths.
  if (def.shadowOpacity) fragment = editText(fragment, [[/  vec2 grid = coord\.xy \* frame\.shadowAtlas\.x [\s\S]*?return result \/ 16\.0;/, `  vec2 grid = (coord.xy * frame.shadowAtlas.x - 0.5) * 0.5;
  vec2 phase = fract(grid);
  vec4 rect = frame.shadowRects[view];
  float page = frame.shadowParams[view].x;
  float spacing = frame.shadowAtlas.y;
  vec2 a = (floor(grid) * 2.0 + 0.5) * spacing;
  vec2 b = a + 2.0 * spacing;
  vec4 bounds = vec4(rect.xy, rect.zw - spacing);
  return mix(mix(shadowTap(a, bounds, page, coord.z), shadowTap(vec2(b.x, a.y), bounds, page, coord.z), phase.x),
             mix(shadowTap(vec2(a.x, b.y), bounds, page, coord.z), shadowTap(b, bounds, page, coord.z), phase.x), phase.y);`, 1]], 'hooks: thin shadow lookup');
  let v = vertex;
  if (def.vertex) {
    // hooks.ts hookVertexApply: model space after skinning, before finishVertex.
    v = withVertexHook(v, def, GL_VERTEX_MAIN_ANCHOR, GL_VERTEX_HOOK_ANCHOR, (fn, input) => `  {
    vec3 hn = n, ht = t;
    VertexHookOut hooked = ${fn}(${input});
    local = hooked.position;
    n = hooked.normal;
    t = hooked.tangent;
  }
`, 'frame.time.x', 'frame.counts.w', 'uint(frame.shadowAtlas.z)', 'the forward vertex stage');
  }
  if (!def.surface && !def.light && !def.adjustUv) return { vertex: v, fragment };
  // A surface or light hook's attributes and fields need the inputs and the block reads even without a vertex function.
  if (!def.vertex && (def.attributes.length > 0 || def.instance.length > 0)) {
    v = replaceOnce(v, GL_VERTEX_MAIN_ANCHOR, `\n${attributeInputs(def)}${def.instance.length > 0 ? INSTANCE_BLOCK : ''}${GL_VERTEX_MAIN_ANCHOR}`, 'the forward vertex stage entry');
  }
  // The user values and the field blocks as flat varyings of their own, the attributes as interpolated ones.
  const blocks = Array.from({ length: def.instance.length > 0 ? def.instanceBlocks : 0 }, (_, k) => k);
  const flat = (q: 'in' | 'out'): string => (q === 'in' ? 'flat in' : 'flat out');
  const varyings = (q: 'in' | 'out'): string => `${flat(q)} vec3 v_hookUser;${def.attributes.map((a, k) => `\n${q} ${GLSL_TYPES[a.type]} v_hookAttr${k};`).join('')}${blocks.map((k) => `\n${flat(q)} vec4 v_hookInst${k};`).join('')}`;
  v = replaceOnce(v, GL_VARYING_ANCHOR('out'), `${GL_VARYING_ANCHOR('out')}\n${varyings('out')}`, 'the vertex varyings');
  v = replaceOnce(v, GL_IDS_ANCHOR, `${GL_IDS_ANCHOR}\n  v_hookUser = ${USER};${def.attributes.map((_, k) => `\n  v_hookAttr${k} = a_hook${k};`).join('')}${blocks.map((k) => `\n  v_hookInst${k} = hookInstanceBlock(f.inst.transform, uint(frame.shadowAtlas.z), ${k}u);`).join('')}`, 'the vertex stage');
  let fr = replaceOnce(fragment, GL_VARYING_ANCHOR('in'), `${GL_VARYING_ANCHOR('in')}\n${varyings('in')}`, 'the fragment varyings');
  const unlit = fragment.includes('#define UNLIT');
  // The checker's stand-ins for the scene depth functions are left out: DEPTH_GLSL declares them.
  const module = !def.sceneDepth ? def.module : { decls: def.module.decls.filter((d) => !(d.env && d.kind === 'fn' && DEPTH_NAMES.includes(d.name))) };
  const hook = hookGlslNames(module, {
    environment: true, entryPoints: def.adjustUv ? ['adjustUv', 'surface', 'light'] : ['surface', 'light'], reserved: checkTextureNames(def, fr, glslIdentifiers(fr)),
  });
  // What a surface or light hook sees of the fragment's surface s0 (hooks.ts hookText's surfaceIn).
  const inputs = `v_world, v_uv.xy, frame.time.x, v_hookUser${def.params.length > 0 ? ', hookParamsOf(v_ids.x, frame.counts.w)' : ''}${attributesOf(def, 'v_hookAttr')}${def.instance.length > 0 ? `, hookInstanceOf(${Array.from({ length: def.instanceBlocks }, (_, k) => `v_hookInst${k}`).join(', ')})` : ''}${def.shared ? ', hookSharedOf(frame.counts.w)' : ''}`;
  const frame = def.surfaceFrame ? `, frame.camera.xyz, viewDirection(v_world), s0.ng, hookTangent(s0.ng), ${CAMERA_AXES}` : '';
  const frameGlue = !def.surfaceFrame ? '' : `
vec4 hookTangent(vec3 ng) {
  vec3 t = v_tangent.xyz - ng * dot(v_tangent.xyz, ng);
  float side = gl_FrontFacing ? 1.0 : -1.0;
  return vec4(t * inversesqrt(max(dot(t, t), 1e-20)), v_tangent.w) * side;
}
`;
  const uvGlue = !def.adjustUv ? '' : `
vec2 hookUv() {
  vec3 ng = normalize(v_normal) * (gl_FrontFacing ? 1.0 : -1.0);
  return ${hook.name('adjustUv')}(UvHookIn(${inputs}, frame.camera.xyz, viewDirection(v_world), ng, hookTangent(ng), ${CAMERA_AXES}));
}
`;
  // hooks.ts hookText: an optional output starts negative, and a light function reads what the surface function wrote.
  const outputs = surfaceOutputs(def.wgsl), written = outputs.filter((n) => def[n]);
  const surfaceIn = (lit: boolean): string => `SurfaceHookIn(s0.base, s0.alpha, s0.n, s0.roughness, s0.metallic, s0.occlusion, s0.emissive, ${outputs.map((n) => `${lit && def[n] ? OUTPUT_GLOBAL[n] : OUTPUT_START[n]}, `).join('')}${inputs}${frame})`;
  // hooks.ts hookText's hookSurfaceApply: the hook's results replace the surface's.
  const surfaceGlue = !def.surface ? '' : `
Surface hookSurfaceApply(Surface s0) {
  SurfaceHookIn h = ${hook.name('surface')}(${surfaceIn(false)});
  Surface s = s0;
  s.base = h.base;
  s.alpha = h.alpha;
  s.n = h.normal;
  s.roughness = clamp(h.roughness, ${f(MIN_ROUGHNESS)}, 1.0);
  s.metallic = clamp(h.metallic, 0.0, 1.0);
  s.occlusion = h.occlusion;
  s.emissive = h.emissive;
${written.map((n) => `  ${OUTPUT_GLOBAL[n]} = h.${n};\n`).join('')}  return s;
}
`;
  // hooks.ts hookText's hookLightSurface and hookLightApply: shadeSurface builds the surface once, after a surface hook,
  // and calls the hook through hookLightApply, as inside the light loops a local named light (the light's record) hides
  // a function of that name (the translation also renames the hook's light, which the engine's text uses).
  const lightGlue = !def.light ? '' : `
SurfaceHookIn hookLightSurface(Surface s0) {
  return ${surfaceIn(true)};
}
vec3 hookLightApply(SurfaceHookIn s, LightHookIn l) {
  return ${hook.name('light')}(s, l);
}
`;
  // Before shadeSurface (and the entry): the hook's text, its reads and its glue.
  const glue = `
// ---- hook ${def.name}
${def.custom ? `vec2 ${OUTPUT_GLOBAL.custom};\n` : ''}${def.screenReflection ? `float ${OUTPUT_GLOBAL.screenReflection};\n` : ''}${def.sceneDepth ? DEPTH_GLSL : ''}${hook.text}${paramsGlsl(def)}${sharedGlsl(def)}${instanceGlsl(def, false)}${frameGlue}${uvGlue}${surfaceGlue}${lightGlue}`;
  // Even an unlit hook can read the view (the stock unlit shader normally elides VIEW_GLSL).
  // A volume-faded text has it already (shaders/gl/volume-glass.glsl.ts).
  if ((def.surfaceFrame || def.sceneDepth) && !fr.includes('#if 1\n')) fr = replaceOnce(fr, '#if !defined(UNLIT) || defined(FOG)', '#if 1', 'the active camera');
  if (def.adjustUv) {
    fr = replaceOnce(fr, 'Surface sampleSurface(bool front) {', 'vec2 hookUv();\nSurface sampleSurface(bool front) {', 'the UV prototype');
    fr = replaceOnce(fr, 'vec2 uv = v_uv.xy;', 'vec2 uv = hookUv();', 'the primary coordinates');
    // Keep the pre-intersection footprint, even across a discontinuity in the height field.
    for (const [map, uv] of [['baseColorTex', 'uv'], ['normalTex', 'uvNormal'], ['ormTex', 'uvOrm'], ['emissiveTex', 'uvEmissive']]) {
      fr = replaceOnce(fr, `texture(${map}, ${uv})`, `textureGrad(${map}, ${uv}, dFdx(v_uv.xy), dFdy(v_uv.xy))`, 'the primary maps');
    }
    if (!def.surface && (!def.light || unlit)) fr = replaceOnce(fr, GL_SURFACE_ANCHOR, glue + GL_SURFACE_ANCHOR, 'the fragment entry');
  }
  if (def.ambient || def.reflection) fr = withSurfaceOutputs(fr, def);
  // An unlit program has no shadeSurface for a light function to be called from.
  const light = def.light && !unlit;
  if (light) fr = withLightHook(fr, glue);
  if (def.surface) {
    fr = replaceOnce(fr, GL_SURFACE_ANCHOR, `${light ? '' : glue}\nvoid main() {\n  Surface s = hookSurfaceApply(sampleSurface(gl_FrontFacing));`, 'the fragment entry');
  }
  return { vertex: v, fragment: fr };
}

/** hooks.ts withSurfaceOutputs on a lit fragment text: the hook's optional outputs in the engine's places. */
function withSurfaceOutputs(text: string, def: HookDef): string {
  const written = (['ambient', 'reflection'] as const).filter((n) => def[n]);
  let t = replaceOnce(text, 'struct Surface {', `${written.map((n) => `vec3 ${OUTPUT_GLOBAL[n]};\n`).join('')}struct Surface {`, 'the surface');
  t = replaceOnce(t, '!lightmapped && frame.time.w == 0.0', `!lightmapped && frame.time.w == 0.0${written.map((n) => ` && ${OUTPUT_GLOBAL[n]}.x < 0.0`).join('')}`, 'the indirect light');
  if (def.ambient) t = replaceOnce(t, '#ifdef CUSTOM_ENV\n  {\n', `  if (hookAmbient.x >= 0.0) { indirectDiffuse = hookAmbient; }\n#ifdef CUSTOM_ENV\n  {\n`, 'the ambient output');
  if (!def.reflection) return t;
  const pick = (own: string): string => `mix(${own}, hookReflection, bvec3(hookReflection.x >= 0.0))`;
  // The custom environment's and the coat's functions are in the text only where the program has them.
  const custom = t.includes('vec3 customEnvironment(Surface s,') ? 1 : 0, coat = t.includes('vec3 coatEnvironment(') ? 1 : 0;
  return editText(t, [
    [/  vec3 prefiltered = vec3\(0\.0\);\n  if \(frame\.exposure\.y > 0\.0\) \{\n[\s\S]*?\n  \}\n/g, (block: string) => `${block}  if (hookReflection.x >= 0.0) { prefiltered = hookReflection; }\n`, 1],
    ['  if (frame.exposure.y > 0.0) {\n    EnvironmentScatter metal', '  if (frame.exposure.y > 0.0 || hookReflection.x >= 0.0) {\n    EnvironmentScatter metal', custom],
    ['vec3 sharp = textureLod(envCube, direction, lod).rgb;', `vec3 sharp = ${pick('textureLod(envCube, direction, lod).rgb * frame.exposure.y')};`, custom],
    ['vec3 broad = textureLod(envCube, N, maxMip).rgb;', `vec3 broad = ${pick('textureLod(envCube, N, maxMip).rgb * frame.exposure.y')};`, custom],
    ['indirect += (single + multiple) * frame.exposure.y;', 'indirect += single + multiple;', custom],
    ['if (frame.exposure.y <= 0.0) { return vec3(0.0); }', 'if (frame.exposure.y <= 0.0 && hookReflection.x < 0.0) { return vec3(0.0); }', coat],
    ['vec3 prefiltered = textureLod(envCube, direction, lod).rgb * frame.exposure.y;', `vec3 prefiltered = ${pick('textureLod(envCube, direction, lod).rgb * frame.exposure.y')};`, coat],
  ], 'hooks: the reflection output');
}

/** The light loops' shadeSurface of a lit fragment text: its first line, before which a light hook's glue goes. */
const SHADE_SURFACE = '\nvec3 shadeSurface(Surface s) {\n';

/**
 * The fragment text with `glue` before shadeSurface and both light loops calling the light hook (hooks.ts
 * withLightHook): the surface it sees built before the loops, and in each the shadow apart from the radiance and the
 * engine's BRDF term handed to it. After the call the radiance takes its shadow, as the engine's line leaves it, for
 * what follows in the loop (a coat's highlight). Count-checked as the anchors are.
 */
function withLightHook(text: string, glue: string): string {
  // As in hooks.ts: the local loop's shadow lookup takes toLight, the directional loop's does not.
  let t = editText(text, [[GL_LIGHT_TERM, (_, shadow: string) => `    float hookShadow = 1.0;
    if (light.info.z != 0u) { hookShadow = ${shadow}; }
    direct += hookLightApply(hookSurf, LightHookIn(L, V, N, NoL, NoV, radiance, hookShadow, LIGHT_BRDF(L, NoL), ${shadow.includes('toLight') ? 'li, light.info.x & 255u, d2 * invDist' : 'frame.directional[k + 1u], light.info.x & 255u, 0.0'}));
    radiance *= hookShadow;`, 2]], 'hooks: the light loops');
  t = replaceOnce(t, GL_LIGHTS_ANCHOR, `  SurfaceHookIn hookSurf = hookLightSurface(s);\n${GL_LIGHTS_ANCHOR}`, 'shadeSurface');
  return replaceOnce(t, SHADE_SURFACE, `${glue}${SHADE_SURFACE}`, 'shadeSurface');
}

/**
 * A depth program's vertex and fragment texts with a casting vertex hook composed in (hooks.ts hookDepthWgsl): the
 * normal frame decoded as the forward stage decodes it, skinned, and handed to the hook, whose position is projected.
 * The time and the material stride come in the shadowHook uniform. A surface hook does not reach the depth pass.
 */
export function hookDepthGlsl(vertex: string, fragment: string, def: HookDef): { vertex: string; fragment: string } {
  if (def.shadowOpacity) fragment = replaceOnce(fragment, 'void main() {', `void main() {
  uvec2 cell = uvec2(gl_FragCoord.xy) & uvec2(1u);
  uint rank = (cell.x ^ cell.y) * 2u + cell.y;
  if (rank < ${4 - def.shadowOpacity * 4}u) { discard; }`, 'the thin shadow pattern');
  if (!def.vertex) return { vertex, fragment };
  const v = withVertexHook(vertex, def, GL_DEPTH_MAIN_ANCHOR, GL_DEPTH_HOOK_ANCHOR, (fn, input) => `  {
    vec3 hn = octDecode(a_normalTangent.xy), ht = octDecode(a_normalTangent.zw);
#ifdef SKINNED
    mat3 hs = mat3(r0.xyz, r1.xyz, r2.xyz);
    hn = hn * hs;
    ht = ht * hs;
#endif
    local = ${fn}(${input}).position;
  }
`, 'shadowHook.x', 'uint(shadowHook.y)', 'uint(shadowHook.z)', 'the depth vertex stage');
  // x the frame's time, y the material stride, z the instance fields' stride (shadow-views.ts writes them into WebGPU's view uniform).
  return { vertex: replaceOnce(v, 'uniform mat4 shadowViewProj;', 'uniform mat4 shadowViewProj;\nuniform vec4 shadowHook;', 'the shadow view'), fragment };
}

/**
 * A temporal antialiasing movers' vertex text (shaders/gl/taa-movers.glsl.ts) with a vertex hook composed in at its
 * anchors (`main`, `anchor`, passed in so that this module does not take the movers' text along): the normal frame
 * decoded and skinned as the depth programs hand it over, the hook's position taken, and the vertex marked invalid
 * (no position of last frame), so the resolve takes the current sample where the hooked surface is. The time and
 * strides come in the movers' block (mv.hook).
 */
export function hookMoversGlsl(vertex: string, def: HookDef, main: string, anchor: string): string {
  if (!def.vertex) return vertex;
  return withVertexHook(vertex, def, main, anchor, (fn, input) => `  {
    vec3 hn = octDecode(a_normalTangent.xy), ht = octDecode(a_normalTangent.zw);
#ifdef SKINNED
    mat3 hs = mat3(r0.xyz, r1.xyz, r2.xyz);
    hn = hn * hs;
    ht = ht * hs;
#endif
    local = ${fn}(${input}).position;
    invalid = true;
  }
`, 'mv.hook.x', 'uint(mv.hook.y)', 'uint(mv.hook.z)', 'the movers vertex stage');
}

/** The uniform block of a hooked line program's hook values (line-hooks.ts LINE_HOOK_FLOATS): user, then parameters. */
export const GL_LINE_HOOK_BLOCK = 'LineHook';

/**
 * A line program's vertex text (shaders/gl/lines.glsl.ts) with a line hook composed in, as line-hooks.ts
 * composeLineHook composes the WGSL: the hook's translation and the set's hook block (GL_LINE_HOOK_BLOCK, bound at
 * gl/lines.ts GL_LINE_HOOK_BINDING) before the entry, and the point's centre or the segment's two ends moved through the
 * hook in model space, before the world matrix. Names of the hook that the text also uses are renamed in the
 * translation; the names line hooks may not take at all are WGSL's (line-hooks.ts checkLineHook), as on WebGPU.
 */
export function hookLineGlsl(vertex: string, def: HookDef, shape: GlLineShape): string {
  const hook = hookGlslNames(def.module, { environment: true, entryPoints: ['vertex'], reserved: glslIdentifiers(vertex) });
  const params = def.params.map((p) => `lineHook.v[${(LINE_HOOK_PARAMS_AT + p.offset) >> 2}].${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
  const glue = `
// ---- line hook ${def.name}
${hook.text}
// The set's hook values: user (v[0].xyz), then its parameters (v[1] to v[3]).
layout(std140) uniform ${GL_LINE_HOOK_BLOCK} { vec4 v[${LINE_HOOK_FLOATS / 4}]; } lineHook;

// A vertex of the set moved by the hook, in model space: no normal, tangent or uv.
vec3 lineHookMove(vec3 p) {
  return ${hook.name('vertex')}(VertexHookIn(p, vec3(0.0), vec3(0.0), vec2(0.0), frame.time.x, lineHook.v[0].xyz${params.length > 0 ? `, HookParams(${params.join(', ')})` : ''})).position;
}
`;
  const what = `line hook ${def.name}`;
  let v = replaceOnce(vertex, GL_LINE_ENTRY_ANCHOR, `${glue}${GL_LINE_ENTRY_ANCHOR}`, `${what}: the line entry`);
  const moved = (anchor: string, input: string): string => editText(anchor, [[`vec4(${input}, 1.0)`, `vec4(lineHookMove(${input}), 1.0)`, 1]], what);
  if (shape === 'segment') {
    v = replaceOnce(v, GL_LINE_SEGMENT_A_ANCHOR, moved(GL_LINE_SEGMENT_A_ANCHOR, 'a0.xyz'), `${what}: a segment's first end`);
    v = replaceOnce(v, GL_LINE_SEGMENT_B_ANCHOR, moved(GL_LINE_SEGMENT_B_ANCHOR, 'a1.xyz'), `${what}: a segment's second end`);
  } else {
    v = replaceOnce(v, GL_LINE_POINT_ANCHOR, moved(GL_LINE_POINT_ANCHOR, 'a0.xyz'), `${what}: a point's centre`);
  }
  return v;
}
