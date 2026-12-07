// Portable shader hooks (RFC 20 rung 1, ARCHITECTURE §20): a hook is WGSL a scene registers (SceneOptions.hooks) and
// its materials name (MaterialDesc.hook). Decision 5 makes a hook a template over the engine's own materials: a hooked
// material keeps lighting, shadows, instancing and batching, and its pipelines are the engine's forward and depth
// ones with the hook's functions composed in, numbered in the custom range of §20 (forward-variants.ts customIndex).
//
// A hook's WGSL declares either or both of
//   fn vertex(v: VertexHookIn) -> VertexHookOut      model space after skinning: move the position, turn the frame
//   fn surface(s: SurfaceHookIn) -> SurfaceHookIn    the surface before lighting (and before a mask's alpha test)
// with any helpers. HOOK_ENVIRONMENT declares their structs. The source keeps to the portable subset
// (wgsl-subset.ts), so the WebGL 2 renderer can run it translated (gl/wgsl-glsl.ts); a WGSL compile of it on the
// device (checkHookCompiles) reports what WebGPU refuses besides, at the hook's own lines.
//
// This module holds no WGSL of the engine's: forward-pipelines.ts and shadow-pipelines.ts hand it their module text,
// and it composes the hook at fixed anchors in that text (each must occur as often as expected, or composing throws,
// so a change to the forward or depth shader cannot drop a hook silently).

import { fail } from '../core/assert.ts';
import { checkHook, sameType, typeName, type FnDecl, type HookModule, type WType } from './wgsl-subset.ts';

/** The structs a hook's functions take and return. */
export const HOOK_ENVIRONMENT: string = /* wgsl */ `
struct VertexHookIn { position: vec3f, normal: vec3f, tangent: vec3f, uv: vec2f, time: f32, user: vec3f }
struct VertexHookOut { position: vec3f, normal: vec3f, tangent: vec3f }
struct SurfaceHookIn { base: vec3f, alpha: f32, normal: vec3f, roughness: f32, metallic: f32, occlusion: f32, emissive: vec3f, world: vec3f, uv: vec2f, time: f32, user: vec3f }
`;

export interface HookDesc {
  /** Unique in the engine: materials name it (MaterialDesc.hook). */
  readonly name: string;
  /** WGSL declaring `fn vertex` and/or `fn surface`, and their helpers. */
  readonly wgsl: string;
  /**
   * How far the vertex hook moves a vertex from where the mesh puts it, in the mesh's units at scale 1: the engine
   * pads culling bounds by it. Required with a vertex hook.
   */
  readonly maxDisplacement?: number;
  /** Whether hooked meshes cast shadows, deformed as drawn (default false, RFC 19). */
  readonly castShadows?: boolean;
}

/** A registered hook. */
export interface HookDef {
  /** 1, 2, …: the id custom variants carry (0: no hook). */
  readonly id: number;
  readonly name: string;
  readonly wgsl: string;
  readonly vertex: boolean;
  readonly surface: boolean;
  readonly maxDisplacement: number;
  readonly castShadows: boolean;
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
const ENV_STRUCTS = ['VertexHookIn', 'VertexHookOut', 'SurfaceHookIn'];
/** Names the composition adds to the engine's modules; a hook may not declare them. */
const COMPOSED_NAMES = ['hookVertexApply', 'hookSurfaceApply', 'hookOctDecode', 'hookUserOf', 'hookUser', ...ENV_STRUCTS];

/**
 * Checks a hook's description and source and returns its definition, not yet registered. `engineNames`: the names
 * the engine's modules declare at module scope (engineModuleNames), which the hook's own may not take.
 */
export function checkHookDesc(d: HookDesc, engineNames: ReadonlySet<string>): Omit<HookDef, 'id'> {
  if (d === null || typeof d !== 'object') fail('hooks: expected { name, wgsl, maxDisplacement?, castShadows? }');
  if (typeof d.name !== 'string' || !NAME.test(d.name)) fail(`hooks: name ${String(d.name)} is not a letter followed by up to 63 letters, digits, _ or -`);
  if (typeof d.wgsl !== 'string') fail(`hook ${d.name}: wgsl must be a string`);
  const module = checkHook({ name: d.name, source: d.wgsl, environment: HOOK_ENVIRONMENT });
  const own = module.decls.filter((x) => !x.env);
  for (const x of own) {
    if (engineNames.has(x.name) || COMPOSED_NAMES.includes(x.name)) {
      fail(`hook ${d.name}: ${x.pos.line}:${x.pos.col}: '${x.name}' is a name of the engine's shaders; rename it`);
    }
  }
  const fn = (n: string): FnDecl | undefined => own.find((x): x is FnDecl => x.kind === 'fn' && x.name === n);
  const vertex = fn('vertex'), surface = fn('surface');
  if (vertex === undefined && surface === undefined) fail(`hook ${d.name}: declares neither fn vertex nor fn surface`);
  const struct = (n: string): WType => (module.decls.find((x) => x.kind === 'struct' && x.name === n) as { type: WType }).type;
  const signature = (f: FnDecl, arg: string, ret: string): void => {
    if (f.params.length !== 1 || !sameType(f.params[0].type, struct(arg)) || !sameType(f.ret, struct(ret))) {
      fail(`hook ${d.name}: ${f.pos.line}:${f.pos.col}: ${f.name} must be fn ${f.name}(${f.name === 'vertex' ? 'v' : 's'}: ${arg}) -> ${ret}, not (${f.params.map((p) => typeName(p.type)).join(', ')}) -> ${typeName(f.ret)}`);
    }
  };
  if (vertex !== undefined) signature(vertex, 'VertexHookIn', 'VertexHookOut');
  if (surface !== undefined) signature(surface, 'SurfaceHookIn', 'SurfaceHookIn');
  let maxDisplacement = 0;
  if (vertex !== undefined) {
    if (!(typeof d.maxDisplacement === 'number' && Number.isFinite(d.maxDisplacement) && d.maxDisplacement >= 0)) {
      fail(`hook ${d.name}: a vertex hook needs maxDisplacement, how far it moves a vertex (a finite number ≥ 0), not ${String(d.maxDisplacement)}`);
    }
    maxDisplacement = d.maxDisplacement;
  } else if (d.maxDisplacement !== undefined) fail(`hook ${d.name}: maxDisplacement belongs to a vertex hook`);
  if (d.castShadows !== undefined && typeof d.castShadows !== 'boolean') fail(`hook ${d.name}: castShadows must be a boolean`);
  return { name: d.name, wgsl: d.wgsl, vertex: vertex !== undefined, surface: surface !== undefined, maxDisplacement, castShadows: d.castShadows === true, module };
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
      if (known.wgsl !== checked.wgsl || known.maxDisplacement !== checked.maxDisplacement || known.castShadows !== checked.castShadows) {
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
export async function checkHookCompiles(device: GPUDevice, def: Pick<HookDef, 'name' | 'wgsl'>): Promise<void> {
  const envLines = HOOK_ENVIRONMENT.split('\n').length - 1;
  const module = device.createShaderModule({ label: `hook ${def.name}`, code: `${HOOK_ENVIRONMENT}${def.wgsl}` });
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
    for (const m of t.matchAll(/^\s*(?:fn|struct|const|override|alias|var(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/gm)) out.add(m[1]);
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

function replaceAll(text: string, anchor: string, by: string, expected: number, what: string): string {
  const n = text.split(anchor).length - 1;
  if (n !== expected) fail(`hooks: ${what}: the engine's shader has the anchor ${n} times, not ${expected}; hooks.ts and the shader disagree`);
  return text.split(anchor).join(by);
}

/** The hook's source with its environment, and the functions that call it from the engine's code. */
function hookText(def: HookDef, time: string, surfaceApply: boolean): string {
  let text = `\n// ---- hook ${def.name}\n${HOOK_ENVIRONMENT}${def.wgsl}\n
// The instance's user values (instance-layout.ts I_USER: pad0–pad2, an f32's bits each).
fn hookUserOf(inst: Instance) -> vec3f {
  return vec3f(bitcast<f32>(inst.pad0), bitcast<f32>(inst.pad1), bitcast<f32>(inst.pad2));
}
`;
  if (def.vertex) {
    text += `
fn hookVertexApply(local: vec3f, n: vec3f, t: vec3f, uv: vec4f, user: vec3f) -> VertexHookOut {
  return vertex(VertexHookIn(local, n, t, uv.xy, ${time}, user));
}
`;
  }
  if (def.surface && surfaceApply) {
    // The hook's results replace the surface's; roughness and metallic are kept in range as sampleSurface keeps them.
    text += `
fn hookSurfaceApply(in: VsOut, s0: Surface) -> Surface {
  let h = surface(SurfaceHookIn(s0.base, s0.alpha, s0.n, s0.roughness, s0.metallic, s0.occlusion, s0.emissive, in.world, in.uv.xy, ${time}, in.hookUser));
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
  return text;
}

/**
 * A forward module (shaders/forward.wgsl.ts forwardModuleWgsl of a word's module features) with the hook composed:
 * the vertex hook between skinning and finishVertex in vs_static and vs_skinned, the surface hook right after
 * sampleSurface in each fragment entry point (before a mask's test or a blend's premultiply).
 */
export function hookForwardWgsl(module: string, def: HookDef): string {
  let text = module;
  if (def.vertex) {
    text = replaceAll(text, FORWARD_VERTEX_ANCHOR, `let hooked = hookVertexApply(local, n, t, v.uv, hookUserOf(f.inst));
  return finishVertex(f, hooked.position, hooked.normal, hooked.tangent, select(-1.0, 1.0, v.position.w > 0.5), v.uv);`, 2, 'the forward vertex entry points');
  }
  if (def.surface) {
    // The user values reach the fragment stage as a flat varying of their own (location 8: the engine's take 0–7).
    text = replaceAll(text, FORWARD_VARYING_ANCHOR, `${FORWARD_VARYING_ANCHOR}\n  @location(8) @interpolate(flat) hookUser: vec3f,`, 1, 'the forward varyings');
    text = replaceAll(text, FORWARD_IDS_ANCHOR, `${FORWARD_IDS_ANCHOR}\n  o.hookUser = hookUserOf(inst);`, 1, 'finishVertex');
    text = replaceAll(text, FORWARD_SURFACE_ANCHOR, 'let s = hookSurfaceApply(in, sampleSurface(in, front));', 3, 'the forward fragment entry points');
  }
  return text + hookText(def, 'frame.time.x', true);
}

/**
 * The shadow depth module (shaders/shadow.wgsl.ts shadowDepthWgsl) with a vertex hook composed, for the casters of
 * hooked materials: the vertex entry points decode the normal frame as the forward ones do and hand it to the hook,
 * and the view's uniform carries the frame's time (shadow-maps.ts writes it after viewProj when a scene has such
 * casters). A surface hook does not reach the depth pass yet: a mask caster's alpha test reads the material's alpha.
 */
export function hookDepthWgsl(module: string, def: HookDef): string {
  if (!def.vertex) return module;
  let text = replaceAll(module, DEPTH_VIEW_ANCHOR, 'struct ShadowView {\n  viewProj: mat4x4f,\n  time: vec4f,\n}', 1, 'the shadow view');
  text = replaceAll(text, DEPTH_STATIC_ANCHOR, `let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  let hooked = hookVertexApply(local, hookOctDecode(v.normalTangent.xy), hookOctDecode(v.normalTangent.zw), v.uv, hookUserOf(f.inst));
  return depthVertex(f, hooked.position, v.uv);`, 1, 'vs_depth_static');
  text = replaceAll(text, DEPTH_SKINNED_ANCHOR, `let s3 = mat3x3f(s.r0.xyz, s.r1.xyz, s.r2.xyz);
  let hooked = hookVertexApply(vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)), hookOctDecode(v.normalTangent.xy) * s3, hookOctDecode(v.normalTangent.zw) * s3, v.uv, hookUserOf(f.inst));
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
  return text + hookText(def, 'shadowView.time.x', false);
}
