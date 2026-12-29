// Custom material definitions (RFC 20 rung 2, `material`; slices 2.1 and 2.2): a definition is a whole vertex and fragment
// program of the game's, in the portable subset (wgsl-subset.ts), that a scene registers (SceneOptions.shaders) and its
// materials name (MaterialDesc.shader). It keeps the engine's instancing, batching, draw order, culling, light walk,
// shadows and fog: the vertex program returns its own clip position and world frame, the fragment program its own
// premultiplied colour, and `shade` lights a surface it describes with the engine's own lighting.
//
// It is built on rung 1's machinery: a definition takes an id in the hook registry (hooks.ts) and blocks of the
// custom variant range (forward-variants.ts customIndex), so its parameters (region 8, MaterialDesc.hookParams),
// textures (group 1 at 10–17, hookSampler at 18), user values and shadow pipelines are the hooks' own. What differs is
// the module: the engine's forward text of the material's word, unchanged, with the definition and four entry points
// appended (vs_shader_static, vs_shader_skinned, fs_shader_opaque, fs_shader_blend; and fs_shader_mask for a masked
// one), and the depth text with two (vs_depth_static_shader, vs_depth_skinned_shader; a masked one's carry what its
// coverage reads, to fs_depth_shader_mask). No anchor of the engine's text is touched, so forwardModuleWgsl(0) and
// shadowDepthWgsl stay as they are.
//
//   fn vertex(v: MaterialVertexIn) -> MaterialVertexOut    v: the vertex in its mesh's space after skinning, its uv
//                                                          (the instance's UV transform applied), time, user values
//                                                          and parameters; returns clip (toClip), world and normal
//                                                          (toWorld, toWorldNormal) and the declared varyings
//   fn fragment(f: MaterialFragmentIn) -> vec4f            premultiplied colour (rgb · a, a); an opaque or masked
//                                                          definition's alpha is ignored. shade(f, s) lights a
//                                                          MaterialSurface.
//   fn coverage(f: MaterialFragmentIn) -> f32              a masked definition's (blend 'mask'): the fragment is
//                                                          drawn where it is at least the material's alphaCutoff and
//                                                          discarded below, as the engine's mask materials are, in the
//                                                          colour pass and in the shadow pass, so its shadow has the
//                                                          same holes. In the shadow pass f is the light's fragment:
//                                                          its view is its normal and shade is a stand-in.
//   MaterialFragmentIn.tint                                the instance's tint (Scene.setTint), which the engine's
//                                                          materials multiply into their colour and coverage and a
//                                                          definition applies only where it reads it.
//
// The definition fixes blend ('opaque', 'mask' or 'premultiplied') and cull ('back' or 'none'): a material naming it
// takes them. Rung 2 refuses cull 'front' (2.5), attributes and instance fields, display-space fog, materials with
// engine textures or extensions, and use in a scene edit; WebGL 2 refuses definitions until 2.3 draws their `compat`
// stand-in there. `compat`, required, is 'omit' or the name of a material hook (rung 1) that stands in
// for the definition where it cannot run; it is checked at registration.

import { shareHooks } from './hook-streams.ts';
import { editText } from '../../shaders/edit-text.ts';
import { HookShadowViewStruct, REGION_HOOK } from './material-layout.ts';
import { fail } from '../core/assert.ts';
import { DEFAULT_MATERIALS, type ResolvedContent, type ResolvedMaterial } from './content-defaults.ts';
import type { FogSpace } from './fog.ts';
import { glslReserves } from '../gpu/hooks/glsl-reserved.ts';
import {
  BLOCK_FIELDS, checkHookCompiles, checkHookDesc, checkTextureNames, DEPTH_VIEW_ANCHOR, hookEnvironment, MAX_HOOKS, packHookParams, registerCheckedHooks,
  type HookDef, type HookDesc, type HookParam, type HookParamType, type HookRegistry,
} from './hooks.ts';
import { isShaderDef } from './hook-core.ts';
import { HOOK_ENGINE_NAMES } from './hook-engine-names.ts';
import { materialFeatures, materialFeatures2 } from './materials.ts';
import { WGSL_RESERVED } from '../gpu/hooks/wgsl-reserved.ts';
import { checkHook, checkVertexStage, sameType, typeName, type FnDecl, type WType } from '../gpu/hooks/wgsl-subset.ts';

export interface ShaderDesc {
  /** Unique in the engine among hooks and definitions: another scene may give it only with the same description. */
  readonly name: string;
  /** WGSL declaring `fn vertex` and `fn fragment`, and their helpers. */
  readonly wgsl: string;
  /** Values the vertex program hands the fragment program, interpolated, by name and type: 8 at most. */
  readonly varyings?: Readonly<Record<string, HookParamType>>;
  /**
   * Default 'opaque'. 'mask' draws where `fn coverage` is at least the material's alphaCutoff and discards the rest, in
   * the shadow too, as mask materials do; 'premultiplied' blends the fragment's (rgb · a, a) over what is behind, as
   * blended materials do.
   */
  readonly blend?: 'opaque' | 'mask' | 'premultiplied';
  /** Default 'back'. 'none' draws both faces (f.front tells which). */
  readonly cull?: 'back' | 'none';
  /**
   * How far the vertex program moves a vertex from where the mesh puts it, in the mesh's units at scale 1: culling
   * bounds grow by it. Required (0 when it does not move vertices).
   */
  readonly maxDisplacement: number;
  /**
   * Whether its meshes cast shadows, from the vertex program's positions, with a masked definition's coverage
   * (default false; opaque and masked definitions only).
   */
  readonly castShadows?: boolean;
  /** Default true: in a scene with fog, the fragment's colour is fogged as the engine's materials' is. */
  readonly fog?: boolean;
  /** Parameters each material sets (MaterialDesc.hookParams, Material.params): as HookDesc.params, 12 floats. */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /** Textures it samples (MaterialDesc.hookTextures), with hookSampler: as HookDesc.textures, 8 at most. */
  readonly textures?: readonly string[];
  /**
   * What stands in for it where it cannot run (decision 12): 'omit' (its items are not drawn there) or the name of a
   * material hook the scene registers (SceneOptions.hooks), whose parameters of the definition's names have its types.
   */
  readonly compat: string;
}

/** A declared varying: its type and the location it travels at (VARYING_LOCATION on). */
export interface ShaderVarying {
  readonly name: string;
  readonly type: HookParamType;
  readonly location: number;
}

export interface ShaderInfo {
  readonly varyings: readonly ShaderVarying[];
  readonly blend: 'opaque' | 'mask' | 'premultiplied';
  readonly cull: 'back' | 'none';
  readonly fog: boolean;
  readonly compat: string;
}

/** A registered definition: a hook of the registry with its program's description. */
export interface ShaderDef extends HookDef {
  readonly shader: ShaderInfo;
}

/** Whether a registered hook is a rung-2 definition. */

export { isShaderDef, namesShader } from './hook-core.ts';

export const MAX_SHADER_VARYINGS = 8;
/**
 * The first location of the declared varyings: the wrapper's own take 0–4 (world, normal, the lightmap uv, the ids
 * the light walk reads, the user values), so a definition's end at 12, within WebGL 2's 15.
 */
export const VARYING_LOCATION = 5;
/** The location of the instance's tint (MaterialFragmentIn.tint), after the declared varyings': 13, within WebGL 2's 15. */
export const TINT_LOCATION = VARYING_LOCATION + MAX_SHADER_VARYINGS;

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const VARYING_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
const ENV_NAMES = ['MaterialVertexIn', 'MaterialVertexOut', 'MaterialVaryings', 'MaterialFragmentIn', 'MaterialSurface', 'toWorld', 'toWorldNormal', 'toClip', 'shade'];
/** Names the composition adds to the engine's modules; a definition may not declare them. */
const COMPOSED_NAMES = [
  ...ENV_NAMES, 'ShaderVsOut', 'shaderFetched', 'shaderIn', 'shaderNg', 'shaderFootprint', 'shaderUserOf', 'shaderParamsOf', 'shaderVertex',
  'shaderFragment', 'shaderFragmentIn', 'shaderDepth', 'shaderOctDecode', 'ShaderDepthOut', 'vs_shader_static', 'vs_shader_skinned',
  'fs_shader_opaque', 'fs_shader_blend', 'fs_shader_mask', 'vs_depth_static_shader', 'vs_depth_skinned_shader', 'fs_depth_shader_mask',
  'HookParams', 'hookSampler', 'VertexHookIn', 'VertexHookOut', 'SurfaceHookIn',
];

/** The structs a definition's functions take and return (and the hooks' environment its parameters and textures use). */
function shaderStructs(params: readonly HookParam[], textures: readonly string[], varyings: readonly ShaderVarying[]): string {
  const p = params.length > 0, v = varyings.length > 0;
  return `${hookEnvironment(params, [], [], textures)}
struct MaterialVertexIn { position: vec3f, normal: vec3f, tangent: vec3f, uv: vec2f, time: f32, user: vec3f${p ? ', params: HookParams' : ''} }
${v ? `struct MaterialVaryings { ${varyings.map((x) => `${x.name}: ${x.type}`).join(', ')} }\n` : ''}struct MaterialVertexOut { clip: vec4f, world: vec3f, normal: vec3f${v ? ', varyings: MaterialVaryings' : ''} }
struct MaterialFragmentIn { world: vec3f, normal: vec3f, view: vec3f, front: bool, time: f32, user: vec3f, tint: vec4f${p ? ', params: HookParams' : ''}${v ? ', varyings: MaterialVaryings' : ''} }
struct MaterialSurface { base: vec3f, normal: vec3f, roughness: f32, metallic: f32, occlusion: f32, emissive: vec3f }
`;
}

/**
 * What the subset checker and the device compile check see: the structs, and the accessors' signatures. Their bodies
 * here are stand-ins, never emitted; the composed modules define them.
 */
export function shaderEnvironment(params: readonly HookParam[], textures: readonly string[], varyings: readonly ShaderVarying[]): string {
  return `${shaderStructs(params, textures, varyings)}fn toWorld(local: vec3f) -> vec3f { return local; }
fn toWorldNormal(n: vec3f) -> vec3f { return n; }
fn toClip(world: vec3f) -> vec4f { return vec4f(world, 1.0); }
fn shade(f: MaterialFragmentIn, s: MaterialSurface) -> vec3f { return s.base; }
`;
}

function packVaryings(where: string, given: unknown): ShaderVarying[] {
  if (given === undefined) return [];
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${where}: varyings must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  const out: ShaderVarying[] = [];
  for (const [name, type] of Object.entries(given)) {
    if (!VARYING_NAME.test(name)) fail(`${where}: varying name ${name} is not a lower-case letter followed by up to 31 letters or digits`);
    if (WGSL_RESERVED.has(name)) fail(`${where}: varying name ${name} is a word WGSL reserves`);
    if (glslReserves(name)) fail(`${where}: varying name ${name} is a word GLSL reserves, so the definition could not run on WebGL 2`);
    if (type !== 'f32' && type !== 'vec2f' && type !== 'vec3f' && type !== 'vec4f') fail(`${where}: varying ${name} has type ${String(type)}, not 'f32', 'vec2f', 'vec3f' or 'vec4f'`);
    out.push({ name, type, location: VARYING_LOCATION + out.length });
  }
  if (out.length > MAX_SHADER_VARYINGS) fail(`${where}: ${out.length} varyings; a definition has ${MAX_SHADER_VARYINGS} at most`);
  return out;
}

const V4: WType = { k: 'vec', n: 4, s: 'f32' };
const F32: WType = { k: 'scalar', s: 'f32' };

/**
 * Checks a definition's description and source and returns it, not yet registered (no id). `engineNames`: the names the
 * engine's forward and depth modules declare at module scope (hooks.ts engineModuleNames), which its own may not take.
 */
export function checkShaderDesc(d: ShaderDesc, engineNames: ReadonlySet<string>): Omit<ShaderDef, 'id'> {
  if (d === null || typeof d !== 'object' || Array.isArray(d)) fail('shaders: expected { name, wgsl, maxDisplacement, compat, varyings?, blend?, cull?, castShadows?, fog?, params?, textures? }');
  if (typeof d.name !== 'string' || !NAME.test(d.name)) fail(`shaders: name ${String(d.name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  const where = `shader ${d.name}`;
  if (typeof d.wgsl !== 'string') fail(`${where}: wgsl must be a string`);
  const extra = d as { attributes?: unknown; instance?: unknown };
  if (extra.attributes !== undefined) fail(`${where}: attributes: not in rung 2 yet (a hook reads mesh attributes: HookDesc.attributes)`);
  if (extra.instance !== undefined) fail(`${where}: instance: not in rung 2 yet (a hook reads instance fields: HookDesc.instance)`);
  const blend = d.blend ?? 'opaque', cull = d.cull ?? 'back';
  if (blend !== 'opaque' && blend !== 'mask' && blend !== 'premultiplied') fail(`${where}: blend ${String(blend)}: 'opaque', 'mask' or 'premultiplied'`);
  if (cull !== 'back' && cull !== 'none') fail(`${where}: cull ${String(cull)}: 'back' or 'none'${cull === 'front' ? " ('front' comes with rung 2 slice 2.5)" : ''}`);
  if (!(typeof d.maxDisplacement === 'number' && Number.isFinite(d.maxDisplacement) && d.maxDisplacement >= 0)) {
    fail(`${where}: maxDisplacement, how far the vertex program moves a vertex (a finite number ≥ 0, 0 when it does not), is required, not ${String(d.maxDisplacement)}`);
  }
  if (d.castShadows !== undefined && typeof d.castShadows !== 'boolean') fail(`${where}: castShadows must be a boolean`);
  if (d.castShadows === true && blend === 'premultiplied') fail(`${where}: a premultiplied definition casts no shadow (castShadows needs blend 'opaque' or 'mask')`);
  if (d.fog !== undefined && typeof d.fog !== 'boolean') fail(`${where}: fog must be a boolean`);
  if (typeof d.compat !== 'string' || d.compat === '') {
    fail(`${where}: compat is required: 'omit', or the name of a material hook (SceneOptions.hooks) that stands in for it where it cannot run`);
  }
  const params = packHookParams(d.name, d.params);
  const textures = checkTextureNames(d.name, d.textures, engineNames);
  const varyings = packVaryings(where, d.varyings);
  const module = checkHook({ name: d.name, source: d.wgsl, environment: shaderEnvironment(params, textures, varyings) });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (engineNames.has(x.name) || COMPOSED_NAMES.includes(x.name)) fail(`${where}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the engine's shaders; rename it`);
  }
  const fn = (n: string): FnDecl | undefined => own.find((x): x is FnDecl => x.kind === 'fn' && x.name === n);
  const struct = (n: string): WType => (module.decls.find((x) => x.kind === 'struct' && x.name === n) as { type: WType }).type;
  const vertex = fn('vertex'), fragment = fn('fragment'), coverage = fn('coverage');
  if (vertex === undefined) fail(`${where}: declares no fn vertex(v: MaterialVertexIn) -> MaterialVertexOut`);
  if (fragment === undefined) fail(`${where}: declares no fn fragment(f: MaterialFragmentIn) -> vec4f`);
  if (blend === 'mask' && coverage === undefined) fail(`${where}: blend 'mask' needs a coverage function: fn coverage(f: MaterialFragmentIn) -> f32`);
  if (blend !== 'mask' && coverage !== undefined) {
    fail(`${where}: ${coverage.pos.line}:${coverage.pos.col}: fn coverage is read only by a masked definition (blend 'mask'), and this one is '${blend}'`);
  }
  const signature = (f: FnDecl, arg: WType, ret: WType, text: string): void => {
    if (f.params.length !== 1 || !sameType(f.params[0].type, arg) || !sameType(f.ret, ret)) {
      fail(`${where}: ${f.pos.line}:${f.pos.col}: ${f.name} must be ${text}, not (${f.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(f.ret)}`);
    }
  };
  signature(vertex, struct('MaterialVertexIn'), struct('MaterialVertexOut'), 'fn vertex(v: MaterialVertexIn) -> MaterialVertexOut');
  checkVertexStage(where, vertex);
  signature(fragment, struct('MaterialFragmentIn'), V4, 'fn fragment(f: MaterialFragmentIn) -> vec4f');
  if (coverage !== undefined) signature(coverage, struct('MaterialFragmentIn'), F32, 'fn coverage(f: MaterialFragmentIn) -> f32');
  return {
    name: d.name, wgsl: d.wgsl, vertex: true, surface: false, light: false, maxDisplacement: d.maxDisplacement, castShadows: d.castShadows === true,
    params, attributes: [], attributeStride: 0, instance: [], instanceBlocks: 0, textures, module,
    shader: { varyings, blend, cull, fog: d.fog !== false, compat: d.compat },
  };
}

function sameShader(a: ShaderDef, b: Omit<ShaderDef, 'id'>): boolean {
  const same = (x: readonly { name: string; type: string }[], y: readonly { name: string; type: string }[]): boolean =>
    x.length === y.length && x.every((p, i) => p.name === y[i].name && p.type === y[i].type);
  return a.wgsl === b.wgsl && a.maxDisplacement === b.maxDisplacement && a.castShadows === b.castShadows && same(a.params, b.params)
    && a.textures.join() === b.textures.join() && same(a.shader.varyings, b.shader.varyings) && a.shader.blend === b.shader.blend
    && a.shader.cull === b.shader.cull && a.shader.fog === b.shader.fog && a.shader.compat === b.shader.compat;
}

/**
 * Refuses a `compat` that names no material hook of the registry, or one whose parameters of the definition's names
 * have other types (a material's hookParams then sets both).
 */
export function checkCompat(reg: HookRegistry, def: Omit<ShaderDef, 'id'>): void {
  const compat = def.shader.compat;
  if (compat === 'omit') return;
  const stand = reg.byName.get(compat);
  if (stand === undefined || isShaderDef(stand)) {
    fail(`shader ${def.name}: compat '${compat}' is neither 'omit' nor a material hook the scene registers (SceneOptions.hooks)${stand !== undefined ? ': it is a shader definition' : ''}`);
  }
  for (const p of def.params) {
    const q = stand.params.find((x) => x.name === p.name);
    if (q !== undefined && q.type !== p.type) fail(`shader ${def.name}: parameter ${p.name} is a ${p.type}, and its compat hook '${compat}' has it as a ${q.type}`);
  }
}

/**
 * Compiles a definition's WGSL with its environment on the device and throws an EngineError with WebGPU's messages, at
 * the definition's own lines, if it refuses it.
 */
export async function checkShaderCompiles(device: GPUDevice, def: Omit<ShaderDef, 'id'>): Promise<void> {
  const env = shaderEnvironment(def.params, def.textures, def.shader.varyings);
  const envLines = env.split('\n').length - 1;
  const module = device.createShaderModule({ label: `shader ${def.name}`, code: `${env}${def.wgsl}` });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) fail(`shader ${def.name}: WebGPU refuses it: ${errors.map((m) => `${m.lineNum - envLines}:${m.linePos}: ${m.message}`).join('; ')}`);
}

/**
 * Registers a scene's definitions (createScene, load time, after its hooks: a compat names one of those) in the hook
 * registry. A name registered before keeps its definition when the description is the same and is refused when it
 * differs; a new one is compiled on the device first, so one refused keeps no name.
 */
export async function registerShaders(reg: HookRegistry, device: GPUDevice, descs: unknown, engineNames: ReadonlySet<string>): Promise<ShaderDef[]> {
  if (descs === undefined) return [];
  if (!Array.isArray(descs)) fail('shaders: expected an array of shader definitions');
  const checked = (descs as ShaderDesc[]).map((d) => checkShaderDesc(d, engineNames));
  const seen = new Set<string>();
  for (const c of checked) {
    if (seen.has(c.name)) fail(`shaders: '${c.name}' is given twice`);
    seen.add(c.name);
    const known = reg.byName.get(c.name);
    if (known !== undefined && (!isShaderDef(known) || !sameShader(known, c))) {
      fail(`shader ${c.name}: ${isShaderDef(known) ? 'another scene registered this name with other source or options' : 'a hook has this name'}; hooks and definitions keep their name for the engine's life`);
    }
    checkCompat(reg, c);
  }
  await Promise.all(checked.filter((c) => !reg.byName.has(c.name)).map((c) => checkShaderCompiles(device, c)));
  return checked.map((c) => {
    const known = reg.byName.get(c.name);
    if (known !== undefined) return known as ShaderDef;
    if (reg.list.length > MAX_HOOKS) fail(`shader ${c.name}: an engine registers at most ${MAX_HOOKS} hooks and definitions in its life`);
    const def: ShaderDef = { id: reg.list.length, ...c };
    reg.list.push(def);
    reg.byName.set(def.name, def);
    return def;
  });
}

/**
 * The hooks of a WebGPU scene (SceneOptions.hooks) and its definitions (SceneOptions.shaders), registered in `reg` for
 * the engine's life, by name in that order (a compat names one of the hooks), and the content with each material naming
 * a definition made a hooked material of it, with its blend and cull. A hook is checked by the portable subset and
 * compiled on the device before it is registered: one either refuses keeps no name, so its corrected source can take
 * that name later. `checkOpen` fails for an engine destroyed while they compiled, which then registers nothing.
 */
export async function openSceneHooks(
  reg: HookRegistry, device: GPUDevice, opts: { readonly hooks?: readonly HookDesc[]; readonly shaders?: unknown; readonly hookShared?: unknown }, content: ResolvedContent, fog: FogSpace | null,
  checkOpen: () => void,
): Promise<{ readonly hooks: ReadonlyMap<string, HookDef>; readonly content: ResolvedContent }> {
  const descs = opts.hooks ?? [], names = new Set(HOOK_ENGINE_NAMES);
  if (!Array.isArray(descs)) fail('hooks: expected an array of hook descriptions');
  const checked = (descs as readonly HookDesc[]).map((d) => checkHookDesc(d, names));
  await Promise.all(checked.filter((d) => !reg.byName.has(d.name)).map((d) => checkHookCompiles(device, d)));
  checkOpen();
  const hooks = registerCheckedHooks(reg, checked), shaders = await registerShaders(reg, device, opts.shaders, shaderEngineNames());
  return shareHooks(new Map([...hooks, ...shaders].map((h) => [h.name, h])), withShaderMaterials(content, shaders, fog), opts.hookShared);
}

// ---------------------------------------------------------------------------
// Materials naming a definition

/**
 * The content with each material naming a definition (MaterialDesc.shader) made a hooked material of it: its hook is
 * the definition, its alpha mode and sidedness the definition's blend and cull (a masked one keeps the material's
 * alphaCutoff, which its coverage meets), and its fog off where the definition opts out. Refuses a material that also
 * names a hook, gives an alpha mode or sidedness the definition does not have, or has engine textures or extensions
 * (the definition shades it), and any in a scene with display-space fog.
 */
export function withShaderMaterials(content: ResolvedContent, defs: readonly ShaderDef[], fog: FogSpace | null): ResolvedContent {
  const materials = content.materials ?? DEFAULT_MATERIALS;
  if (!materials.some((m) => m.shader !== undefined)) return content;
  const byName = new Map(defs.map((d) => [d.name, d]));
  const out = materials.map((m, i): ResolvedMaterial => {
    if (m.shader === undefined) return m;
    const { def, alphaMode, doubleSided } = definitionOf(m, i, byName, fog);
    return { ...m, hook: def.name, alphaMode, doubleSided, ...(def.shader.fog ? {} : { fog: false }) } as ResolvedMaterial;
  });
  return { ...content, materials: out };
}

/**
 * The definition material i names, and the alpha mode and sidedness it takes from it; refuses, naming the material, a
 * name the scene does not register, a hook beside it, display-space fog, engine textures or extensions, and an alpha
 * mode or sidedness the definition does not have. Both backends check a material this way.
 */
function definitionOf(
  m: ResolvedMaterial, i: number, byName: ReadonlyMap<string, Omit<ShaderDef, 'id'>>, fog: FogSpace | null,
): { def: Omit<ShaderDef, 'id'>; alphaMode: 'opaque' | 'mask' | 'blend'; doubleSided: boolean } {
  const where = `material ${i} (${m.name})`;
  if (typeof m.shader !== 'string') fail(`${where}: shader must be the name of a definition the scene registers`);
  const def = byName.get(m.shader);
  if (def === undefined) fail(`${where}: shader '${m.shader}' is not one of the scene's definitions (SceneOptions.shaders)`);
  if (m.hook !== undefined) fail(`${where}: names both a hook and a shader definition; a definition is the whole program`);
  if (fog === 'srgb') fail(`${where}: shader '${m.shader}': not in a scene with display-space fog yet`);
  if (materialFeatures(m, null, false) !== 0 || materialFeatures2(m) !== 0) {
    fail(`${where}: shader '${m.shader}' shades it, so it takes no engine textures, unlit, specular, transmission or other extension; give the definition's textures (hookTextures) and parameters (hookParams)`);
  }
  const s = def.shader;
  const alphaMode = s.blend === 'premultiplied' ? 'blend' : s.blend;
  if (m.alphaMode !== 'opaque' && m.alphaMode !== alphaMode) {
    fail(`${where}: alphaMode '${m.alphaMode}', but shader '${m.shader}' blends '${s.blend}'${m.alphaMode === 'mask' ? " (a masked definition declares blend 'mask' and fn coverage)" : ''}`);
  }
  if (m.doubleSided && s.cull === 'back') fail(`${where}: doubleSided, but shader '${m.shader}' culls back faces`);
  return { def, alphaMode, doubleSided: s.cull === 'none' };
}

// ---------------------------------------------------------------------------
// WebGL 2: the compat stand-in (slice 2.3)

/**
 * The names the WGSL forward modules with fog and with the extended features declare beyond HOOK_ENGINE_NAMES
 * (engineModuleNames of those and of the plain forward and depth modules has both): with that list, the names a
 * definition may not take on either backend, written out as WebGL 2 loads no WGSL and a WebGPU scene without hooks
 * needs none of them. test/render/material-shaders.test.ts holds the list equal to what the WGSL declares.
 */
export const SHADER_ENGINE_NAMES_BEYOND_HOOKS: readonly string[] = ['fogFactor', 'applyFog', 'UNLIT', 'VERTEX_COLOR'];

const shaderEngineNames = (): Set<string> => new Set([...HOOK_ENGINE_NAMES, ...SHADER_ENGINE_NAMES_BEYOND_HOOKS]);

/** Per engine (its hook registry): the definitions WebGL 2 has checked, by name, and the 'omit' ones it reported. */
const glDefinitions = new WeakMap<HookRegistry, { readonly byName: Map<string, Omit<ShaderDef, 'id'>>; readonly reported: Set<string> }>();

/**
 * WebGL 2 (RFC 20 rung 2 slice 2.3): the content with each material naming a definition (of `opts.shaders`) made its
 * compat stand-in, after the scene's hooks are registered in `reg`; `sceneFog` is the scene's fog. The definitions are checked as WebGPU checks them (the description,
 * its source by the portable subset, its compat against the registry, a name kept for the engine's life with one
 * description), but never compiled: WebGL 2 does not draw their programs. A material naming one whose compat is a
 * material hook becomes a hooked material of that hook, with the definition's blend, cull and fog, and with the
 * parameters (hookParams) and textures (hookTextures) of the material's that the hook declares. One whose compat is
 * 'omit' draws nothing: its fragments are all discarded (a mask material of alpha 0), so it leaves no colour, depth
 * or shadow, though its draws are made; each such definition is named once per engine through `record.onError`
 * (the WebGL 2 context record's; else the console), not counted as a GPU error.
 */
export function compatContent(
  content: ResolvedContent, opts: { readonly shaders?: unknown }, reg: HookRegistry, sceneFog: { readonly space: FogSpace } | null,
  record: { readonly onError: ((message: string) => void) | null },
): ResolvedContent {
  // The notice is no GPU error: it goes to onError (else the console) without the record's count (stats.gpuErrors).
  const report = (m: string): void => { if (record.onError !== null) record.onError(m); else console.error('[zorza gl]', m); };
  const descs = opts.shaders, fog = sceneFog?.space ?? null;
  const materials = content.materials ?? DEFAULT_MATERIALS;
  if (descs === undefined && !materials.some((m) => m.shader !== undefined)) return content;
  if (descs !== undefined && !Array.isArray(descs)) fail('shaders: expected an array of shader definitions');
  let engine = glDefinitions.get(reg);
  if (engine === undefined) glDefinitions.set(reg, engine = { byName: new Map(), reported: new Set() });
  const names = shaderEngineNames();
  const scene = new Map<string, Omit<ShaderDef, 'id'>>();
  for (const d of (descs ?? []) as ShaderDesc[]) {
    const c = checkShaderDesc(d, names);
    if (scene.has(c.name)) fail(`shaders: '${c.name}' is given twice`);
    const known = engine.byName.get(c.name);
    if (reg.byName.has(c.name) || (known !== undefined && !sameShader({ ...known, id: 0 }, c))) {
      fail(`shader ${c.name}: ${known !== undefined ? 'another scene registered this name with other source or options' : 'a hook has this name'}; hooks and definitions keep their name for the engine's life`);
    }
    checkCompat(reg, c);
    scene.set(c.name, c);
  }
  for (const c of scene.values()) engine.byName.set(c.name, c);
  if (!materials.some((m) => m.shader !== undefined)) return content;
  const out = materials.map((m, i): ResolvedMaterial => {
    if (m.shader === undefined) return m;
    const { def, alphaMode, doubleSided } = definitionOf(m, i, scene, fog);
    const { shader: _, hookParams, hookTextures, ...rest } = m;
    if (def.shader.compat === 'omit') {
      if (!engine.reported.has(def.name)) {
        engine.reported.add(def.name);
        report(`shader '${def.name}': its compat is 'omit', so its materials draw nothing on WebGL 2`);
      }
      return { ...rest, color: [0, 0, 0], alpha: 0, alphaMode: 'mask', alphaCutoff: 0.5, doubleSided } as ResolvedMaterial;
    }
    const stand = reg.byName.get(def.shader.compat)!;
    const pick = <T>(given: Readonly<Record<string, T>> | undefined, keep: readonly string[]): Record<string, T> | undefined => {
      if (given === undefined) return undefined;
      const kept = Object.entries(given).filter(([k]) => keep.includes(k));
      return kept.length === 0 ? undefined : Object.fromEntries(kept);
    };
    const params = pick(hookParams, stand.params.map((p) => p.name)), textures = pick(hookTextures, stand.textures);
    return {
      ...rest, hook: stand.name, alphaMode, doubleSided, ...(def.shader.fog ? {} : { fog: false }),
      ...(params === undefined ? {} : { hookParams: params }), ...(textures === undefined ? {} : { hookTextures: textures }),
    } as ResolvedMaterial;
  });
  return { ...content, materials: out };
}

// namesShader (hook-core.ts) says whether a material names a definition: scene edits and WebGL 2 refuse them so far.

// ---------------------------------------------------------------------------
// Composition

/** The instance's user values and the material's parameters, as the hooks' text reads them (hooks.ts). */
function accessText(def: ShaderDef): string {
  let text = `
// The instance's user values (instance-layout.ts I_USER: pad0–pad2, an f32's bits each).
fn shaderUserOf(inst: Instance) -> vec3f {
  return vec3f(bitcast<f32>(inst.pad0), bitcast<f32>(inst.pad1), bitcast<f32>(inst.pad2));
}
fn toWorld(local: vec3f) -> vec3f {
  return shaderFetched.ps.xyz + quatRotate(shaderFetched.q, local * shaderFetched.ps.w);
}
fn toWorldNormal(n: vec3f) -> vec3f {
  return normalize(quatRotate(shaderFetched.q, n));
}
`;
  if (def.params.length > 0) {
    const fields = def.params.map((p) => `b.${BLOCK_FIELDS[p.offset >> 2]}.${'xyzw'.slice(p.offset & 3, (p.offset & 3) + p.width)}`);
    text += `
// The material's parameters: its block of region ${REGION_HOOK} (material-layout.ts REGION_HOOK).
fn shaderParamsOf(material: u32, stride: u32) -> HookParams {
  let b = materials[${REGION_HOOK}u * stride + material];
  return HookParams(${fields.join(', ')});
}
`;
  }
  return text;
}

/** The MaterialVertexIn of a vertex, from the expressions of its time and the material stride. */
function vertexIn(def: ShaderDef, time: string, stride: string): string {
  return `MaterialVertexIn(local, n, t, uv.xy * f.inst.uv0.xy + f.inst.uv0.zw, ${time}, shaderUserOf(f.inst)${def.params.length > 0 ? `, shaderParamsOf(f.inst.material, ${stride})` : ''})`;
}

/**
 * A forward module (shaders/forward.wgsl.ts forwardModuleWgsl of the material's word) with definition `def` appended:
 * its program, the accessors, and the entry points. The wrapper carries what the engine's lighting reads of a fragment
 * (its world position, the lightmap uv, the material slot, flags and light mask) beside the definition's varyings, so
 * `shade` is the engine's shadeSurface of the surface the definition describes; the shading frame is the definition's
 * interpolated normal, facing the viewer, and its pixel footprint is taken in the entry point, in uniform control flow.
 * A module with fog (it defines applyFog) fogs the fragment's colour as the engine's entry points do. A masked
 * definition's fs_shader_mask discards the fragment where its coverage is below the material's alphaCutoff (the
 * material record's emissive.w, materials.ts), as fs_mask does, before its fragment program runs.
 */
export function shaderForwardWgsl(module: string, def: ShaderDef): string {
  const v = def.shader.varyings;
  const fog = module.includes('fn applyFog(');
  const fogged = (c: string): string => (fog ? `applyFog(${c}, p.clip)` : c);
  return `${module}
// ---- shader ${def.name} (material-shaders.ts)
${shaderStructs(def.params, def.textures, v)}${def.wgsl}

var<private> shaderFetched: Fetched;
var<private> shaderIn: VsOut;
var<private> shaderNg: vec3f;
var<private> shaderFootprint: f32;
${accessText(def)}
fn toClip(world: vec3f) -> vec4f {
  return frame.viewProj * vec4f(world, 1.0);
}

// The engine's lighting of the surface the definition describes (shadeSurface), at this fragment.
fn shade(f: MaterialFragmentIn, s: MaterialSurface) -> vec3f {
  var e: Surface;
  e.base = s.base;
  e.alpha = 1.0;
  e.n = s.normal;
  e.roughness = clamp(s.roughness, MIN_ROUGHNESS, 1.0);
  e.footprint = shaderFootprint;
  e.ng = shaderNg;
  e.metallic = clamp(s.metallic, 0.0, 1.0);
  e.occlusion = s.occlusion;
  e.emissive = s.emissive;
  return shadeSurface(shaderIn, e);
}

struct ShaderVsOut {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) normal: vec3f,
  @location(2) lightmapUv: vec2f,
  @location(3) @interpolate(flat) ids: vec4u,
  @location(4) @interpolate(flat) user: vec3f,
${v.map((x, k) => `  @location(${x.location}) v${k}: ${x.type},`).join('\n')}
  @location(${TINT_LOCATION}) tint: vec4f,
}

fn shaderVertex(f: Fetched, local: vec3f, n: vec3f, t: vec3f, uv: vec4f) -> ShaderVsOut {
  shaderFetched = f;
  let r = vertex(${vertexIn(def, 'frame.time.x', 'frame.counts.w')});
  var o: ShaderVsOut;
  o.clip = r.clip;
  o.world = r.world;
  o.normal = r.normal;
  o.lightmapUv = uv.zw * f.inst.lightmap.xy + f.inst.lightmap.zw;
  o.ids = vec4u(f.inst.material, f.inst.flags, f.inst.lightMask, 0u);
  o.user = shaderUserOf(f.inst);
${v.map((x, k) => `  o.v${k} = r.varyings.${x.name};`).join('\n')}
  o.tint = f.inst.tint;
  return o;
}

@vertex
fn vs_shader_static(v: StaticIn, @builtin(instance_index) ii: u32) -> ShaderVsOut {
  let f = fetchInstance(ii);
  return shaderVertex(f, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, octDecode(v.normalTangent.xy), octDecode(v.normalTangent.zw), v.uv);
}

@vertex
fn vs_shader_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> ShaderVsOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  return shaderVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), octDecode(v.normalTangent.xy) * s3, octDecode(v.normalTangent.zw) * s3, v.uv);
}

fn shaderFragmentIn(p: ShaderVsOut, front: bool) -> MaterialFragmentIn {
  var ng = normalize(p.normal);
  if (!front) { ng = -ng; }
  shaderNg = ng;
  shaderFootprint = specularFootprint(ng);
  shaderIn = VsOut(p.clip, p.world, p.normal, vec4f(0.0), vec4f(0.0, 0.0, p.lightmapUv), vec4f(1.0), p.ids);
  return MaterialFragmentIn(p.world, ng, viewDirection(p.world), front, frame.time.x, p.user, p.tint${def.params.length > 0 ? ', shaderParamsOf(p.ids.x, frame.counts.w)' : ''}${v.length > 0 ? `, MaterialVaryings(${v.map((_, k) => `p.v${k}`).join(', ')})` : ''});
}

fn shaderFragment(p: ShaderVsOut, front: bool) -> vec4f {
  return fragment(shaderFragmentIn(p, front));
}

@fragment
fn fs_shader_opaque(p: ShaderVsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return ${fogged('vec4f(shaderFragment(p, front).rgb, 1.0)')};
}

// Premultiplied: blend state (one, one-minus-src-alpha), as fs_blend.
@fragment
fn fs_shader_blend(p: ShaderVsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return ${fogged('shaderFragment(p, front)')};
}
${def.shader.blend === 'mask' ? `
// Masked: the definition's coverage against the material's alphaCutoff (emissive.w), as fs_mask.
@fragment
fn fs_shader_mask(p: ShaderVsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let f = shaderFragmentIn(p, front);
  if (coverage(f) < materials[p.ids.x].emissive.w) { discard; }
  return ${fogged('vec4f(fragment(f).rgb, 1.0)')};
}
` : ''}`;
}

/**
 * The shadow depth module (shaders/shadow.wgsl.ts shadowDepthWgsl) with definition `def` appended for its casters: its
 * vertex program, with toClip the light view's, and two entry points. The view's uniform carries the frame's time and
 * the material stride (the hooks' ShadowView, hooks.ts DEPTH_VIEW_ANCHOR; shadow-views.ts writes them for scenes with
 * such casters). The fragment program is in the text but no entry point calls it: shade is a stand-in there.
 *
 * A masked definition's vertex entry points hand on what its coverage reads (ShaderDepthOut: the world position and
 * normal, the material slot and stride, the user values, the time, the varyings and the tint), and fs_depth_shader_mask discards
 * where the coverage is below the material's alphaCutoff, as fs_depth_mask does for the engine's: the shadow has the
 * colour pass's holes. Its MaterialFragmentIn is the light's fragment: `view` is the normal, facing the light's view.
 */
export function shaderDepthWgsl(module: string, def: ShaderDef): string {
  const masked = def.shader.blend === 'mask', v = def.shader.varyings;
  const out = masked ? 'ShaderDepthOut' : 'DepthOut';
  return `${editText(module, [[DEPTH_VIEW_ANCHOR, HookShadowViewStruct.wgsl.trimEnd(), 1]], `shader ${def.name}: the shadow view`)}
// ---- shader ${def.name} (material-shaders.ts)
${shaderStructs(def.params, def.textures, def.shader.varyings)}${def.wgsl}

var<private> shaderFetched: Fetched;
${accessText(def)}
fn toClip(world: vec3f) -> vec4f {
  return shadowView.viewProj * vec4f(world, 1.0);
}
fn shade(f: MaterialFragmentIn, s: MaterialSurface) -> vec3f {
  return s.base;
}

// The forward shader's octDecode (shaders/common.wgsl.ts), which the depth module does not include.
fn shaderOctDecode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}

${masked ? `// What a masked definition's coverage reads of the light's fragment.
struct ShaderDepthOut {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) normal: vec3f,
  @location(2) @interpolate(flat) ids: vec2u,
  @location(3) @interpolate(flat) user: vec3f,
  @location(4) @interpolate(flat) time: f32,
${v.map((x, k) => `  @location(${x.location}) v${k}: ${x.type},`).join('\n')}
  @location(${TINT_LOCATION}) @interpolate(flat) tint: vec4f,
}

fn shaderDepth(f: Fetched, local: vec3f, n: vec3f, t: vec3f, uv: vec4f) -> ShaderDepthOut {
  shaderFetched = f;
  let r = vertex(${vertexIn(def, 'shadowView.hook.x', 'u32(shadowView.hook.y)')});
  var o: ShaderDepthOut;
  o.clip = r.clip;
  o.world = r.world;
  o.normal = r.normal;
  o.ids = vec2u(f.inst.material, u32(shadowView.hook.y));
  o.user = shaderUserOf(f.inst);
  o.time = shadowView.hook.x;
${v.map((x, k) => `  o.v${k} = r.varyings.${x.name};`).join('\n')}
  o.tint = f.inst.tint;
  return o;
}

// The definition's coverage against the material's alphaCutoff, as fs_depth_mask.
@fragment
fn fs_depth_shader_mask(p: ShaderDepthOut, @builtin(front_facing) front: bool) {
  var n = normalize(p.normal);
  if (!front) { n = -n; }
  let f = MaterialFragmentIn(p.world, n, n, front, p.time, p.user, p.tint${def.params.length > 0 ? ', shaderParamsOf(p.ids.x, p.ids.y)' : ''}${v.length > 0 ? `, MaterialVaryings(${v.map((_, k) => `p.v${k}`).join(', ')})` : ''});
  if (coverage(f) < materials[p.ids.x].emissive.w) { discard; }
}
` : `fn shaderDepth(f: Fetched, local: vec3f, n: vec3f, t: vec3f, uv: vec4f) -> DepthOut {
  shaderFetched = f;
  let r = vertex(${vertexIn(def, 'shadowView.hook.x', 'u32(shadowView.hook.y)')});
  var o: DepthOut;
  o.clip = r.clip;
  o.uv = uv.xy * f.inst.uv0.xy + f.inst.uv0.zw;
  o.material = f.inst.material;
  o.alpha = f.inst.tint.a;
  return o;
}
`}
@vertex
fn vs_depth_static_shader(v: StaticIn, @builtin(instance_index) ii: u32) -> ${out} {
  let f = fetchInstance(ii);
  return shaderDepth(f, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, shaderOctDecode(v.normalTangent.xy), shaderOctDecode(v.normalTangent.zw), v.uv);
}

@vertex
fn vs_depth_skinned_shader(v: SkinnedIn, @builtin(instance_index) ii: u32) -> ${out} {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  return shaderDepth(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), shaderOctDecode(v.normalTangent.xy) * s3, shaderOctDecode(v.normalTangent.zw) * s3, v.uv);
}
`;
}
