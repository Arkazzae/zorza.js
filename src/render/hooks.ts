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
// (wgsl-subset.ts), so the WebGL 2 renderer can run it translated (gl/wgsl-glsl.ts); a WGSL compile of it on the
// device (checkHookCompiles) reports what WebGPU refuses besides, at the hook's own lines.
//
// This module holds no WGSL of the engine's: forward-pipelines.ts and shadow-pipelines.ts hand it their module text,
// and it composes the hook at fixed anchors in that text (each must occur as often as expected, or composing throws,
// so a change to the forward or depth shader cannot drop a hook silently).

import { fail } from '../core/assert.ts';
import { glslReserves } from './glsl-reserved.ts';
import { REGION_HOOK } from './material-layout.ts';
import { WGSL_RESERVED } from './struct-layout.ts';
import { checkHook, sameType, typeName, type FnDecl, type HookModule, type WType } from './wgsl-subset.ts';

/** The structs a hook's functions take and return, for a hook that declares no parameters. */
export const HOOK_ENVIRONMENT: string = environmentText('');

/** The environment's text; `fields` is appended to the fields of VertexHookIn and SurfaceHookIn. */
function environmentText(fields: string): string {
  return /* wgsl */ `
struct VertexHookIn { position: vec3f, normal: vec3f, tangent: vec3f, uv: vec2f, time: f32, user: vec3f${fields} }
struct VertexHookOut { position: vec3f, normal: vec3f, tangent: vec3f }
struct SurfaceHookIn { base: vec3f, alpha: f32, normal: vec3f, roughness: f32, metallic: f32, occlusion: f32, emissive: vec3f, world: vec3f, uv: vec2f, time: f32, user: vec3f${fields} }
`;
}

/**
 * The struct a light hook takes for each light that reaches the surface (N·L > 0, in range, its channel the
 * instance's), in world space: `direction` towards the light, `view` towards the eye, the shading `normal`, their
 * cosines `NoL` and `NoV`, the light's `color` at the surface (colour × intensity × attenuation × spot × layer, without
 * shadow), its `shadow` (1 lit, 0 shadowed) and `brdf`, the engine's own BRDF term for it (diffuse and specular), so
 * `l.brdf * (l.color * l.shadow)` is what the engine adds. Declared in the environment of a hook that declares `light`.
 */
export const LIGHT_HOOK_IN: string = 'struct LightHookIn { direction: vec3f, view: vec3f, normal: vec3f, NoL: f32, NoV: f32, color: vec3f, shadow: f32, brdf: vec3f }\n';

/**
 * Whether a hook's environment declares LightHookIn: its source names `fn light` (checking and composing ask the same
 * question of the same text, so a hook checked with the struct is composed with it).
 */
function declaresLight(source: string): boolean {
  return /\bfn\s+light\b/.test(source);
}

/** A hook parameter's type: one to four floats. */
export type HookParamType = 'f32' | 'vec2f' | 'vec3f' | 'vec4f';

/** A declared parameter and where it lies in the material's hook block (12 floats, material-layout.ts REGION_HOOK). */
export interface HookParam {
  readonly name: string;
  readonly type: HookParamType;
  /** 1–4. */
  readonly width: number;
  /** Float index in the block; a parameter never crosses a 4-float boundary. */
  readonly offset: number;
}

/**
 * A mesh vertex attribute a hook reads (MeshDesc.attributes, by name and size): where it lies in the hook's vertex
 * stream (hook-streams.ts: the declared attributes of each vertex, packed in declaration order) and the vertex input
 * location the hooked entry points read it at.
 */
export interface HookAttribute {
  readonly name: string;
  readonly type: HookParamType;
  /** 1–4: the mesh attribute's size. */
  readonly width: number;
  /** Float index in a vertex's part of the stream. */
  readonly offset: number;
  /** HOOK_ATTRIBUTE_LOCATION + its index. */
  readonly location: number;
}

/** The floats of a material's hook block: three vec4f. */
export const HOOK_PARAM_FLOATS = 12;
/** At most this many attributes a hook (as a mesh has at most 4, src/asset/pack-format.ts MAX_VERTEX_ATTRIBUTES). */
export const MAX_HOOK_ATTRIBUTES = 4;
/** The vertex input locations of a hook's attributes, from here (0–4 are the engine's, 5 the secondary UV set). */
export const HOOK_ATTRIBUTE_LOCATION = 6;
/** The varyings that carry them to a surface hook, from here (the engine's take 0–7, the user values 8). */
export const HOOK_ATTRIBUTE_VARYING = 9;
/**
 * The varyings a surface hook's attributes and instance fields may take together, from HOOK_ATTRIBUTE_VARYING: up to
 * location 14, as WebGL 2 promises 15 varying vectors (GLSL ES 3.00 MAX_VARYING_VECTORS) and WebGPU 16.
 */
export const MAX_HOOK_VARYINGS = 6;
/** The floats of an instance's fields (SceneOptions.instanceFields; instance-fields.ts): four vec4f. */
export const INSTANCE_FIELD_FLOATS = 16;
/** At most this many textures a hook (RFC 20: rung 1 keeps within WebGL 2's 16 units, with the engine's own). */
export const MAX_HOOK_TEXTURES = 8;
/** Group 1 bindings of a hook's textures, from here (the engine's take 0–9), and of the sampler they share. */
export const HOOK_TEXTURE_BINDING = 10;
export const HOOK_SAMPLER_BINDING = 18;
/** The vertex buffer slot of a hook's stream (slot 1 is the secondary UV set's, which a hooked mesh cannot have). */
export const HOOK_STREAM_SLOT = 1;
const PARAM_WIDTH: Readonly<Record<HookParamType, number>> = { f32: 1, vec2f: 2, vec3f: 3, vec4f: 4 };
const PARAM_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
/** A mesh attribute's name as the pack format has it (src/asset/pack-format.ts vertexAttributeNameProblem). */
const ATTRIBUTE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

/**
 * The structs a hook's functions take and return: HOOK_ENVIRONMENT, with, for a hook that declares them, the struct
 * HookParams of its parameters as the `params` field of VertexHookIn and SurfaceHookIn, and the struct HookAttributes
 * of the vertex attributes it reads as their `attributes` field, each in declaration order.
 */
export function hookEnvironment(
  params: readonly HookParam[], attributes: readonly HookAttribute[] = [], instance: readonly HookParam[] = [], textures: readonly string[] = [],
  light = false,
): string {
  if (light) return `${hookEnvironment(params, attributes, instance, textures)}${LIGHT_HOOK_IN}`;
  if (params.length === 0 && attributes.length === 0 && instance.length === 0 && textures.length === 0) return HOOK_ENVIRONMENT;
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
  // The material's hook textures (MaterialDesc.hookTextures) and the material's sampler, at their group 1 bindings.
  const bound = textures.length === 0 ? ''
    : `${textures.map((t, k) => `@group(1) @binding(${HOOK_TEXTURE_BINDING + k}) var ${t}: texture_2d<f32>;\n`).join('')}@group(1) @binding(${HOOK_SAMPLER_BINDING}) var hookSampler: sampler;\n`;
  return `${structs}${environmentText(fields)}${bound}`;
}

export interface HookDesc {
  /** Unique in the engine: materials name it (MaterialDesc.hook). */
  readonly name: string;
  /** WGSL declaring any of `fn vertex`, `fn surface` and `fn light`, and their helpers. */
  readonly wgsl: string;
  /**
   * How far the vertex hook moves a vertex from where the mesh puts it, in the mesh's units at scale 1: the engine
   * pads culling bounds by it, so it must bound the move for every time, user, parameter, attribute and instance field
   * value the scene gives the hook (nothing checks that). Required with a vertex hook.
   */
  readonly maxDisplacement?: number;
  /** Whether hooked meshes cast shadows, deformed as drawn (default false, RFC 19). */
  readonly castShadows?: boolean;
  /**
   * Parameters each material that names the hook sets (MaterialDesc.hookParams, Scene.setHookParam), by name and
   * type, at most 12 floats in all: the hook reads them as `v.params.<name>` and `s.params.<name>`. Declaration order
   * packs them, each within one vec4f.
   */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /**
   * The mesh vertex attributes the hook reads (MeshDesc.attributes), by name and type: `'f32'` for an attribute of
   * size 1 up to `'vec4f'` for size 4, at most 4. The hook reads them as `v.attributes.<name>` and
   * `s.attributes.<name>` (interpolated across the triangle). Every mesh drawn with a material naming the hook must
   * have them, with those sizes.
   */
  readonly attributes?: Readonly<Record<string, HookParamType>>;
  /**
   * The instance fields the hook reads (SceneOptions.instanceFields), by name and type: the first fields of the scene's
   * layout, in its order, so the hook finds them where every scene that registers it puts them. The hook reads them
   * as `v.instance.<name>` and `s.instance.<name>`.
   */
  readonly instance?: Readonly<Record<string, HookParamType>>;
  /**
   * Names of the textures the hook samples, at most 8: each a `texture_2d<f32>` of that name, which each material that
   * names the hook gives (MaterialDesc.hookTextures; white where it gives none), sampled with `hookSampler`, the
   * material's sampler: `textureSampleLevel` in a vertex hook, `textureSample` in a surface hook.
   */
  readonly textures?: readonly string[];
}

/** A registered hook. */
export interface HookDef {
  /** 1, 2, …: the id custom variants carry (0: no hook). */
  readonly id: number;
  readonly name: string;
  readonly wgsl: string;
  readonly vertex: boolean;
  readonly surface: boolean;
  /** It declares `fn light`: both light loops of its materials call it (hookForwardWgsl). */
  readonly light: boolean;
  readonly maxDisplacement: number;
  readonly castShadows: boolean;
  /** The declared parameters, packed (empty: the hook has none, and its materials no hook block). */
  readonly params: readonly HookParam[];
  /** The vertex attributes it reads, packed (empty: none, and no stream). */
  readonly attributes: readonly HookAttribute[];
  /** Bytes of a vertex in the hook's stream (0 without attributes). */
  readonly attributeStride: number;
  /** The instance fields it reads, packed as the scene's layout packs them (empty: none). */
  readonly instance: readonly HookParam[];
  /** The vec4f of an instance's block those fields span (0 without). */
  readonly instanceBlocks: number;
  /** The textures it samples, in binding order (empty: none). */
  readonly textures: readonly string[];
  /** The checked module, for the WebGL 2 translation. */
  readonly module: HookModule;
}

/** The engine's hooks, for its life (custom pipelines are numbered by hook id). */
export interface HookRegistry {
  readonly byName: Map<string, HookDef>;
  /** By id; [0] is null. */
  readonly list: (HookDef | null)[];
}

/** At most this many hooks in an engine's life: the id fits the custom variant key. */
export const MAX_HOOKS = 255;

export function createHookRegistry(): HookRegistry {
  return { byName: new Map(), list: [null] };
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ENV_STRUCTS = ['VertexHookIn', 'VertexHookOut', 'SurfaceHookIn', 'LightHookIn', 'HookParams', 'HookAttributes', 'HookInstance'];
/** Names the composition adds to the engine's modules; a hook may not declare them. */
const COMPOSED_NAMES = [
  'hookVertexApply', 'hookSurfaceApply', 'hookOctDecode', 'hookUserOf', 'hookUser', 'hookParamsOf', 'hookAttributesOf', 'HookAttrIn',
  'hookInstanceBlock', 'hookInstanceOf', 'hookInstanceAt', 'hookSampler', 'hookLightApply', 'hookLightSurface',
  ...ENV_STRUCTS,
];

/** A hook's declared parameters, packed in declaration order: each at the next float that keeps it within one vec4f. */
export function packHookParams(hook: string, params: unknown): HookParam[] {
  if (params === undefined) return [];
  if (params === null || typeof params !== 'object' || Array.isArray(params)) fail(`hook ${hook}: params must be an object of name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  return packNamedFloats(`hook ${hook}`, 'parameter', params as Record<string, unknown>, HOOK_PARAM_FLOATS);
}

const VEC4_WORDS = ['no', 'one', 'two', 'three', 'four'];

/**
 * Named floats (hook parameters, instance fields) packed in declaration order: each at the next float that keeps it
 * within one vec4f, `max` floats at most. Names are a lower-case letter and up to 31 letters or digits, and neither
 * WGSL nor GLSL may reserve them, as the engine declares them as spelled.
 */
export function packNamedFloats(where: string, noun: string, decl: Readonly<Record<string, unknown>>, max: number): HookParam[] {
  const out: HookParam[] = [];
  let at = 0;
  for (const [name, type] of Object.entries(decl)) {
    if (!PARAM_NAME.test(name)) fail(`${where}: ${noun} name ${name} is not a lower-case letter followed by up to 31 letters or digits`);
    // The engine declares the name in its WGSL and its GLSL glue as spelled: neither language may keep it.
    if (WGSL_RESERVED.has(name)) fail(`${where}: ${noun} name ${name} is a word WGSL reserves`);
    if (glslReserves(name)) fail(`${where}: ${noun} name ${name} is a word GLSL reserves, so the hook could not run on WebGL 2`);
    if (typeof type !== 'string' || !Object.hasOwn(PARAM_WIDTH, type)) fail(`${where}: ${noun} ${name} has type ${String(type)}, not 'f32', 'vec2f', 'vec3f' or 'vec4f'`);
    const width = PARAM_WIDTH[type as HookParamType];
    if ((at & 3) + width > 4) at = (at + 3) & ~3;
    if (at + width > max) fail(`${where}: ${noun}s take at most ${max} floats (${VEC4_WORDS[max / 4]} vec4f, each ${noun} within one); ${name} does not fit`);
    out.push({ name, type: type as HookParamType, width, offset: at });
    at += width;
  }
  return out;
}

/** The vertex attributes a hook reads, packed tight in declaration order, each at a vertex input location of its own. */
export function packHookAttributes(hook: string, attributes: unknown): HookAttribute[] {
  if (attributes === undefined) return [];
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
    fail(`hook ${hook}: attributes must be an object of mesh attribute name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  }
  const out: HookAttribute[] = [];
  let at = 0;
  for (const [name, type] of Object.entries(attributes)) {
    if (!ATTRIBUTE_NAME.test(name)) fail(`hook ${hook}: attribute name ${name} is not a mesh attribute's: 1 to 32 letters, digits and underscores starting with a letter`);
    // The engine declares the name in its WGSL and its GLSL glue as spelled (a mesh attribute named so cannot be read).
    if (WGSL_RESERVED.has(name)) fail(`hook ${hook}: attribute name ${name} is a word WGSL reserves`);
    if (glslReserves(name)) fail(`hook ${hook}: attribute name ${name} is a word GLSL reserves, so the hook could not run on WebGL 2`);
    if (typeof type !== 'string' || !Object.hasOwn(PARAM_WIDTH, type)) fail(`hook ${hook}: attribute ${name} has type ${String(type)}, not 'f32', 'vec2f', 'vec3f' or 'vec4f'`);
    if (out.length === MAX_HOOK_ATTRIBUTES) fail(`hook ${hook}: reads at most ${MAX_HOOK_ATTRIBUTES} vertex attributes, as a mesh has at most ${MAX_HOOK_ATTRIBUTES}`);
    const width = PARAM_WIDTH[type as HookParamType];
    out.push({ name, type: type as HookParamType, width, offset: at, location: HOOK_ATTRIBUTE_LOCATION + out.length });
    at += width;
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
    if (engineNames.has(t) || COMPOSED_NAMES.includes(t)) fail(`hook ${hook}: texture name ${t} is a name of the engine's shaders; rename it`);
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
  if (d === null || typeof d !== 'object') fail('hooks: expected { name, wgsl, maxDisplacement?, castShadows?, params?, attributes?, instance?, textures? }');
  if (typeof d.name !== 'string' || !NAME.test(d.name)) fail(`hooks: name ${String(d.name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  if (typeof d.wgsl !== 'string') fail(`hook ${d.name}: wgsl must be a string`);
  const params = packHookParams(d.name, d.params), attributes = packHookAttributes(d.name, d.attributes);
  if (d.instance !== undefined && (d.instance === null || typeof d.instance !== 'object' || Array.isArray(d.instance))) {
    fail(`hook ${d.name}: instance must be an object of field name: 'f32' | 'vec2f' | 'vec3f' | 'vec4f'`);
  }
  const instance = d.instance === undefined ? [] : packNamedFloats(`hook ${d.name}`, 'instance field', d.instance, INSTANCE_FIELD_FLOATS);
  const textures = checkTextureNames(d.name, d.textures, engineNames);
  const light = declaresLight(d.wgsl);
  const module = checkHook({ name: d.name, source: d.wgsl, environment: hookEnvironment(params, attributes, instance, textures, light) });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (engineNames.has(x.name) || COMPOSED_NAMES.includes(x.name)) {
      fail(`hook ${d.name}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the engine's shaders; rename it`);
    }
  }
  const fn = (n: string): FnDecl | undefined => own.find((x): x is FnDecl => x.kind === 'fn' && x.name === n);
  const vertex = fn('vertex'), surface = fn('surface'), lightFn = fn('light');
  if (vertex === undefined && surface === undefined && lightFn === undefined) fail(`hook ${d.name}: declares none of fn vertex, fn surface and fn light`);
  const struct = (n: string): WType => (module.decls.find((x) => x.kind === 'struct' && x.name === n) as { type: WType }).type;
  const signature = (f: FnDecl, arg: string, ret: string): void => {
    if (f.params.length !== 1 || !sameType(f.params[0].type, struct(arg)) || !sameType(f.ret, struct(ret))) {
      fail(`hook ${d.name}: ${f.pos.line}:${f.pos.col}: ${f.name} must be fn ${f.name}(${f.name === 'vertex' ? 'v' : 's'}: ${arg}) -> ${ret}, not (${f.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(f.ret)}`);
    }
  };
  if (vertex !== undefined) signature(vertex, 'VertexHookIn', 'VertexHookOut');
  if (surface !== undefined) signature(surface, 'SurfaceHookIn', 'SurfaceHookIn');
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
  const instanceBlocks = instance.length === 0 ? 0 : ((instance[instance.length - 1].offset + instance[instance.length - 1].width + 3) >> 2);
  // A surface or light hook's attributes and instance fields reach the fragment stage through varyings of their own.
  if ((surface !== undefined || lightFn !== undefined) && attributes.length + instanceBlocks > MAX_HOOK_VARYINGS) {
    fail(`hook ${d.name}: a ${surface !== undefined ? 'surface' : 'light'} hook gets its attributes and instance fields through at most ${MAX_HOOK_VARYINGS} varyings (one an attribute, one each vec4f of fields); it needs ${attributes.length + instanceBlocks}`);
  }
  return {
    name: d.name, wgsl: d.wgsl, vertex: vertex !== undefined, surface: surface !== undefined, light: lightFn !== undefined, maxDisplacement,
    castShadows: d.castShadows === true, params, attributes, attributeStride: attributes.reduce((n, a) => n + a.width * 4, 0), instance, instanceBlocks, textures,
    module,
  };
}

/**
 * Registers a scene's hooks (createScene, load time). A name registered before keeps its definition when the
 * description is the same, and is refused when it differs: custom pipelines are kept for the engine's life by id.
 */
export function registerHooks(reg: HookRegistry, descs: readonly HookDesc[], engineNames: ReadonlySet<string>): HookDef[] {
  if (!Array.isArray(descs)) fail('hooks: expected an array of hook descriptions');
  const out: HookDef[] = [], seen = new Set<string>();
  for (const d of descs) {
    const checked = checkHookDesc(d, engineNames);
    if (seen.has(checked.name)) fail(`hooks: '${checked.name}' is given twice`);
    seen.add(checked.name);
    const known = reg.byName.get(checked.name);
    if (known !== undefined) {
      if (known.wgsl !== checked.wgsl || known.maxDisplacement !== checked.maxDisplacement || known.castShadows !== checked.castShadows
        || !sameParams(known.params, checked.params) || !sameParams(known.attributes, checked.attributes) || !sameParams(known.instance, checked.instance)
        || known.textures.join() !== checked.textures.join()) {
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
  device: GPUDevice, def: Pick<HookDef, 'name' | 'wgsl' | 'params' | 'attributes' | 'instance' | 'textures'>,
): Promise<void> {
  const env = hookEnvironment(def.params, def.attributes, def.instance, def.textures, declaresLight(def.wgsl));
  const envLines = env.split('\n').length - 1;
  const module = device.createShaderModule({ label: `hook ${def.name}`, code: `${env}${def.wgsl}` });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    fail(`hook ${def.name}: WebGPU refuses it: ${errors.map((m) => `${m.lineNum - envLines}:${m.linePos}: ${m.message}`).join('; ')}`);
  }
}

/** The names an engine module declares at module scope (functions, structs, constants, overrides, variables). */
export function engineModuleNames(...texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) {
    // Attributes may come first: the bindings (@group(g) @binding(b) var …) are module-scope names too.
    for (const m of t.matchAll(/^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:fn|struct|const|override|alias|var(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/gm)) out.add(m[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Composition into the engine's WGSL

/** The forward vertex entry points' last line (vs_static, vs_skinned), where a vertex hook goes. */
export const FORWARD_VERTEX_ANCHOR: string = 'return finishVertex(f, local, n, t, select(-1.0, 1.0, v.position.w > 0.5), v.uv);';
/** The forward fragment entry points' first line (fs_opaque, fs_mask, fs_blend), where a surface hook goes. */
export const FORWARD_SURFACE_ANCHOR: string = 'let s = sampleSurface(in, front);';
export const DEPTH_STATIC_ANCHOR: string = 'return depthVertex(f, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, v.uv);';
export const DEPTH_SKINNED_ANCHOR: string = 'return depthVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), v.uv);';
export const DEPTH_VIEW_ANCHOR: string = 'struct ShadowView {\n  viewProj: mat4x4f,\n}';
/** The forward varyings' last field and finishVertex's line that fills it: a surface hook's user values follow. */
export const FORWARD_VARYING_ANCHOR: string = '  @location(5) @interpolate(flat) ids: vec4u, // x material slot, y flags, z light mask';
export const FORWARD_IDS_ANCHOR: string = '  o.ids = vec4u(inst.material, inst.flags, inst.lightMask, 0u);';
/** The entry points' signatures, which a hook reading vertex attributes extends by its own inputs (HookAttrIn). */
export const FORWARD_STATIC_ENTRY: string = 'fn vs_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VsOut {';
export const FORWARD_SKINNED_ENTRY: string = 'fn vs_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VsOut {';
export const DEPTH_STATIC_ENTRY: string = 'fn vs_depth_static(v: StaticIn, @builtin(instance_index) ii: u32) -> DepthOut {';
export const DEPTH_SKINNED_ENTRY: string = 'fn vs_depth_skinned(v: SkinnedIn, @builtin(instance_index) ii: u32) -> DepthOut {';

/** The vertex buffer layout of a hook's stream (hook-streams.ts), at its attributes' locations. */
export function hookStreamLayout(def: Pick<HookDef, 'attributes' | 'attributeStride'>): GPUVertexBufferLayout {
  return {
    arrayStride: def.attributeStride, stepMode: 'vertex',
    attributes: def.attributes.map((a) => ({ shaderLocation: a.location, offset: a.offset * 4, format: STREAM_FORMATS[a.width - 1] })),
  };
}
const STREAM_FORMATS: readonly GPUVertexFormat[] = ['float32', 'float32x2', 'float32x3', 'float32x4'];

/** Adds the hook's vertex inputs to an entry point's signature. */
function withAttributeInputs(text: string, entry: string, what: string): string {
  return replaceAll(text, entry, entry.replace(', @builtin(instance_index) ii: u32)', ', @builtin(instance_index) ii: u32, ha: HookAttrIn)'), 1, what);
}

function replaceAll(text: string, anchor: string, by: string, expected: number, what: string): string {
  const n = text.split(anchor).length - 1;
  if (n !== expected) fail(`hooks: ${what}: the engine's shader has the anchor ${n} times, not ${expected}; hooks.ts and the shader disagree`);
  return text.split(anchor).join(by);
}

/** The MaterialParams field (material-layout.ts MaterialStruct) holding floats 4k…4k+3 of a hook block. */
export const BLOCK_FIELDS = ['baseColor', 'emissive', 'pbr'];

/**
 * The hook's source with its environment, and the functions that call it from the engine's code. `time`: the
 * expression of the frame's time; `stride`: that of the material stride N, of which block REGION_HOOK·N + material
 * holds a material's parameters (materials.ts).
 */
function hookText(def: HookDef, time: string, surfaceApply: boolean): string {
  const params = def.params.length > 0, attributes = def.attributes.length > 0, instance = def.instance.length > 0;
  let text = `\n// ---- hook ${def.name}\n${hookEnvironment(def.params, def.attributes, def.instance, def.textures, declaresLight(def.wgsl))}${def.wgsl}\n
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
  const extra = (params ? ', params: HookParams' : '') + (attributes ? ', attributes: HookAttributes' : '') + (instance ? ', instance: HookInstance' : '');
  const pass = (params ? ', params' : '') + (attributes ? ', attributes' : '') + (instance ? ', instance' : '');
  if (def.vertex) {
    text += `
fn hookVertexApply(local: vec3f, n: vec3f, t: vec3f, uv: vec4f, user: vec3f${extra}) -> VertexHookOut {
  return vertex(VertexHookIn(local, n, t, uv.xy, ${time}, user${pass}));
}
`;
  }
  // What a surface or light hook sees of the fragment's surface s0.
  const surfaceIn = `SurfaceHookIn(s0.base, s0.alpha, s0.n, s0.roughness, s0.metallic, s0.occlusion, s0.emissive, in.world, in.uv.xy, ${time}, in.hookUser${params ? ', hookParamsOf(in.ids.x, frame.counts.w)' : ''}${attributes ? `, HookAttributes(${def.attributes.map((_, k) => `in.hookAttr${k}`).join(', ')})` : ''}${instance ? `, hookInstanceOf(${Array.from({ length: def.instanceBlocks }, (_, k) => `in.hookInst${k}`).join(', ')})` : ''})`;
  if (def.surface && surfaceApply) {
    // The hook's results replace the surface's; roughness and metallic are kept in range as sampleSurface keeps them.
    text += `
fn hookSurfaceApply(in: VsOut, s0: Surface) -> Surface {
  let h = surface(${surfaceIn});
  var s = s0;
  s.base = h.base;
  s.alpha = h.alpha;
  s.n = h.normal;
  s.roughness = clamp(h.roughness, MIN_ROUGHNESS, 1.0);
  s.metallic = clamp(h.metallic, 0.0, 1.0);
  s.occlusion = h.occlusion;
  s.emissive = h.emissive;
  return s;
}
`;
  }
  if (def.light && surfaceApply) {
    // shadeSurface builds the surface once and calls the hook through hookLightApply: inside the light loops a local
    // named light (the light's record) hides the hook's function.
    text += `
fn hookLightSurface(in: VsOut, s0: Surface) -> SurfaceHookIn {
  return ${surfaceIn};
}
fn hookLightApply(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  return light(s, l);
}
`;
  }
  return text;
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
  const n = text.match(FORWARD_LIGHT_TERM)?.length ?? 0;
  if (n !== 3) fail(`hooks: the light loops: the engine's shader has the light term ${n} times, not 3 (flat, clustered, directional); hooks.ts and the shader disagree`);
  // radiance carries its shadow again after the call, as in the engine's own text: what follows the light term (the
  // clear coat's lobe, forward-wgsl clearcoat edits) reads it.
  text = text.replace(FORWARD_LIGHT_TERM, `    var hookShadow = 1.0;
    if (light.info.z != 0u) { hookShadow = $1; }
    direct += hookLightApply(hookSurf, LightHookIn(L, V, N, NoL, NoV, radiance, hookShadow, $2));
    radiance *= hookShadow;`);
  return replaceAll(text, FORWARD_LIGHTS_ANCHOR, `  let hookSurf = hookLightSurface(in, s);\n${FORWARD_LIGHTS_ANCHOR}`, 1, 'shadeSurface');
}

/**
 * A forward module (shaders/forward.wgsl.ts forwardModuleWgsl of a word's module features) with the hook composed:
 * the vertex hook between skinning and finishVertex in vs_static and vs_skinned, the surface hook right after
 * sampleSurface in each fragment entry point (before a mask's test or a blend's premultiply), the light hook in place
 * of the BRDF term at the end of both light loops of shadeSurface. A hook without one of them leaves its place as it is.
 */
export function hookForwardWgsl(module: string, def: HookDef): string {
  let text = module;
  const attributes = def.attributes.length > 0, instance = def.instance.length > 0;
  // A surface hook's attributes and instance fields reach the fragment stage through varyings the vertex entry points
  // write; the fields' stride is the frame's (shadowAtlas.z, which no other text reads; instance-fields.ts).
  // The fragment stage reads the hook's inputs when it has a surface or a light hook.
  const fragment = def.surface || def.light;
  const varied = fragment && (attributes || instance);
  if (def.vertex || varied) {
    const params = def.params.length > 0 ? ', hookParamsOf(f.inst.material, frame.counts.w)' : '';
    const fields = instance ? ', hookInstanceAt(f.inst.transform, u32(frame.shadowAtlas.z))' : '';
    const apply = def.vertex ? `let hooked = hookVertexApply(local, n, t, v.uv, hookUserOf(f.inst)${params}${attributes ? ', hookAttributesOf(ha)' : ''}${fields});\n  ` : '';
    const finish = `finishVertex(f, ${def.vertex ? 'hooked.position, hooked.normal, hooked.tangent' : 'local, n, t'}, select(-1.0, 1.0, v.position.w > 0.5), v.uv)`;
    const writes = [
      ...(fragment ? def.attributes.map((_, k) => `  o.hookAttr${k} = ha.a${k};`) : []),
      ...(fragment ? Array.from({ length: def.instanceBlocks }, (_, k) => `  o.hookInst${k} = hookInstanceBlock(f.inst.transform, u32(frame.shadowAtlas.z), ${k}u);`) : []),
    ];
    const body = varied ? `${apply}var o = ${finish};\n${writes.join('\n')}\n  return o;` : `${apply}return ${finish};`;
    text = replaceAll(text, FORWARD_VERTEX_ANCHOR, body, 2, 'the forward vertex entry points');
  }
  if (attributes) {
    text = withAttributeInputs(text, FORWARD_STATIC_ENTRY, 'vs_static');
    text = withAttributeInputs(text, FORWARD_SKINNED_ENTRY, 'vs_skinned');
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
  if (def.surface) text = replaceAll(text, FORWARD_SURFACE_ANCHOR, 'let s = hookSurfaceApply(in, sampleSurface(in, front));', 3, 'the forward fragment entry points');
  if (def.light) text = withLightHook(text);
  return text + hookText(def, 'frame.time.x', true);
}

/**
 * The shadow depth module (shaders/shadow.wgsl.ts shadowDepthWgsl) with a vertex hook composed, for the casters of
 * hooked materials: the vertex entry points decode the normal frame as the forward ones do and hand it to the hook,
 * and the view's uniform carries the frame's time and the material stride (shadow-views.ts writes them after viewProj
 * when a scene has such casters), with which a hook with parameters reads its material's block in the vertex stage.
 * A surface hook does not reach the depth pass yet: a mask caster's alpha test reads the material's alpha.
 */
export function hookDepthWgsl(module: string, def: HookDef): string {
  if (!def.vertex) return module;
  // x the frame's time, y the material stride N, z the instance fields' stride (shadow-views.ts writes them after viewProj).
  let text = replaceAll(module, DEPTH_VIEW_ANCHOR, 'struct ShadowView {\n  viewProj: mat4x4f,\n  hook: vec4f,\n}', 1, 'the shadow view');
  const params = (def.params.length > 0 ? ', hookParamsOf(f.inst.material, u32(shadowView.hook.y))' : '')
    + (def.attributes.length > 0 ? ', hookAttributesOf(ha)' : '')
    + (def.instance.length > 0 ? ', hookInstanceAt(f.inst.transform, u32(shadowView.hook.z))' : '');
  if (def.attributes.length > 0) {
    text = withAttributeInputs(text, DEPTH_STATIC_ENTRY, 'vs_depth_static');
    text = withAttributeInputs(text, DEPTH_SKINNED_ENTRY, 'vs_depth_skinned');
  }
  text = replaceAll(text, DEPTH_STATIC_ANCHOR, `let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  let hooked = hookVertexApply(local, hookOctDecode(v.normalTangent.xy), hookOctDecode(v.normalTangent.zw), v.uv, hookUserOf(f.inst)${params});
  return depthVertex(f, hooked.position, v.uv);`, 1, 'vs_depth_static');
  text = replaceAll(text, DEPTH_SKINNED_ANCHOR, `let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  let hooked = hookVertexApply(vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), hookOctDecode(v.normalTangent.xy) * s3, hookOctDecode(v.normalTangent.zw) * s3, v.uv, hookUserOf(f.inst)${params});
  return depthVertex(f, hooked.position, v.uv);`, 1, 'vs_depth_skinned');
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
