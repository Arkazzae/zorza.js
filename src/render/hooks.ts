// Portable shader hooks (RFC 20 rung 1, ARCHITECTURE §20): a hook is WGSL a scene registers (SceneOptions.hooks) and
// its materials name (MaterialDesc.hook). Decision 5 makes a hook a template over the engine's own materials: a hooked
// material keeps lighting, shadows, instancing and batching, and its pipelines are the engine's forward and depth
// ones with the hook's functions composed in, numbered in the custom range of §20 (forward-variants.ts customIndex).
//
// A hook's WGSL declares any of
//   fn vertex(v: VertexHookIn) -> VertexHookOut      model space after skinning: move the position, turn the frame
//   fn surface(s: SurfaceHookIn) -> SurfaceHookIn    the surface before lighting (and before a mask's alpha test)
//   fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f   what one light reflects towards the eye, in place of the
//                                                    engine's BRDF term in both light loops (LIGHT_HOOK_IN)
// with any helpers. HOOK_ENVIRONMENT declares their structs. The source keeps to the portable subset
// (wgsl-subset.ts), so the WebGL 2 renderer can run it translated (gpu/hooks/wgsl-glsl.ts); a WGSL compile of it on the
// device (checkHookCompiles) reports what WebGPU refuses besides, at the hook's own lines.
//
// This module holds no WGSL of the engine's: forward-pipelines.ts and shadow-pipelines.ts hand it their module text,
// and it composes the hook at fixed anchors in that text (each must occur as often as expected, or composing throws,
// so a change to the forward or depth shader cannot drop a hook silently).

import { HOOK_PART_NAMES } from './hook-engine-names.ts';
import { attributeElementBytes, attributeFormatProblem, COMPACT_ATTRIBUTE_FORMATS, dataFormat } from '../core/attribute-format.ts';
import type { VertexAttributeFormat } from '../scene-contract/content-types.ts';
import { bindingsWgsl, hookTextureBindings, type BindingDef } from './bindings.ts';
import { editText } from '../../shaders/edit-text.ts';
import { HookShadowViewStruct, ShadowViewStruct, REGION_HOOK, REGION_SHARED, SHARED_FLOATS, SHARED_STRUCTS } from './material-layout.ts';
import { fail } from '../core/assert.ts';
import { glslReserves, RESERVED_WORDS } from '../gpu/hooks/glsl-reserved.ts';
import { packNamedFloats, PARAM_NAME, PARAM_WIDTH } from './named-floats.ts';
export { packNamedFloats } from './named-floats.ts';
import { WGSL_RESERVED } from '../gpu/hooks/wgsl-reserved.ts';
import { checkHook, checkVertexStage, reachableFunctions, sameType, typeName, type FnDecl, type WType } from '../gpu/hooks/wgsl-subset.ts';
import {
  HOOK_PARAM_FLOATS, MAX_HOOK_ATTRIBUTES, HOOK_ATTRIBUTE_LOCATION, HOOK_ATTRIBUTE_VARYING, MAX_HOOK_VARYINGS, INSTANCE_FIELD_FLOATS, MAX_HOOK_TEXTURES, HOOK_TEXTURE_BINDING, HOOK_SAMPLER_BINDING, MAX_HOOKS,
  type HookParamType, type HookParam, type HookAttribute, type HookDesc, type HookDef, type HookRegistry,
} from './hook-core.ts';
export {
  HOOK_PARAM_FLOATS, MAX_HOOK_ATTRIBUTES, HOOK_ATTRIBUTE_LOCATION, HOOK_ATTRIBUTE_VARYING, MAX_HOOK_VARYINGS, INSTANCE_FIELD_FLOATS, MAX_HOOK_TEXTURES, HOOK_TEXTURE_BINDING, HOOK_SAMPLER_BINDING, HOOK_STREAM_SLOT, MAX_HOOKS, createHookRegistry, hookStreamLayout,
} from './hook-core.ts';
export type { HookParamType, HookParam, HookAttribute, HookAttributeDesc, HookDesc, HookDef, HookRegistry } from './hook-core.ts';

/** The names an engine module declares at module scope (functions, structs, constants, overrides, variables). */
export function engineModuleNames(...texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) {
    // Attributes may come first: the bindings (@group(g) @binding(b) var …) are module-scope names too.
    for (const m of t.matchAll(/^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:fn|struct|const|override|alias|var(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/gm)) out.add(m[1]);
  }
  return out;
}

/** The structs a hook's functions take and return, for a hook that declares no parameters. */
export const HOOK_ENVIRONMENT: string = environmentText('');

/** The environment's text; `fields` is appended to the fields of VertexHookIn and SurfaceHookIn. */
function environmentText(fields: string, frame = false, outputs: readonly SurfaceOutput[] = []): string {
  const inputs = `world: vec3f, uv: vec2f, time: f32, user: vec3f${fields}`
    + (frame ? ', eye: vec3f, view: vec3f, geometricNormal: vec3f, tangent: vec4f, cameraRight: vec3f, cameraUp: vec3f' : '');
  return /* wgsl */ `
struct VertexHookIn { position: vec3f, normal: vec3f, tangent: vec3f, uv: vec2f, time: f32, user: vec3f${fields} }
struct VertexHookOut { position: vec3f, normal: vec3f, tangent: vec3f }
struct SurfaceHookIn { base: vec3f, alpha: f32, normal: vec3f, roughness: f32, metallic: f32, occlusion: f32, emissive: vec3f, ${outputs.map((n) => `${n}: ${OUTPUT_TYPE[n]}, `).join('')}${inputs} }${frame ? `\nstruct UvHookIn { ${inputs} }` : ''}
`;
}

/**
 * The struct a light hook takes for each light that reaches the surface (N·L > 0, in range, its channel the
 * instance's), in world space: `direction` towards the light, `view` towards the eye, the shading `normal`, their
 * cosines `NoL` and `NoV`, the light's `color` at the surface (colour × intensity × attenuation × spot × layer, without
 * shadow), its `shadow` (1 lit, 0 shadowed) and `brdf`, the engine's own BRDF term for it (diffuse and specular), so
 * `l.brdf * (l.color * l.shadow)` is what the engine adds. It also says which light it is: `index`, its place in the
 * scene's light list (Light.index); `kind`, 0 point, 1 spot (the shaped lights of zorzajs/lights too), 2 directional;
 * and `dist`, the distance from the surface to the light's position, 0 for a directional light.
 * Declared in the environment of a hook that declares `light`.
 */
export const LIGHT_HOOK_IN: string = 'struct LightHookIn { direction: vec3f, view: vec3f, normal: vec3f, NoL: f32, NoV: f32, color: vec3f, shadow: f32, brdf: vec3f, index: u32, kind: u32, dist: f32 }\n';

/**
 * Whether a hook's environment declares LightHookIn: its source names `fn light` (checking and composing ask the same
 * question of the same text, so a hook checked with the struct is composed with it).
 */
function declaresLight(source: string): boolean {
  return /\bfn\s+light\b/.test(source);
}

/**
 * A surface hook's optional outputs, as SurfaceHookIn names them. `ambient` and `reflection` replace light of the
 * engine's; `custom` is two values of the hook's own that the surface function writes and the light function reads;
 * `screenReflection` is the share of the fragment's reflection that screen-space reflections may replace.
 */
export type SurfaceOutput = 'ambient' | 'reflection' | 'custom' | 'screenReflection';

/**
 * The optional outputs a hook's environment has: those its source names as a field (`.ambient`, `.reflection`, `.custom`,
 * `.screenReflection`), outside comments. A parameter, attribute or instance field of the same name (`s.params.ambient`) is not one. In a source with
 * a struct of its own that has such a field, only the field of a value that holds a SurfaceHookIn is one.
 */
export function surfaceOutputs(source: string): SurfaceOutput[] {
  const code = source.split(/\/\/.*|\/\*[\s\S]*?\*\//).join(' ');
  return (['ambient', 'reflection', 'custom', 'screenReflection'] as const).filter((n) => {
    const own = new RegExp(`\\bstruct\\s+\\w+\\s*\\{[^}]*\\b${n}\\s*:`).test(code);
    const before = own ? `\\b(?:${surfaceValues(code)})\\s*` : '(?<!\\b(?:params|attributes|instance)\\s*)';
    return new RegExp(`${before}\\.\\s*${n}\\b`).test(code);
  });
}

/**
 * The names that hold a SurfaceHookIn, as alternatives of a RegExp: what is declared with the type, and what is set from
 * one of those, from the struct's constructor or from a function that returns it.
 */
function surfaceValues(code: string): string {
  const names = new Set(code.match(/\b\w+(?=\s*:\s*SurfaceHookIn\b)/g));
  const makers = new Set(['SurfaceHookIn', ...Array.from(code.matchAll(/\bfn\s+(\w+)\s*\([^{]*->\s*SurfaceHookIn\b/g), (m) => m[1])]);
  for (let size = -1; size !== names.size;) {
    size = names.size;
    for (const [, to, from, call] of code.matchAll(/\b(?:var|let)\s+(\w+)\s*=\s*(\w+)\b(\s*\()?(?!\s*\.)/g)) {
      if ((call === undefined ? names : makers).has(from)) names.add(to);
    }
  }
  // None at all matches nothing.
  return [...names].join('|') || '(?!)';
}

/** A mesh attribute's name as the pack format has it (src/asset/pack-format.ts vertexAttributeNameProblem). */
const ATTRIBUTE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

/**
 * The structs a hook's functions take and return: HOOK_ENVIRONMENT, with, for a hook that declares them, the struct
 * HookParams of its parameters as the `params` field of VertexHookIn and SurfaceHookIn, and the struct HookAttributes
 * of the vertex attributes it reads as their `attributes` field, each in declaration order.
 */
export function hookEnvironment(
  params: readonly HookParam[], attributes: readonly HookAttribute[] = [], instance: readonly HookParam[] = [], textures: readonly string[] = [],
  light = false, frame = false, dims = 0, outputs: readonly SurfaceOutput[] = [], shared: readonly HookParam[] = [],
): string {
  if (light) return `${hookEnvironment(params, attributes, instance, textures, false, frame, dims, outputs, shared)}${LIGHT_HOOK_IN}`;
  if (!frame && outputs.length === 0 && params.length === 0 && attributes.length === 0 && instance.length === 0 && textures.length === 0 && shared.length === 0) return HOOK_ENVIRONMENT;
  let structs = '', fields = '';
  if (params.length > 0) {
    structs += `\nstruct HookParams { ${params.map((p) => `${p.name}: ${p.type}`).join(', ')} }`;
    fields += ', params: HookParams';
  }
  if (attributes.length > 0) {
    structs += `\nstruct HookAttributes { ${attributes.map((a) => `${a.name}: ${a.type}`).join(', ')} }`;
    fields += ', attributes: HookAttributes';
  }
  if (instance.length > 0) {
    structs += `\nstruct HookInstance { ${instance.map((f) => `${f.name}: ${f.type}`).join(', ')} }`;
    fields += ', instance: HookInstance';
  }
  // `shared` is a word both languages keep: the field is `globals`.
  if (shared.length > 0) {
    structs += `\nstruct HookShared { ${shared.map((p) => `${p.name}: ${p.type}`).join(', ')} }`;
    fields += ', globals: HookShared';
  }
  // The material's hook textures (MaterialDesc.hookTextures) and the material's sampler, at their group 1 bindings.
  const bound = textures.length === 0 ? ''
    : `${textures.map((t, k) => `@group(1) @binding(${HOOK_TEXTURE_BINDING + k}) var ${t}: ${TEXTURE_TYPES[hookTextureBindings.shapes?.[dims >>> 24]?.[k] ?? '2d']}<f32>;\n`).join('')}@group(1) @binding(${HOOK_SAMPLER_BINDING}) var hookSampler: sampler;\n`;
  return `${structs}${environmentText(fields, frame, outputs)}${bound}`;
}


/** Whether a hook's source calls the engine's sceneDepthAt (not one of its own of that name), outside comments. */
function readsSceneDepth(source: string): boolean {
  const code = source.split(/\/\/.*|\/\*[\s\S]*?\*\//).join(' ');
  return /\bsceneDepthAt\s*\(/.test(code) && !/\bfn\s+sceneDepthAt\b/.test(code);
}

/** What the checker sees of the scene depth functions: their signatures, with stand-in bodies that are never drawn. */
const DEPTH_STUBS = `fn sceneDepthAt(uv: vec2f) -> f32 { return uv.x; }
fn sceneWorldAt(uv: vec2f, depth: f32) -> vec3f { return vec3f(uv, depth); }
fn sceneProject(world: vec3f) -> vec4f { return vec4f(world, 1.0); }
`;

/** Group 3 of a variant whose hook reads the scene depth. */
const SCENE_DEPTH_GROUP: readonly BindingDef[] = [
  { binding: 0, wgsl: 'var sceneDepthTex: texture_depth_2d', visibility: 2 /* FRAGMENT */, entry: { texture: { sampleType: 'depth' } } },
];

/** What a hook that reads the scene depth carries (HookDef.sceneDepth). */
const SCENE_DEPTH: NonNullable<HookDef['sceneDepth']> = {
  name: 'scene-depth', group: SCENE_DEPTH_GROUP,
  check(where, m) {
    // Group 3 holds the depth, so glass and a volume-faded material, which read their own there, are out.
    const blended = m.alphaMode !== undefined && m.alphaMode !== 'opaque' && m.alphaMode !== 'mask';
    if (!blended || m.volumeFade || (m.glass != null && m.glass.transmission > 0 && m.unlit !== true)) {
      fail(`${where} calls sceneDepthAt, which a blended material (alphaMode 'blend', 'additive', 'premultiplied' or 'multiply') without glass or volumeFade takes`);
    }
  },
};

/** The scene depth functions of a forward module, as screen hooks have them (screen-hooks.ts). */
const DEPTH_WGSL = `${bindingsWgsl(3, SCENE_DEPTH_GROUP)}fn sceneDepthAt(uv: vec2f) -> f32 {
  return textureLoad(sceneDepthTex, vec2i(clamp(uv * frame.viewport.xy, vec2f(0.0), frame.viewport.xy - 1.0)), 0);
}
fn sceneWorldAt(uv: vec2f, depth: f32) -> vec3f {
  let p = frame.invViewProj * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth, 1.0);
  let w = max(p.w, 1e-8);
  return (p.xyz + frame.camera.xyz * (w - p.w)) / w;
}
fn sceneProject(world: vec3f) -> vec4f {
  let p = frame.viewProj * vec4f(world, 1.0);
  return vec4f(p.xy * vec2f(0.5, -0.5) + vec2f(0.5 * p.w), p.zw);
}
`;

/** The WGSL texture type of each view dimension of a hook's texture. */
export const TEXTURE_TYPES: Readonly<Partial<Record<GPUTextureViewDimension, string>>> = { '2d': 'texture_2d', '3d': 'texture_3d', '2d-array': 'texture_2d_array' };

/** How many distinct shape lists the seven bits of HookDef.dims can name. */
const MAX_SHAPE_LISTS = 127;

/**
 * HookDesc.textureTypes over the hook's texture names, as HookDef.dims holds them: the id of this list of shapes in
 * hookTextureBindings.shapes, at GROUP_HOOK_DIMS_SHIFT; 0 where every texture is 2D.
 */
export function packTextureDims(where: string, textures: readonly string[], types: unknown): number {
  if (types === undefined) return 0;
  if (types === null || typeof types !== 'object' || Array.isArray(types)) fail(`${where}: textureTypes must be an object of texture name: '3d' | '2d-array'`);
  const shapes: GPUTextureViewDimension[] = textures.map(() => '2d');
  for (const [name, type] of Object.entries(types)) {
    const k = textures.indexOf(name);
    if (k < 0) fail(`${where}: textureTypes names '${name}', which is not one of its textures (${textures.join(', ') || 'it declares none'})`);
    if (type !== '3d' && type !== '2d-array') fail(`${where}: texture ${name} has type '${String(type)}', not '3d' or '2d-array'`);
    shapes[k] = type;
  }
  if (shapes.every((s) => s === '2d')) return 0;
  const lists = hookTextureBindings.shapes ??= [[]];
  let id = lists.findIndex((list) => list.join() === shapes.join());
  if (id < 0) {
    if (lists.length > MAX_SHAPE_LISTS) fail(`${where}: the hooks of this page already use ${MAX_SHAPE_LISTS} different lists of texture shapes, the most there can be`);
    id = lists.push(shapes) - 1;
  }
  return id << 24;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ENV_STRUCTS = ['VertexHookIn', 'VertexHookOut', 'SurfaceHookIn', 'LightHookIn', 'HookParams', 'HookAttributes', 'HookInstance'];
/** Names the composition adds to the engine's modules; a hook may not declare them. */
const COMPOSED_NAMES = [
  'hookVertexApply', 'hookSurfaceApply', 'hookOctDecode', 'hookUserOf', 'hookUser', 'hookParamsOf', 'hookSharedOf', 'HookShared', 'hookAttributesOf', 'HookAttrIn',
  'hookInstanceBlock', 'hookInstanceOf', 'hookInstanceAt', 'hookSampler', 'hookLightApply', 'hookLightSurface', 'hookAmbient', 'hookReflection', 'hookCustom', 'hookScreenReflection',
  ...ENV_STRUCTS,
];

/** A hook's declared parameters, packed in declaration order: each at the next float that keeps it within one vec4f. */
export function packHookParams(hook: string, params: unknown): HookParam[] {
  if (params === undefined) return [];
  if (params === null || typeof params !== 'object' || Array.isArray(params)) fail(`hook ${hook}: params must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  return packNamedFloats(`hook ${hook}`, 'parameter', params as Record<string, unknown>, HOOK_PARAM_FLOATS, RESERVED_WORDS);
}


/** The vertex attributes a hook reads, packed tight in declaration order, each at a vertex input location of its own. */
export function packHookAttributes(hook: string, attributes: unknown): HookAttribute[] {
  if (attributes === undefined) return [];
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
    fail(`hook ${hook}: attributes must be an object of mesh attribute name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f', or { type, format }`);
  }
  const out: HookAttribute[] = [];
  let at = 0;
  for (const [name, given] of Object.entries(attributes)) {
    const spelled: { type?: unknown; format?: unknown } = given !== null && typeof given === 'object' ? given : { type: given };
    const type = spelled.type;
    if (!ATTRIBUTE_NAME.test(name)) fail(`hook ${hook}: attribute name ${name} is not a mesh attribute's: 1 to 32 letters, digits and underscores starting with a letter`);
    // The engine declares the name in its WGSL and its GLSL glue as spelled (a mesh attribute named so cannot be read).
    if (WGSL_RESERVED.has(name)) fail(`hook ${hook}: attribute name ${name} is a word WGSL reserves`);
    if (glslReserves(name)) fail(`hook ${hook}: attribute name ${name} is a word GLSL reserves, so the hook could not run on WebGL 2`);
    if (typeof type !== 'string' || !Object.hasOwn(PARAM_WIDTH, type)) fail(`hook ${hook}: attribute ${name} has type ${String(type)}, not 'f32', 'vec2f', 'vec3f' or 'vec4f'`);
    if (out.length === MAX_HOOK_ATTRIBUTES) fail(`hook ${hook}: reads at most ${MAX_HOOK_ATTRIBUTES} vertex attributes, as a mesh has at most ${MAX_HOOK_ATTRIBUTES}`);
    const width = PARAM_WIDTH[type as HookParamType];
    const problem = attributeFormatProblem(spelled.format, width);
    if (problem !== null) fail(`hook ${hook}: attribute ${name} ${problem}`);
    const format = (spelled.format ?? 'float32') as VertexAttributeFormat;
    // The GL types: FLOAT, UNSIGNED_BYTE and HALF_FLOAT.
    out.push({
      name, type: type as HookParamType, width, offset: at, location: HOOK_ATTRIBUTE_LOCATION + out.length,
      ...(format === 'float32' ? { format: (width === 1 ? format : `float32x${width}`) as GPUVertexFormat, size: width, glType: 0x1406, unorm: false }
        : { format, size: COMPACT_ATTRIBUTE_FORMATS[format].components, glType: format === 'unorm8x4' ? 0x1401 : 0x140b, unorm: format === 'unorm8x4' }),
    });
    at += attributeElementBytes(width, format) / 4;
  }
  return out;
}

/** A hook's texture names: unique, at most 8, legal in WGSL and GLSL, and none the engine's shaders declare. */
export function checkTextureNames(hook: string, textures: unknown, engineNames: ReadonlySet<string>): string[] {
  if (textures === undefined) return [];
  if (!Array.isArray(textures)) fail(`hook ${hook}: textures must be an array of names`);
  if (textures.length > MAX_HOOK_TEXTURES) fail(`hook ${hook}: samples at most ${MAX_HOOK_TEXTURES} textures, not ${textures.length}`);
  const out: string[] = [];
  for (const t of textures) {
    if (typeof t !== 'string' || !PARAM_NAME.test(t)) fail(`hook ${hook}: texture name ${String(t)} is not a lower-case letter followed by up to 31 letters or digits`);
    if (WGSL_RESERVED.has(t)) fail(`hook ${hook}: texture name ${t} is a word WGSL reserves`);
    if (glslReserves(t)) fail(`hook ${hook}: texture name ${t} is a word GLSL reserves, so the hook could not run on WebGL 2`);
    if (engineNames.has(t) || COMPOSED_NAMES.includes(t) || HOOK_PART_NAMES.includes(t)) fail(`hook ${hook}: texture name ${t} is a name of the engine's shaders; rename it`);
    if (out.includes(t)) fail(`hook ${hook}: texture ${t} is named twice`);
    out.push(t);
  }
  return out;
}

function sameParams(a: readonly { name: string; type: HookParamType }[], b: readonly { name: string; type: HookParamType }[]): boolean {
  return a.length === b.length && a.every((p, i) => p.name === b[i].name && p.type === b[i].type);
}

/**
 * Checks a hook's description and source and returns its definition, not yet registered. `engineNames`: the names
 * the engine's modules declare at module scope (engineModuleNames), which the hook's own may not take.
 */
export function checkHookDesc(d: HookDesc, engineNames: ReadonlySet<string>): Omit<HookDef, 'id'> {
  if (d === null || typeof d !== 'object') fail('hooks: expected { name, wgsl, maxDisplacement?, castShadows?, shadowOpacity?, receiveIrradianceGrid?, params?, attributes?, instance?, textures? }');
  if (typeof d.name !== 'string' || !NAME.test(d.name)) fail(`hooks: name ${String(d.name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  if (typeof d.wgsl !== 'string') fail(`hook ${d.name}: wgsl must be a string`);
  const params = packHookParams(d.name, d.params), attributes = packHookAttributes(d.name, d.attributes);
  if (d.instance !== undefined && (d.instance === null || typeof d.instance !== 'object' || Array.isArray(d.instance))) {
    fail(`hook ${d.name}: instance must be an object of field name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  }
  const instance = d.instance === undefined ? [] : packNamedFloats(`hook ${d.name}`, 'instance field', d.instance, INSTANCE_FIELD_FLOATS, RESERVED_WORDS);
  if (d.receiveIrradianceGrid !== undefined && typeof d.receiveIrradianceGrid !== 'boolean') fail(`hook ${d.name}: receiveIrradianceGrid must be a boolean`);
  if (d.surfaceFrame !== undefined && typeof d.surfaceFrame !== 'boolean') fail(`hook ${d.name}: surfaceFrame must be a boolean`);
  const surfaceFrame = d.surfaceFrame === true;
  // Optional globals apply to texture bindings and source declarations alike. Older hooks can still use them.
  if (d.receiveIrradianceGrid) engineNames = new Set([...engineNames, 'gridLobes', 'gridVisibility', 'gridDiffuse', 'gridCellDiffuse', 'gridRecord', 'irradianceGrid']);
  if (surfaceFrame) engineNames = new Set([...engineNames, 'hookUv', 'hookTangent']);
  const textures = checkTextureNames(d.name, d.textures, engineNames);
  const dims = packTextureDims(`hook ${d.name}`, textures, d.textureTypes);
  const light = declaresLight(d.wgsl), outputs = surfaceOutputs(d.wgsl);
  const depth = readsSceneDepth(d.wgsl);
  if (depth && textures.length === MAX_HOOK_TEXTURES) {
    fail(`hook ${d.name}: calls sceneDepthAt, which takes one of a hook's ${MAX_HOOK_TEXTURES} textures; it declares ${textures.length} of its own`);
  }
  const shared = d.shared === undefined ? [] : packNamedFloats(`hook ${d.name}`, 'shared value', d.shared, SHARED_FLOATS, RESERVED_WORDS);
  const environment = hookEnvironment(params, attributes, instance, textures, light, surfaceFrame, dims, outputs, shared) + (depth ? DEPTH_STUBS : '');
  const module = checkHook({ name: d.name, source: d.wgsl, environment });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (engineNames.has(x.name) || COMPOSED_NAMES.includes(x.name) || HOOK_PART_NAMES.includes(x.name)) {
      fail(`hook ${d.name}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the engine's shaders; rename it`);
    }
  }
  const fn = (n: string): FnDecl | undefined => own.find((x): x is FnDecl => x.kind === 'fn' && x.name === n);
  const vertex = fn('vertex'), surface = fn('surface'), lightFn = fn('light');
  // A helper named adjustUv in pre-existing source has no special meaning.
  const adjust = surfaceFrame ? fn('adjustUv') : undefined;
  if (adjust === undefined && vertex === undefined && surface === undefined && lightFn === undefined) fail(`hook ${d.name}: declares none of fn vertex, fn surface and fn light`);
  const struct = (n: string): WType => (module.decls.find((x) => x.kind === 'struct' && x.name === n) as { type: WType }).type;
  const signature = (f: FnDecl, arg: string, ret: string): void => {
    if (f.params.length !== 1 || !sameType(f.params[0].type, struct(arg)) || !sameType(f.ret, struct(ret))) {
      fail(`hook ${d.name}: ${f.pos.line}:${f.pos.col}: ${f.name} must be fn ${f.name}(${f.name === 'vertex' ? 'v' : 's'}: ${arg}) -> ${ret}, not (${f.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(f.ret)}`);
    }
  };
  if (vertex !== undefined) {
    signature(vertex, 'VertexHookIn', 'VertexHookOut');
    checkVertexStage(`hook ${d.name}`, vertex);
    if (depth && [...reachableFunctions([vertex])].some((f) => f.name === 'sceneDepthAt')) fail(`hook ${d.name}: fn vertex reaches sceneDepthAt, which only the fragment stage reads`);
  }
  if (surface !== undefined) signature(surface, 'SurfaceHookIn', 'SurfaceHookIn');
  if (adjust && (adjust.params.length !== 1 || !sameType(adjust.params[0].type, struct('UvHookIn'))
    || !sameType(adjust.ret, { k: 'vec', n: 2, s: 'f32' }))) {
    fail(`hook ${d.name}: ${adjust.pos.line}:${adjust.pos.col}: adjustUv must be fn adjustUv(u: UvHookIn) -> vec2f`);
  }
  if (lightFn !== undefined) {
    const f = lightFn;
    if (f.params.length !== 2 || !sameType(f.params[0].type, struct('SurfaceHookIn')) || !sameType(f.params[1].type, struct('LightHookIn'))
      || !sameType(f.ret, { k: 'vec', n: 3, s: 'f32' })) {
      fail(`hook ${d.name}: ${f.pos.line}:${f.pos.col}: light must be fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f, not (${f.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(f.ret)}`);
    }
  }
  let maxDisplacement = 0;
  if (vertex !== undefined) {
    if (!(typeof d.maxDisplacement === 'number' && Number.isFinite(d.maxDisplacement) && d.maxDisplacement >= 0)) {
      fail(`hook ${d.name}: a vertex hook needs maxDisplacement, how far it moves a vertex (a finite number ≥ 0), not ${String(d.maxDisplacement)}`);
    }
    maxDisplacement = d.maxDisplacement;
  } else if (d.maxDisplacement !== undefined) fail(`hook ${d.name}: maxDisplacement belongs to a vertex hook`);
  if (d.castShadows !== undefined && typeof d.castShadows !== 'boolean') fail(`hook ${d.name}: castShadows must be a boolean`);
  const opacity = d.shadowOpacity;
  if (opacity !== undefined && opacity !== 0 && opacity !== 0.25 && opacity !== 0.5 && opacity !== 0.75) {
    fail(`hook ${d.name}: shadowOpacity must be 0, 0.25, 0.5 or 0.75`);
  }
  if (opacity && d.castShadows === false) fail(`hook ${d.name}: a positive shadowOpacity conflicts with castShadows: false`);
  const instanceBlocks = instance.length === 0 ? 0 : ((instance[instance.length - 1].offset + instance[instance.length - 1].width + 3) >> 2);
  // A surface or light hook's attributes and instance fields reach the fragment stage through varyings of their own.
  if ((adjust !== undefined || surface !== undefined || lightFn !== undefined) && attributes.length + instanceBlocks > MAX_HOOK_VARYINGS) {
    fail(`hook ${d.name}: a ${surface !== undefined ? 'surface' : adjust ? 'UV' : 'light'} hook gets its attributes and instance fields through at most ${MAX_HOOK_VARYINGS} varyings (one an attribute, one each vec4f of fields); it needs ${attributes.length + instanceBlocks}`);
  }
  return {
    name: d.name, wgsl: d.wgsl, surfaceFrame, adjustUv: adjust !== undefined, vertex: vertex !== undefined, surface: surface !== undefined, light: lightFn !== undefined, maxDisplacement,
    // A hook that moves nothing casts its meshes' own shadows; one that moves them says so (HookDesc.castShadows).
    castShadows: d.castShadows ?? (vertex === undefined || !!opacity), receiveIrradianceGrid: d.receiveIrradianceGrid === true,
    ...(opacity ? { shadowOpacity: opacity } : d.castShadows === undefined && vertex !== undefined ? { quiet: true } : {}),
    params, attributes, attributeStride: attributes.reduce((n, a) => n + attributeElementBytes(a.width, dataFormat(a.format)), 0), instance, instanceBlocks, textures,
    // Only a surface function writes them; absent otherwise, so such a hook's record is what it was.
    ...(surface !== undefined ? Object.fromEntries(outputs.map((n) => [n, true])) : {}),
    // Absent when every texture is 2D, so such a hook's record is what it was.
    ...(dims === 0 ? {} : { dims }),
    ...(depth ? { sceneDepth: SCENE_DEPTH } : {}),
    ...(shared.length > 0 ? { shared } : {}),
    module,
  };
}

/**
 * Registers a scene's hooks (createScene, load time). A name registered before keeps its definition when the
 * description is the same, and is refused when it differs: custom pipelines are kept for the engine's life by id.
 */
export function registerHooks(reg: HookRegistry, descs: readonly HookDesc[], engineNames: ReadonlySet<string>): HookDef[] {
  if (!Array.isArray(descs)) fail('hooks: expected an array of hook descriptions');
  return registerCheckedHooks(reg, Array.from(descs, d => checkHookDesc(d, engineNames)));
}

/** Both renderers validate the module before registration. Reuse its typed tree and call graph. */
export function registerCheckedHooks(reg: HookRegistry, defs: readonly Omit<HookDef, 'id'>[]): HookDef[] {
  // A caller can pass a list produced by Array.map, which skips missing descriptors.
  // Check for holes before assigning any lifetime ids.
  for (const def of defs) if (!def) fail('hooks: expected an array of hook descriptions');
  const out: HookDef[] = [], seen = new Set<string>();
  for (const checked of defs) {
    if (seen.has(checked.name)) fail(`hooks: '${checked.name}' is given twice`);
    seen.add(checked.name);
    const known = reg.byName.get(checked.name);
    if (known !== undefined) {
      if (known.wgsl !== checked.wgsl || known.surfaceFrame !== checked.surfaceFrame || known.maxDisplacement !== checked.maxDisplacement || known.castShadows !== checked.castShadows
        || known.shadowOpacity !== checked.shadowOpacity || known.receiveIrradianceGrid !== checked.receiveIrradianceGrid
        || !sameParams(known.params, checked.params) || !sameParams(known.attributes, checked.attributes) || String(known.attributes.map((a) => a.format)) !== String(checked.attributes.map((a) => a.format)) || !sameParams(known.instance, checked.instance) || !sameParams(known.shared ?? [], checked.shared ?? [])
        || known.textures.join() !== checked.textures.join() || known.dims !== checked.dims) {
        fail(`hook ${checked.name}: another scene registered this name with other source or options; hooks keep their name for the engine's life`);
      }
      out.push(known);
      continue;
    }
    if (reg.list.length > MAX_HOOKS) fail(`hook ${checked.name}: an engine registers at most ${MAX_HOOKS} hooks in its life`);
    const def: HookDef = { id: reg.list.length, ...checked };
    reg.list.push(def);
    reg.byName.set(def.name, def);
    out.push(def);
  }
  return out;
}

/**
 * Compiles a hook's WGSL with its environment on the device and throws an EngineError with WebGPU's messages, at
 * the hook's own lines, if it refuses it (what the portable subset accepts, WebGPU may still refuse).
 */
export async function checkHookCompiles(
  device: GPUDevice, def: Pick<HookDef, 'name' | 'wgsl' | 'params' | 'attributes' | 'instance' | 'textures' | 'dims' | 'surfaceFrame' | 'sceneDepth' | 'shared'>,
): Promise<void> {
  const env = hookEnvironment(def.params, def.attributes, def.instance, def.textures, declaresLight(def.wgsl), def.surfaceFrame, def.dims, surfaceOutputs(def.wgsl), def.shared)
    + (def.sceneDepth ? DEPTH_STUBS : '');
  const envLines = env.split('\n').length - 1;
  const module = device.createShaderModule({ label: `hook ${def.name}`, code: `${env}${def.wgsl}` });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    fail(`hook ${def.name}: WebGPU refuses it: ${errors.map((m) => `${m.lineNum - envLines}:${m.linePos}: ${m.message}`).join('; ')}`);
  }
}


// ---------------------------------------------------------------------------
// Composition into the engine's WGSL

/** The forward vertex entry points' last line (vs_static, vs_skinned), where a vertex hook goes. */
export const FORWARD_VERTEX_ANCHOR: string = 'return finishVertex(f, local, n, t, select(-1.0, 1.0, v.position.w > 0.5), v.uv);';
/** The forward fragment entry points' first line (fs_opaque, fs_mask, fs_blend), where a surface hook goes. */
export const FORWARD_SURFACE_ANCHOR: string = 'let s = sampleSurface(in, front);';
export const DEPTH_STATIC_ANCHOR: string = 'return depthVertex(f, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, v.uv);';
export const DEPTH_SKINNED_ANCHOR: string = 'return depthVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), v.uv);';
export const DEPTH_VIEW_ANCHOR: string = ShadowViewStruct.wgsl.trimEnd();
/** The forward varyings' last field and finishVertex's line that fills it: a surface hook's user values follow. */
export const FORWARD_VARYING_ANCHOR: string = '  @location(5) @interpolate(flat) ids: vec4u, // x material slot, y flags, z light mask';
export const FORWARD_IDS_ANCHOR: string = '  o.ids = vec4u(inst.material, inst.flags, inst.lightMask, 0u);';
/** The entry points' signatures, which a hook reading vertex attributes extends by its own inputs (HookAttrIn). */
export const FORWARD_STATIC_ENTRY: string = 'fn vs_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VsOut {';
export const FORWARD_SKINNED_ENTRY: string = 'fn vs_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VsOut {';
export const DEPTH_STATIC_ENTRY: string = 'fn vs_depth_static(v: StaticIn, @builtin(instance_index) ii: u32) -> DepthOut {';
export const DEPTH_SKINNED_ENTRY: string = 'fn vs_depth_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> DepthOut {';


/** Adds the hook's vertex inputs to an entry point's signature. */
function withAttributeInputs(text: string, entry: string, what: string): string {
  return replaceAll(text, entry, editText(entry, [[', @builtin(instance_index) ii: u32)', ', @builtin(instance_index) ii: u32, ha: HookAttrIn)', 1]], what), 1, what);
}

function replaceAll(text: string, anchor: string, by: string, expected: number, what: string): string {
  return editText(text, [[anchor, by, expected]], `hooks: ${what}`);
}

/** The MaterialParams field (material-layout.ts MaterialStruct) holding floats 4k…4k+3 of a hook block. */
export const BLOCK_FIELDS = ['baseColor', 'emissive', 'pbr'];

/**
 * The active camera's right and up axes in world space (UvHookIn and a surface frame's cameraRight and cameraUp): the
 * first two rows of the frame's view matrix, which viewDirection reads the third of.
 */
const CAMERA_AXES = 'vec3f(frame.view[0][0], frame.view[1][0], frame.view[2][0]), vec3f(frame.view[0][1], frame.view[1][1], frame.view[2][1])';

/**
 * The hook's source with its environment, and the functions that call it from the engine's code. `time`: the
 * expression of the frame's time; `stride`: that of the material stride N, of which block REGION_HOOK·N + material
 * holds a material's parameters (materials.ts).
 */
function hookText(def: HookDef, time: string, surfaceApply: boolean): string {
  const params = def.params.length > 0, attributes = def.attributes.length > 0, instance = def.instance.length > 0, shared = def.shared !== undefined;
  let text = `\n// ---- hook ${def.name}\n${hookEnvironment(def.params, def.attributes, def.instance, def.textures, declaresLight(def.wgsl), def.surfaceFrame, def.dims, surfaceOutputs(def.wgsl), def.shared)}${def.sceneDepth ? (surfaceApply ? DEPTH_WGSL : DEPTH_STUBS) : ''}${def.wgsl}\n
// The instance's user values (instance-layout.ts I_USER: pad0–pad2, an f32's bits each).
fn hookUserOf(inst: Instance) -> vec3f {
  return vec3f(bitcast<f32>(inst.pad0), bitcast<f32>(inst.pad1), bitcast<f32>(inst.pad2));
}
`;
  if (params) {
    const fields = def.params.map((p) => `b.${BLOCK_FIELDS[p.offset >> 2]}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
    text += `
// The material's hook parameters: its block of region ${REGION_HOOK} (material-layout.ts REGION_HOOK).
fn hookParamsOf(material: u32, stride: u32) -> HookParams {
  let b = materials[${REGION_HOOK}u * stride + material];
  return HookParams(${fields.join(', ')});
}
`;
  }
  if (shared) {
    const fields = def.shared!.map((p) => `materials[at + ${Math.floor((p.offset >> 2) / 3)}u].${BLOCK_FIELDS[(p.offset >> 2) % 3]}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
    text += `
// The values the scene's hooks share: this hook's block of region ${REGION_SHARED} (material-layout.ts REGION_SHARED).
fn hookSharedOf(stride: u32) -> HookShared {
  let at = ${REGION_SHARED}u * stride + ${def.id * SHARED_STRUCTS}u;
  return HookShared(${fields.join(', ')});
}
`;
  }
  if (attributes) {
    text += `
// The vertex attributes the hook reads, from its stream (hook-streams.ts) at their locations.
struct HookAttrIn {
${def.attributes.map((a, k) => `  @location(${a.location}) a${k}: ${a.type},`).join('\n')}
}
fn hookAttributesOf(ha: HookAttrIn) -> HookAttributes {
  return HookAttributes(${def.attributes.map((_, k) => `ha.a${k}`).join(', ')});
}
`;
  }
  if (instance) {
    const blocks = Array.from({ length: def.instanceBlocks }, (_, k) => k);
    const fields = def.instance.map((p) => `b${p.offset >> 2}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
    text += `
// The instance's fields (instance-fields.ts): vec4f k of its block of \`stride\` in the region behind the transform
// slots (2·N vec4f for N slots, then N blocks), which arrayLength finds at whatever N the buffer has grown to.
fn hookInstanceBlock(slot: u32, stride: u32, k: u32) -> vec4f {
  return transforms[arrayLength(&transforms) / (2u + stride) * 2u + slot * stride + k];
}
fn hookInstanceOf(${blocks.map((k) => `b${k}: vec4f`).join(', ')}) -> HookInstance {
  return HookInstance(${fields.join(', ')});
}
fn hookInstanceAt(slot: u32, stride: u32) -> HookInstance {
  return hookInstanceOf(${blocks.map((k) => `hookInstanceBlock(slot, stride, ${k}u)`).join(', ')});
}
`;
  }
  const extra = (params ? ', params: HookParams' : '') + (attributes ? ', attributes: HookAttributes' : '') + (instance ? ', instance: HookInstance' : '') + (shared ? ', globals: HookShared' : '');
  const pass = (params ? ', params' : '') + (attributes ? ', attributes' : '') + (instance ? ', instance' : '') + (shared ? ', globals' : '');
  // The stored uv is normalised over the record's range: a vertex hook gets the same value a surface hook does.
  if (def.vertex) {
    text += `
fn hookVertexApply(local: vec3f, n: vec3f, t: vec3f, uv: vec4f, uv0: vec4f, user: vec3f${extra}) -> VertexHookOut {
  return vertex(VertexHookIn(local, n, t, uv.xy * uv0.xy + uv0.zw, ${time}, user${pass}));
}
`;
  }
  // What a surface or light hook sees of the fragment's surface s0.
  const inputs = `in.world, in.uv.xy, ${time}, in.hookUser${params ? ', hookParamsOf(in.ids.x, frame.counts.w)' : ''}${attributes ? `, HookAttributes(${def.attributes.map((_, k) => `in.hookAttr${k}`).join(', ')})` : ''}${instance ? `, hookInstanceOf(${Array.from({ length: def.instanceBlocks }, (_, k) => `in.hookInst${k}`).join(', ')})` : ''}${shared ? ', hookSharedOf(frame.counts.w)' : ''}`;
  const frame = def.surfaceFrame ? `, frame.camera.xyz, viewDirection(in.world), s0.ng, hookTangent(in, s0.ng), ${CAMERA_AXES}` : '';
  if (surfaceApply && def.surfaceFrame) text += `
fn hookTangent(in: VsOut, ng: vec3f) -> vec4f {
  let t = in.tangent.xyz - ng * dot(in.tangent.xyz, ng);
  let side = select(-1.0, 1.0, dot(in.normal, ng) >= 0.0);
  return vec4f(t * inverseSqrt(max(dot(t, t), 1e-20)), in.tangent.w) * side;
}
`;
  if (surfaceApply && def.adjustUv) text += `
fn hookUv(in: VsOut, front: bool) -> vec2f {
  let ng = normalize(in.normal) * select(-1.0, 1.0, front);
  return adjustUv(UvHookIn(${inputs}, frame.camera.xyz, viewDirection(in.world), ng, hookTangent(in, ng), ${CAMERA_AXES}));
}
`;
  // Light of the engine's starts negative (its own), `custom` zero, `screenReflection` one; a light function reads what the surface function wrote.
  const outputs = surfaceOutputs(def.wgsl);
  const surfaceIn = (lit: boolean): string => `SurfaceHookIn(s0.base, s0.alpha, s0.n, s0.roughness, s0.metallic, s0.occlusion, s0.emissive, ${outputs.map((n) => `${lit && def[n] ? OUTPUT_GLOBAL[n] : OUTPUT_START[n]}, `).join('')}${inputs}${frame})`;
  if (def.surface && surfaceApply) {
    // The hook's results replace the surface's; roughness and metallic are kept in range as sampleSurface keeps them.
    text += `
${outputs.filter((n) => def[n]).map((n) => `var<private> ${OUTPUT_GLOBAL[n]}: ${OUTPUT_TYPE[n]};\n`).join('')}fn hookSurfaceApply(in: VsOut, s0: Surface) -> Surface {
  let h = surface(${surfaceIn(false)});
  var s = s0;
  s.base = h.base;
  s.alpha = h.alpha;
  s.n = h.normal;
  s.roughness = clamp(h.roughness, MIN_ROUGHNESS, 1.0);
  s.metallic = clamp(h.metallic, 0.0, 1.0);
  s.occlusion = h.occlusion;
  s.emissive = h.emissive;
${outputs.filter((n) => def[n]).map((n) => `  ${OUTPUT_GLOBAL[n]} = ${n === 'screenReflection' ? 'saturate(h.screenReflection)' : `h.${n}`};\n`).join('')}  return s;
}
`;
  }
  if (def.light && surfaceApply) {
    // shadeSurface builds the surface once and calls the hook through hookLightApply: inside the light loops a local
    // named light (the light's record) hides the hook's function.
    text += `
fn hookLightSurface(in: VsOut, s0: Surface) -> SurfaceHookIn {
  return ${surfaceIn(true)};
}
fn hookLightApply(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  return light(s, l);
}
`;
  }
  return text;
}

/** Where a surface hook's optional output waits for shadeSurface, on both backends. */
export const OUTPUT_GLOBAL: Readonly<Record<SurfaceOutput, string>> = {
  ambient: 'hookAmbient', reflection: 'hookReflection', custom: 'hookCustom', screenReflection: 'hookScreenReflection',
};
/** Each output's WGSL type, and what SurfaceHookIn holds of it until the surface function writes it. */
const OUTPUT_TYPE: Readonly<Record<SurfaceOutput, string>> = { ambient: 'vec3f', reflection: 'vec3f', custom: 'vec2f', screenReflection: 'f32' };
const OUTPUT_START: Readonly<Record<SurfaceOutput, string>> = {
  ambient: 'vec3f(-1.0)', reflection: 'vec3f(-1.0)', custom: 'vec2f(0.0)', screenReflection: '1.0',
};

/**
 * A forward text with the hook's optional outputs in the engine's places (after the lobes' and the irradiance grid's
 * edits): `ambient` over the irradiance from the lightmaps, the ambient cube and the grid, and `reflection` over every
 * sample of the environment's specular light (the material's, and a coat's). Both are values a fragment may leave
 * negative, and it then takes the engine's. A scene without ambient light or an environment runs the indirect terms for it.
 */
function withSurfaceOutputs(text: string, def: HookDef): string {
  const unset = (['ambient', 'reflection'] as const).filter((n) => def[n]).map((n) => ` && ${OUTPUT_GLOBAL[n]}.x < 0.0`).join('');
  text = editText(text, [['!lightmapped && frame.time.w == 0.0', `!lightmapped && frame.time.w == 0.0${unset}`, 1]], 'hooks: the indirect light');
  if (def.ambient) {
    const line = '  if (frame.post.w > 0.0) {\n    let indirect';
    text = editText(text, [[line, `  if (hookAmbient.x >= 0.0) { indirectDiffuse = hookAmbient; }\n${line}`, 1]], 'hooks: the ambient output');
  }
  if (!def.reflection) return text;
  const pick = (own: string): string => `select(${own}, hookReflection, hookReflection.x >= 0.0)`;
  const sample = (name: string): RegExp => new RegExp(`let ${name} = (textureSampleLevel\\(envCube, envSampler, [^;]*)\\.rgb;`, 'g');
  const coat = text.includes('fn coatEnvironment(') ? 1 : 0;
  return editText(text, [
    // The studio environment's one sample, whether the frame has an environment or not.
    [/  var prefiltered = vec3f\(0\.0\);\n  if \(envOn\) \{\n[\s\S]*?\n  \}\n/g, (block: string) => `${block}  if (hookReflection.x >= 0.0) { prefiltered = hookReflection; }\n`, 1],
    // A custom environment's two (customEnvironment).
    ['  if (frame.exposure.y > 0.0) {\n    let metal', '  if (frame.exposure.y > 0.0 || hookReflection.x >= 0.0) {\n    let metal', 1],
    [sample('sharp'), (_: string, read: string) => `let sharp = ${pick(`${read}.rgb * frame.exposure.y`)};`, 1],
    [sample('broad'), (_: string, read: string) => `let broad = ${pick(`${read}.rgb * frame.exposure.y`)};`, 1],
    ['indirect += (single + multiple) * frame.exposure.y;', 'indirect += single + multiple;', 1],
    // The coat's (coat.wgsl.ts coatEnvironment).
    ['if (frame.exposure.y <= 0.0) { return vec3f(0.0); }', 'if (frame.exposure.y <= 0.0 && hookReflection.x < 0.0) { return vec3f(0.0); }', coat],
    [/let prefiltered = (textureSampleLevel\(envCube, envSampler, direction, lod\))\.rgb \* frame\.exposure\.y;/g,
      (_: string, read: string) => `let prefiltered = ${pick(`${read}.rgb * frame.exposure.y`)};`, coat],
  ], 'hooks: the reflection output');
}

/** shadeSurface's line before its light loops, where the surface a light hook sees is built. */
export const FORWARD_LIGHTS_ANCHOR: string = '  var direct = vec3f(0.0);\n';
/**
 * The end of each light loop of shadeSurface (point and spot lights, then directional lights): the shadow lookup and
 * the line adding the BRDF term × radiance, brdf or the specular text's brdfSpecular. A light hook takes the term's
 * place, with the shadow apart from the radiance.
 */
export const FORWARD_LIGHT_TERM: RegExp = /    if \(light\.info\.z != 0u\) \{ radiance \*= (.+?); \}\n    direct \+= (brdf(?:Specular)?\(.+?\)) \* radiance;/g;

/** The forward text with every light loop (local lights flat and clustered, then directional) calling the light hook. */
function withLightHook(text: string): string {
  // radiance carries its shadow again after the call, as in the engine's own text: what follows the light term (the
  // clear coat's lobe, forward-wgsl clearcoat edits) reads it.
  // A local light's shadow lookup takes toLight; the directional loop's does not, and has no distance.
  text = editText(text, [[FORWARD_LIGHT_TERM, (_, shadow: string, term: string) => `    var hookShadow = 1.0;
    if (light.info.z != 0u) { hookShadow = ${shadow}; }
    direct += hookLightApply(hookSurf, LightHookIn(L, V, N, NoL, NoV, radiance, hookShadow, ${term}, ${shadow.includes('toLight') ? 'li, light.info.x & 255u, d2 * invDist' : 'frame.directional[k + 1u], light.info.x & 255u, 0.0'}));
    radiance *= hookShadow;`, 3]], 'hooks: the light loops');
  return replaceAll(text, FORWARD_LIGHTS_ANCHOR, `  let hookSurf = hookLightSurface(in, s);\n${FORWARD_LIGHTS_ANCHOR}`, 1, 'shadeSurface');
}

/**
 * A forward module (shaders/forward.wgsl.ts forwardModuleWgsl of a word's module features) with the hook composed:
 * the vertex hook between skinning and finishVertex in vs_static and vs_skinned, the surface hook right after
 * sampleSurface in each fragment entry point (before a mask's test or a blend's premultiply), the light hook in place
 * of the BRDF term at the end of both light loops of shadeSurface. A hook without one of them leaves its place as it is.
 */
export function hookForwardWgsl(module: string, def: HookDef): string {
  // A material whose base colour is a view target, in a scene with a temporal view (view-unjitter.ts): its base colour
  // sampled where the unjittered frame would, the frame's jitter (frame.jitter, raster pixels, y down) taken back along
  // the UV's screen derivatives. At a jitter of 0 the coordinate and its derivatives are the stock text's.
  if (def.unjitter === true) {
    return replaceAll(module, '  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv); }',
      '  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv + dpdx(uv) * frame.jitter.x + dpdy(uv) * frame.jitter.y); }', 1,
      'the unjittered base colour');
  }
  // Every even/even texel holds only ordinary depths. Interpolate the four nearest such centres, clamping
  // to the last even texel in the tile. The atlas and its tiles have power-of-two sides.
  let text = def.shadowOpacity ? editText(module, [[/  let grid = coord\.xy \* frame\.shadowAtlas\.x [\s\S]*?return result \/ 16\.0;/, `  let grid = (coord.xy * frame.shadowAtlas.x - 0.5) * 0.5;
  let phase = fract(grid);
  let rect = frame.shadowRects[view];
  let page = i32(frame.shadowParams[view].x);
  let step = frame.shadowAtlas.y;
  let a = (floor(grid) * 2.0 + 0.5) * step;
  let b = a + 2.0 * step;
  let bounds = vec4f(rect.xy, rect.zw - step);
  return mix(mix(shadowTap(a, bounds, page, coord.z), shadowTap(vec2f(b.x, a.y), bounds, page, coord.z), phase.x),
             mix(shadowTap(vec2f(a.x, b.y), bounds, page, coord.z), shadowTap(b, bounds, page, coord.z), phase.x), phase.y);`, 1]], 'hooks: thin shadow lookup') : module;
  const attributes = def.attributes.length > 0, instance = def.instance.length > 0;
  // A surface hook's attributes and instance fields reach the fragment stage through varyings the vertex entry points
  // write; the fields' stride is the frame's (shadowAtlas.z, which no other text reads; instance-fields.ts).
  // The fragment stage reads the hook's inputs when it has a surface or a light hook.
  const fragment = def.surface || def.light || def.adjustUv;
  const varied = fragment && (attributes || instance);
  const stretch = module.includes('fn vs_static_stretch(');
  if (def.vertex || varied) {
    const params = def.params.length > 0 ? ', hookParamsOf(f.inst.material, frame.counts.w)' : '';
    const fields = (instance ? ', hookInstanceAt(f.inst.transform, u32(frame.shadowAtlas.z))' : '') + (def.shared ? ', hookSharedOf(frame.counts.w)' : '');
    const apply = def.vertex ? `let hooked = hookVertexApply(local, n, t, v.uv, f.inst.uv0, hookUserOf(f.inst)${params}${attributes ? ', hookAttributesOf(ha)' : ''}${fields});\n  ` : '';
    const frame = def.vertex ? 'hooked.position, hooked.normal, hooked.tangent' : 'local, n, t';
    const sign = 'select(-1.0, 1.0, v.position.w > 0.5)';
    const writes = [
      ...(fragment ? def.attributes.map((_, k) => `  o.hookAttr${k} = ha.a${k};`) : []),
      ...(fragment ? Array.from({ length: def.instanceBlocks }, (_, k) => `  o.hookInst${k} = hookInstanceBlock(f.inst.transform, u32(frame.shadowAtlas.z), ${k}u);`) : []),
    ];
    const finish = (args: string) => {
      const call = `finishVertex(f, ${args}, v.uv)`;
      return varied ? `var o = ${call};\n${writes.join('\n')}\n  return o;` : `return ${call};`;
    };
    text = replaceAll(text, FORWARD_VERTEX_ANCHOR, apply + finish(`${frame}, ${sign}`), 2, 'the forward vertex entry points');
    if (stretch) {
      // The hook takes the skinned model frame. Scale its output exactly as in the stock vertex path.
      const end = 's.local, s.normal, s.tangent, s.sign';
      for (const skin of ['', ' * k3']) {
        const n = `octDecode(v.normalTangent.xy)${skin}`, t = `octDecode(v.normalTangent.zw)${skin}`;
        const anchor = `let s = stretchFrame(f, local, ${n}, ${t}, ${sign});\n  return finishVertex(f, ${end}, v.uv);`;
        const body = `let n = ${n};\n  let t = ${t};\n  ${apply}let s = stretchFrame(f, ${frame}, ${sign});\n  ${finish(end)}`;
        text = replaceAll(text, anchor, body, 1, 'the stretched vertex entry point');
      }
    }
  }
  if (attributes) {
    for (const entry of [FORWARD_STATIC_ENTRY, FORWARD_SKINNED_ENTRY]) {
      text = withAttributeInputs(text, entry, 'the forward vertex entry');
      if (stretch) text = withAttributeInputs(text, editText(entry, [['(v:', '_stretch(v:', 1]], 'the stretched entry'), 'the stretched vertex entry');
    }
  }
  if (fragment) {
    // The user values reach the fragment stage as a flat varying of their own (location 8: the engine's take 0–7), and
    // the attributes as interpolated ones from HOOK_ATTRIBUTE_VARYING.
    const varyings = [
      '  @location(8) @interpolate(flat) hookUser: vec3f,',
      ...def.attributes.map((a, k) => `  @location(${HOOK_ATTRIBUTE_VARYING + k}) hookAttr${k}: ${a.type},`),
      ...Array.from({ length: def.instanceBlocks }, (_, k) => `  @location(${HOOK_ATTRIBUTE_VARYING + def.attributes.length + k}) @interpolate(flat) hookInst${k}: vec4f,`),
    ];
    text = replaceAll(text, FORWARD_VARYING_ANCHOR, `${FORWARD_VARYING_ANCHOR}\n${varyings.join('\n')}`, 1, 'the forward varyings');
    text = replaceAll(text, FORWARD_IDS_ANCHOR, `${FORWARD_IDS_ANCHOR}\n  o.hookUser = hookUserOf(inst);`, 1, 'finishVertex');
  }
  if (def.adjustUv) {
    text = replaceAll(text, 'let uv = in.uv.xy;', 'let uv = hookUv(in, front);', 1, 'the primary coordinates');
    // One intersection and one original footprint for all maps on the shared primary coordinates.
    for (const map of ['baseColorTex', 'normalTex', 'ormTex', 'emissiveTex']) {
      text = replaceAll(text, `textureSample(${map}, materialSampler, uv)`,
        `textureSampleGrad(${map}, materialSampler, uv, dpdx(in.uv.xy), dpdy(in.uv.xy))`, 1, 'the primary maps');
    }
  }
  if (def.surface) text = replaceAll(text, FORWARD_SURFACE_ANCHOR, 'let s = hookSurfaceApply(in, sampleSurface(in, front));', module.includes('fn fs_additive(') ? 4 : 3, 'the forward fragment entry points');
  if (def.light) text = withLightHook(text);
  if (def.ambient || def.reflection) text = withSurfaceOutputs(text, def);
  return text + hookText(def, 'frame.time.x', true);
}

/**
 * The temporal antialiasing movers' module (shaders/taa-velocity-draw.wgsl.ts) with entry points for a vertex hook's
 * draws, vs_velocity_static_hook and vs_velocity_skinned_hook: the normal frame decoded and skinned as the depth
 * module hands it over, the hook's position taken, and the vertex marked invalid (no position of last frame), so the
 * resolve takes the current sample where the hooked surface is. The time and strides come in the view's hook.
 */
export function hookMoversWgsl(module: string, def: HookDef, stretch = false): string {
  if (!def.vertex) return module;
  const params = (def.params.length > 0 ? ', hookParamsOf(f.inst.material, u32(velView.hook.y))' : '')
    + (def.attributes.length > 0 ? ', hookAttributesOf(ha)' : '')
    + (def.instance.length > 0 ? ', hookInstanceAt(f.inst.transform, u32(velView.hook.z))' : '')
    + (def.shared ? ', hookSharedOf(u32(velView.hook.y))' : '');
  const inputs = def.attributes.length > 0 ? ', ha: HookAttrIn' : '';
  const position = stretch ? 'hooked.position * ratiosNow(f)' : 'hooked.position';
  return `${module}
@vertex
fn vs_velocity_static_hook(v: StaticIn, @builtin(instance_index) ii: u32${inputs}) -> VelocityOut {
  let f = fetchInstance(ii);
  let hooked = hookVertexApply(bindPosition(f, v.position), hookOctDecode(v.normalTangent.xy), hookOctDecode(v.normalTangent.zw), v.uv, f.inst.uv0, hookUserOf(f.inst)${params});
  return velocityVertex(f, ${position}, ${position}, v.uv, true, true);
}

@vertex
fn vs_velocity_skinned_hook(v: SkinnedIn, @builtin(instance_index) ii: u32${inputs}) -> VelocityOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(bindPosition(f, v.position), 1.0);
  let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  let hooked = hookVertexApply(vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), hookOctDecode(v.normalTangent.xy) * s3, hookOctDecode(v.normalTangent.zw) * s3, v.uv, f.inst.uv0, hookUserOf(f.inst)${params});
  return velocityVertex(f, ${position}, ${position}, v.uv, true, true);
}

fn hookOctDecode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
${hookText(def, 'velView.hook.x', false)}`;
}

/**
 * The shadow depth module (shaders/shadow.wgsl.ts shadowDepthWgsl) with a vertex hook composed, for the casters of
 * hooked materials: the vertex entry points decode the normal frame as the forward ones do and hand it to the hook,
 * and the view's uniform carries the frame's time and the material stride (shadow-views.ts writes them after viewProj
 * when a scene has such casters), with which a hook with parameters reads its material's block in the vertex stage.
 * A surface hook does not reach the depth pass yet: a mask caster's alpha test reads the material's alpha.
 */
export function hookDepthWgsl(module: string, def: HookDef): string {
  // A 2 × 2 rank pattern. The stock [1, 2, 1] tent gives each parity equal weight at every subtexel offset.
  if (def.shadowOpacity) module = editText(module, [[/fn fs_depth_mask\(in: DepthOut\) \{[\s\S]*?\n\}/, `fn fs_depth_mask(in: DepthOut) {
  let cell = vec2u(in.clip.xy) & vec2u(1u);
  let rank = (cell.x ^ cell.y) * 2u + cell.y;
  if (rank < ${4 - def.shadowOpacity * 4}u) { discard; }
}`, 1]], 'hooks: the thin shadow pattern');
  if (!def.vertex) return module;
  // x the frame's time, y the material stride N, z the instance fields' stride (shadow-views.ts writes them after viewProj).
  const position = module.includes('fn stretchRatios(') ? 'hooked.position * stretchRatios(f)' : 'hooked.position';
  let text = replaceAll(module, DEPTH_VIEW_ANCHOR, HookShadowViewStruct.wgsl.trimEnd(), 1, 'the shadow view');
  const params = (def.params.length > 0 ? ', hookParamsOf(f.inst.material, u32(shadowView.hook.y))' : '')
    + (def.attributes.length > 0 ? ', hookAttributesOf(ha)' : '')
    + (def.instance.length > 0 ? ', hookInstanceAt(f.inst.transform, u32(shadowView.hook.z))' : '')
    + (def.shared ? ', hookSharedOf(u32(shadowView.hook.y))' : '');
  if (def.attributes.length > 0) {
    text = withAttributeInputs(text, DEPTH_STATIC_ENTRY, 'vs_depth_static');
    text = withAttributeInputs(text, DEPTH_SKINNED_ENTRY, 'vs_depth_skinned');
  }
  text = replaceAll(text, DEPTH_STATIC_ANCHOR, `let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  let hooked = hookVertexApply(local, hookOctDecode(v.normalTangent.xy), hookOctDecode(v.normalTangent.zw), v.uv, f.inst.uv0, hookUserOf(f.inst)${params});
  return depthVertex(f, ${position}, v.uv);`, 1, 'vs_depth_static');
  text = replaceAll(text, DEPTH_SKINNED_ANCHOR, `let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  let hooked = hookVertexApply(vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), hookOctDecode(v.normalTangent.xy) * s3, hookOctDecode(v.normalTangent.zw) * s3, v.uv, f.inst.uv0, hookUserOf(f.inst)${params});
  return depthVertex(f, ${position}, v.uv);`, 1, 'vs_depth_skinned');
  // The forward shader's octDecode (shaders/common.wgsl.ts), which the depth module does not include.
  text += `
fn hookOctDecode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
`;
  return text + hookText(def, 'shadowView.hook.x', false);
}
