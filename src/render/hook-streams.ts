// The vertex streams of hooks that read mesh vertex attributes (RFC 20 rung 1; hooks.ts HookDesc.attributes,
// MeshDesc.attributes). A hook's stream holds, for every vertex of a layout's arena buffer, the attributes it reads in
// its declaration order and formats (HookDef.attributeStride bytes a vertex; hooks that read the same ones share it),
// so the draw's base vertex finds a mesh's values as it finds its vertices: the stream is bound beside the layout's
// vertex buffer (hooks.ts HOOK_STREAM_SLOT) by the hook's pipelines, forward and depth, and the pipeline stays a
// function of (hook, word). A vertex of a mesh without the attributes holds zeros, and such a mesh is refused where a
// material with the hook is put on it (hookMeshProblem): at createScene, spawn and setMaterial, through the rows table.
// Only a layout one of whose uploaded meshes has every attribute gets a stream, and a scene without such hooks none.

import { attributeElementBytes, attributeFormatProblem, dataFormat, readAttributeValue, writeAttributeValue } from '../core/attribute-format.ts';
import { fail } from '../core/assert.ts';
import type { MaterialDesc, MeshDesc } from '../scene-contract/content-types.ts';
import type { ResolvedContent, ResolvedMaterial } from './content-defaults.ts';
import type { EditHooks } from './backend.ts';
import type { BindingDef } from './bindings.ts';
import type { HookDrawStreams } from './draw-list.ts';
import type { FogSpace } from './fog.ts';
import { isShaderDef } from './hook-core.ts';
import type { HookDef } from './hooks.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';
import { fragmentTextures } from './material-options.ts';
import { FEATURE_CLEARCOAT, FEATURE_SPECULAR, FEATURE_VOLUME_FADE, hasGlass, materialFeatures, type MaterialHook, type MaterialSet } from './materials.ts';
import type { MeshArena } from './meshes.ts';
import type { ShadowViews } from './shadow-views.ts';
import { carried, type AttributeMerge } from './static-merge.ts';
import { checkTypedRefs } from './typed-textures.ts';

/** Refuses a hook whose instance fields are not the first fields of the scene's layout. */
export function checkHookFields(def: Pick<HookDef, 'name' | 'instance'>, layout: InstanceFieldLayout | null): void {
  if (def.instance.length === 0) return;
  const want = def.instance.map((f) => `${f.name}: ${f.type}`).join(', ');
  if (layout === null) fail(`hook ${def.name} reads instance fields (${want}), but the scene declares none (SceneOptions.instanceFields)`);
  const ok = def.instance.every((f, i) => i < layout.fields.length && layout.fields[i].name === f.name && layout.fields[i].type === f.type);
  if (!ok) {
    fail(`hook ${def.name} reads instance fields (${want}), which must be the first fields of the scene's, in its order (${layout.fields.map((f) => `${f.name}: ${f.type}`).join(', ')})`);
  }
}

/**
 * Refuses a hooked material on geometry a hook cannot take yet (morph targets, a second UV set it reads), or
 * on a mesh without the vertex attributes its hook reads (hook-streams.ts hookMeshProblem).
 */
export function checkHookedGeometry(
  content: ResolvedContent, hookOf: Uint8Array, twins: ArrayLike<number>, hooks: readonly (HookDef | null)[], fields: InstanceFieldLayout | null,
): void {
  for (const id of new Set(hookOf)) if (id !== 0) checkHookFields(hooks[id]!, fields);
  // Which textures the hooks' materials give, 2D or typed (typed-textures.ts).
  checkTypedRefs(content.textures, content.materials, (i) => hooks[hookOf[i]] ?? null);
  const check = (mesh: number, material: number, where: string): void => {
    if (material < 0 || material >= hookOf.length || hookOf[material] === 0) return;
    const m = content.meshes[mesh];
    const why = hookGeometry(m, !!content.materials[material].secondaryUv?.length) ?? (twins[mesh] && content.materials[material].shader !== undefined ? 'per-axis scale on a custom material shader' : null);
    if (why !== null) fail(`${where}: material ${material} (${content.materials[material].name}) has a hook, which cannot draw a mesh with ${why} yet`);
    const missing = hookMeshProblem(m, hooks[hookOf[material]]!);
    if (missing !== null) fail(`${where}: material ${material} (${content.materials[material].name}): ${missing}`);
  };
  for (const [i, m] of content.meshes.entries()) for (const sm of m.submeshes) check(i, sm.material, `mesh ${i} (${m.name})`);
  for (const [i, s] of content.statics.entries()) for (const k of s.materials?.keys() ?? []) check(s.mesh, s.materials![k], `static ${i}`);
}

// A second UV set an edit cannot bring. A glTF model packed again brings its mesh one for an occlusion map on TEXCOORD_1,
// which an edit then refuses, though the game that draws it never showed that map.

/** The statics that may put another material on a mesh's submeshes. */
type Placements = readonly { readonly mesh: number; readonly materials?: ArrayLike<number> }[];

/** The materials on mesh `index`: its submeshes' and what its statics put on them. */
const materialsOn = (mesh: MeshDesc, index: number, statics: Placements): number[] =>
  [...mesh.submeshes.map((s) => s.material as number), ...statics.flatMap((s) => (s.mesh === index ? Array.from(s.materials ?? []) : []))];

/** The maps on the second set that a scene can draw without. */
const spare = (slot: string): boolean => slot === 'occlusion' || slot === 'bump';

/** Whether `m` reads the set for a map that only the set can give: every map but the spare ones. */
const needsSet = (m: MaterialDesc | undefined): boolean => !!m?.secondaryUv?.some((slot) => !spare(slot));

const withoutSet = <M extends MeshDesc>({ secondaryUv: _, ...mesh }: M): M => mesh as unknown as M;

/** `m`, which reads the set for spare maps alone, without them. */
const withoutSpare = <M extends MaterialDesc>(m: M): M =>
  ({ ...m, ...Object.fromEntries(m.secondaryUv!.map((slot) => [slot, undefined])), secondaryUv: undefined });

/**
 * Takes the second set from what a scene edit adds, at its commit, in place. An edit adds no mesh with one, so an added
 * mesh loses it unless a material on it needs it: one that reads another map from it, or one of an earlier edit or of
 * createScene that reads any. An added material that read it for occlusion or bump alone is drawn without them, as a
 * streamed level is (stream-edits.ts). A mesh that keeps its set is refused by the edit's prepare, by name.
 */
export function settleSecondUv(
  meshes: Map<number, MeshDesc>, added: Map<number, MaterialDesc>, statics: Placements,
  materialAt: (i: number) => MaterialDesc | undefined,
): void {
  const spareOnly = (i: number): boolean => !!added.get(i)?.secondaryUv?.length && !needsSet(added.get(i));
  // A material createScene drew without its spare maps is still described with them.
  const reads = (m: MaterialDesc | undefined): boolean =>
    needsSet(m) || (!!m?.secondaryUv?.length && !(m.unlit !== true && (m.hook !== undefined || m.shader !== undefined || !!m.impostor || hasGlass(m))));
  const lost = new Set<number>();
  for (const [k, mesh] of meshes) {
    if (mesh.secondaryUv === undefined) continue;
    const on = materialsOn(mesh, k, statics);
    if (on.some((i) => !spareOnly(i) && reads(materialAt(i)))) continue;
    meshes.set(k, withoutSet(mesh));
    for (const i of on) if (spareOnly(i)) lost.add(i);
  }
  for (const i of lost) {
    const m = added.get(i)!;
    // development only {
    console.warn(`[zorza] scene edit: material '${m.name}' is drawn without its ${m.secondaryUv!.join(' and ')} map, which reads TEXCOORD_1, as an edit adds no mesh with a second UV set; put the map on TEXCOORD_0, or give the model to createScene`);
    // } development only
    added.set(i, withoutSpare(m));
  }
}

/**
 * The geometry of `mesh` that no hook can draw yet, for a message, or null. A second UV set is one only for a material
 * that reads it (`reads`): a hook's program does not, and a hooked draw leaves the set unbound.
 */
function hookGeometry(mesh: MeshDesc, reads: boolean): string | null {
  return mesh.morph !== undefined ? 'morph targets' : mesh.secondaryUv !== undefined && reads ? 'a secondary UV set' : null;
}

/** Refuses material `material` (its hook `def`) on a mesh or static an edit adds, as checkHookedGeometry refuses a scene's. */
export function checkHookedPlacement(mesh: MeshDesc, def: Pick<HookDef, 'name' | 'attributes' | 'unjitter'>, where: string, material: number, name: string, reads: boolean): void {
  // The engine's unjitter hook leaves the plain variant on geometry it cannot take (view-unjitter.ts).
  const why = def.unjitter ? null : hookGeometry(mesh, reads), missing = why === null ? hookMeshProblem(mesh, def) : null;
  if (why !== null) fail(`${where}: material ${material} (${name}) has a hook, which cannot draw a mesh with ${why} yet`);
  if (missing !== null) fail(`${where}: material ${material} (${name}): ${missing}`);
}

// development only {
/** The hooks already warned about. */
const warned = new WeakSet<HookDef>();

/**
 * Warns once for each hook that moves vertices and says nothing of shadows, when a material that could cast one names
 * it, at createScene or in an edit: its meshes cast none, which looks like a shadow that is broken.
 */
function warnQuietCasters(materials: readonly ResolvedMaterial[], hookOf: ArrayLike<number>, hooks: readonly (HookDef | null)[]): void {
  for (const [i, m] of materials.entries()) {
    const def = hookOf[i] === 0 ? null : hooks[hookOf[i]]!;
    if (def === null || !def.quiet || warned.has(def) || (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask')) continue;
    warned.add(def);
    console.warn(`[zorza] hook '${def.name}' moves vertices and has no castShadows, so the meshes of material ${m.name} cast no shadow; set castShadows: true (deformed shadows) or false`);
  }
}
// } development only

/**
 * Each backend counts its stock fragment samplers for a material (`stock`). Only hooks that add textures are checked.
 * `materials`: the scene's, or an edit's, whose first is the scene's material `first` (given by edits only); `hookOf`
 * holds the hook of each.
 */
export function checkHookTextureBudget(
  materials: readonly ResolvedMaterial[], hookOf: ArrayLike<number>, hooks: readonly (HookDef | null)[], limit: number, stock: (m: ResolvedMaterial) => number,
  first?: number,
): void {
  // development only {
  warnQuietCasters(materials, hookOf, hooks);
  // } development only
  for (const [i, m] of materials.entries()) {
    const def = hookOf[i] === 0 ? null : hooks[hookOf[i]]!;
    // The scene depth a hook reads is one more sampled texture.
    const own = def === null ? 0 : def.textures.length + (def.sceneDepth ? 1 : 0);
    if (def === null || own === 0) continue;
    const engine = stock(m);
    if (engine + own > limit) {
      fail(`material ${(first ?? 0) + i} (${m.name}): hook '${def.name}' samples ${own} textures where the engine's shaders already sample ${engine} in the fragment stage, of the ${limit} this device allows`);
    }
  }
}

/**
 * Says whether the scene registers a hook that reads the scene depth (an edit may add its first material later), and
 * marks in `readers` every material whose statics need the dynamic set, including thin shadow casters. Such a
 * static takes one positive scale: the dynamic set's stretched twins are planned before the hooks load.
 */
export function markSceneDepth(
  hooks: ReadonlyMap<string, HookDef>, content: {
    readonly materials: readonly { readonly hook?: string }[];
    readonly meshes: readonly { readonly submeshes: readonly { readonly material: number }[] }[];
    readonly statics: readonly { readonly mesh: number; readonly scale?: unknown; readonly materials?: readonly number[] }[];
  }, readers: Uint8Array | null,
): boolean {
  const depth = [...hooks.values()].some(h => h.sceneDepth);
  if (!depth && ![...hooks.values()].some(h => h.shadowOpacity)) return false;
  const reads = content.materials.map(m => m.hook !== undefined ? hooks.get(m.hook) : undefined);
  content.statics.forEach((s, i) => {
    const uniform = typeof s.scale === 'number' && s.scale > 0;
    if (!uniform) for (const [k, sm] of content.meshes[s.mesh].submeshes.entries()) {
      const hook = reads[s.materials?.[k] ?? sm.material];
      if (hook?.shadowOpacity) fail(`static ${i} has a per-axis or negative scale, which shadowOpacity does not take yet`);
      if (hook?.sceneDepth) fail(`static ${i} has a per-axis or negative scale, which a material whose hook calls sceneDepthAt does not take yet`);
    }
  });
  reads.forEach((h, i) => { if ((h?.sceneDepth || h?.shadowOpacity) && readers !== null) readers[i] ||= 3; });
  return depth;
}

/** Material `m` with the textures its hook takes from the scene filled in; its own hookTextures may not give them. */
export function fillSharedTextures<M extends { readonly name?: string; readonly hook?: string; readonly hookTextures?: Readonly<Record<string, number>> }>(
  hooks: ReadonlyMap<string, Pick<HookDef, 'name' | 'sharedTextures'>>, m: M,
): M {
  const def = m.hook === undefined ? undefined : hooks.get(m.hook);
  if (def?.sharedTextures === undefined) return m;
  for (const name of Object.keys(def.sharedTextures)) {
    if (m.hookTextures?.[name] !== undefined) {
      fail(`material (${m.name}): hook '${def.name}' takes texture '${name}' from SceneOptions.hookShared, so hookTextures may not give it`);
    }
  }
  return { ...m, hookTextures: { ...m.hookTextures, ...def.sharedTextures } };
}

/**
 * SceneOptions.hookShared for one scene: checks it against the scene's hooks and textures, and returns the scene's
 * copies of the hooks that take a shared texture or a value, with the content's materials filled. Without either, both
 * as given.
 */
export function shareHooks<C extends { readonly materials?: readonly { readonly hook?: string }[]; readonly textures?: readonly unknown[] }>(
  hooks: Map<string, HookDef>, content: C, shared: unknown,
): { hooks: Map<string, HookDef>; content: C } {
  if (shared !== undefined && (shared === null || typeof shared !== 'object')) fail('hookShared: expected { textures: { name: index }, values: { name: value } }');
  const all = [...hooks.values()];
  const object = <T>(key: 'textures' | 'values'): [string, T][] => {
    const given = (shared as Partial<Record<typeof key, unknown>> | undefined)?.[key] ?? {};
    if (typeof given !== 'object' || given === null || Array.isArray(given)) fail(`hookShared: ${key} must be an object by name`);
    return Object.entries(given as Record<string, T>);
  };
  const entries = object<number>('textures'), values = object<number | ArrayLike<number>>('values'), count = content.textures?.length ?? 0;
  for (const [name, index] of entries) {
    if (!all.some(h => h.textures.includes(name))) fail(`hookShared: no hook of the scene declares a texture '${name}'`);
    if (!(Number.isInteger(index) && index >= 0 && index < count)) fail(`hookShared: texture ${name}: ${String(index)} is not a texture of the scene (${count})`);
  }
  for (const [name] of values) {
    if (!all.some(h => h.shared?.some(p => p.name === name))) fail(`hookShared.values: no hook of the scene declares a shared value '${name}'`);
  }
  // development only {
  const unset = new Set(all.flatMap(h => h.shared?.map(p => p.name) ?? []).filter(n => !values.some(([name]) => name === n)));
  if (unset.size > 0) console.warn(`[zorza] shared values nobody gave are 0: ${[...unset].join(', ')} (SceneOptions.hookShared.values)`);
  // } development only
  if (entries.length === 0 && values.length === 0) return { hooks, content };
  const out = new Map(hooks);
  for (const [key, h] of hooks) {
    const own = entries.filter(([name]) => h.textures.includes(name)), start = values.filter(([name]) => h.shared?.some(p => p.name === name));
    if (own.length === 0 && start.length === 0) continue;
    out.set(key, { ...h, ...(own.length > 0 ? { sharedTextures: Object.fromEntries(own) } : {}), ...(start.length > 0 ? { sharedStart: Object.fromEntries(start) } : {}) });
  }
  return { hooks: out, content: content.materials === undefined ? content : { ...content, materials: content.materials.map(m => fillSharedTextures(out, m)) } };
}

/**
 * Whether a blended item drawn this frame reads the scene depth. `stride` and `field` are the draw list's layout
 * (draw-list.ts), passed in so that this module keeps out of it; `reads` answers for a variant.
 */
export function drawsReadDepth(
  dyn: { readonly list: { readonly data: ArrayLike<number>; readonly count: number }; readonly opaqueEnd: number },
  stride: number, field: number, reads: (variant: number) => boolean,
): boolean {
  const d = dyn.list.data;
  for (let i = dyn.opaqueEnd; i < dyn.list.count; i++) if (reads(d[i * stride + field])) return true;
  return false;
}

/**
 * The arena holds undeformed geometry. The same mesh may be drawn with many different materials. `hooks`: those the
 * scene's materials name, or all of an editable scene's, whose edits may add a material naming any of them.
 */
function bindHookBounds(set: MaterialSet, hooks: readonly HookDef[]): void {
  if (!hooks.some(h => h.maxDisplacement > 0)) return;
  const byId = [0];
  let max = 0;
  for (const h of hooks) {
    byId[h.id] = h.maxDisplacement;
    max = Math.max(max, h.maxDisplacement);
  }
  set.hookBounds = { byId, max };
}

/** Calls `add` for each of `hooks` that a material names and whose shadow follows it: `stretched` where it draws on stretch rows. */
export function hookedCasters(
  hooks: Iterable<HookDef>, hookOf: Uint8Array, stretchMaterials: Uint8Array | undefined, stretched: boolean, add: (def: HookDef, stretched: boolean) => void,
): void {
  for (const h of hooks) {
    if (h.castShadows && hookOf.includes(h.id)) add(h, stretchMaterials ? stretchMaterials.some((bits, i) => bits !== 0 && hookOf[i] === h.id) : stretched);
  }
}

/**
 * The textures WebGPU's own fragment text samples for a material, of the groups `frame`, `material`, `specular` and
 * `coat` (bindings.ts), for checkHookTextureBudget; `volumeFade`: the scene's text samples a volumetric fade's two.
 */
export function gpuStockTextures(
  frame: readonly BindingDef[], material: readonly BindingDef[], specular: readonly BindingDef[], coat: readonly BindingDef[],
  fog: FogSpace | null, glassFallback: boolean, volumeFade: boolean,
): (m: ResolvedMaterial) => number {
  return m => {
    const word = materialFeatures(m, fog, glassFallback);
    return fragmentTextures(frame) + fragmentTextures(material) + ((word & FEATURE_SPECULAR) !== 0 ? fragmentTextures(specular) : 0)
      + ((word & FEATURE_CLEARCOAT) !== 0 ? fragmentTextures(coat) : 0) + (volumeFade && (word & FEATURE_VOLUME_FADE) !== 0 ? 2 : 0);
  };
}

/** SceneCore.editHooks of a scene built with `hooks` (SceneOptions.hooks and its shader definitions, by name). */
export function editHooksOf(hooks: ReadonlyMap<string, HookDef>, fog: FogSpace | null, glassFallback: boolean, fields: InstanceFieldLayout | null): EditHooks {
  return { byName: new Map([...hooks].filter(([, h]) => !isShaderDef(h))), fog, glassFallback, fields };
}

/**
 * What the hooks of a scene's materials switch on, when it is built and again when an edit adds or releases materials:
 * static chunks that move (temporal antialiasing), and shadow views drawn every frame, without the static cache and
 * with the time in their uniform, while a vertex hook moves casters. `materials`: the live ones.
 */
export function bindLiveHooks(
  set: MaterialSet, shadows: Pick<ShadowViews, 'animated' | 'cacheEnabled' | 'materialStride' | 'fieldStride' | 'staticValid' | 'thin' | 'liveValid'>,
  materials: Iterable<ResolvedMaterial | undefined>, hooks: ReadonlyMap<string, Pick<MaterialHook, 'id' | 'vertex' | 'castShadows' | 'shadowOpacity'>>, fieldStride: number,
): void {
  let moves = false, casts = false;
  const thin = new Set<number>();
  for (const m of materials) {
    const h = m?.hook === undefined ? undefined : hooks.get(m.hook);
    if (h?.shadowOpacity) thin.add(h.id);
    if (h === undefined || !h.vertex) continue;
    moves = true;
    casts ||= h.castShadows;
  }
  if (thin.size || shadows.thin) {
    set.thin = shadows.thin = thin.size ? Uint8Array.from(set.hookOf!, id => Number(thin.has(id))) : undefined;
    shadows.liveValid.fill(0);
  }
  set.hasVertexHooks = moves;
  if (casts) shadows.materialStride = set.count;
  if (casts === shadows.animated) return;
  shadows.animated = casts;
  shadows.cacheEnabled = !casts;
  shadows.fieldStride = fieldStride;
  // What the cache held was drawn the other way: every view draws its static casters again.
  shadows.staticValid.fill(0);
}

/** Why `mesh` cannot be drawn with `def`'s hook (a missing attribute, or one of another size), or null when it can. */
export function hookMeshProblem(mesh: MeshDesc, def: Pick<HookDef, 'name' | 'attributes'>): string | null {
  for (const a of def.attributes) {
    const own = mesh.attributes?.find((x) => x.name === a.name);
    if (own === undefined) return `hook '${def.name}' reads vertex attribute ${a.name} (${a.type}), which mesh ${mesh.name} does not have`;
    if (own.size !== a.width) return `hook '${def.name}' reads vertex attribute ${a.name} as ${a.type}, but mesh ${mesh.name} has it with ${own.size} value${own.size === 1 ? '' : 's'} a vertex`;
    const problem = attributeFormatProblem(own.format, own.size);
    if (problem !== null) return `vertex attribute ${a.name} of mesh ${mesh.name} ${problem}`;
    const bytes = mesh.vertexCount * attributeElementBytes(own.size, own.format);
    if (own.data.byteLength < bytes) return `vertex attribute ${a.name} of mesh ${mesh.name} holds ${own.data.byteLength} bytes, fewer than the ${bytes} of its vertices`;
  }
  return null;
}

/**
 * Writes what `def` reads of `count` vertices of `mesh`, from vertex `first`, into `out` from byte `at`: each attribute
 * as the stream's format has it, from the format the mesh stores. The words are copied where the two are the same.
 */
export function writeHookVertices(out: Uint8Array, at: number, def: Pick<HookDef, 'attributes' | 'attributeStride'>, mesh: MeshDesc, first: number, count: number): void {
  const stride = def.attributeStride, to = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const a of def.attributes) {
    const own = mesh.attributes!.find((x) => x.name === a.name)!;
    const from = new DataView(own.data.buffer, own.data.byteOffset, own.data.byteLength);
    const want = dataFormat(a.format), have = own.format ?? 'float32', bytes = attributeElementBytes(a.width, have);
    for (let v = 0, o = at + a.offset * 4, i = first * bytes; v < count; v++, o += stride, i += bytes) {
      if (want === have) for (let k = 0; k < bytes; k += 4) to.setUint32(o + k, from.getUint32(i + k, true), true);
      else for (let k = 0; k < a.width; k++) writeAttributeValue(to, o, want, k, readAttributeValue(from, i, have, k));
    }
  }
}

/** How the static merge carries vertex attributes: the hooks of a merged mesh find them as on the meshes it was made of. */
export const mergeAttributes: AttributeMerge = {
  key: (mesh) => (mesh.attributes ?? []).map((a) => `${a.name}:${a.size}:${a.format ?? 'float32'}`).join(),
  join(meshes, units) {
    const first = meshes[units[0].mesh].attributes;
    if (!first?.length) return {};
    let total = 0;
    for (const u of units) total += u.verts.length;
    return {
      attributes: first.map((a, k) => {
        const bytes = attributeElementBytes(a.size, a.format), data = new Uint8Array(total * bytes);
        let at = 0;
        for (const u of units) {
          const from = meshes[u.mesh].attributes![k].data;
          for (const v of u.verts) for (let b = 0; b < bytes; b++) data[at++] = from[v * bytes + b];
        }
        return { ...a, data };
      }),
    };
  },
};

carried.m = mergeAttributes;

/** A scene's hook streams, before upload. */
export interface HookStreamData {
  /** By hook id, for hooks with attributes: each layout's stream bytes, null for a layout without a mesh that has them. */
  readonly data: ReadonlyMap<number, readonly (Uint8Array | null)[]>;
  /** By hook id, for hooks with attributes: 1 for each geometry row whose mesh can be drawn with the hook. */
  readonly rows: ReadonlyMap<number, Uint8Array>;
}

/** The vertex layouts by number (meshes.ts LAYOUT_STATIC, LAYOUT_SKINNED), for labels. */
const LAYOUT_NAMES = ['static', 'skinned'];

/** A hook's vertex streams on the device: each layout's, null for a layout without a mesh that has its attributes. */
export interface HookStream<B> {
  readonly def: HookDef;
  readonly buffers: readonly (B | null)[];
}

/**
 * What the scene's `hooks` need of its material set and its arena of `meshes`, just built: their bounds, and for those
 * that read mesh vertex attributes the rows a material with such a hook may draw (MeshArena.hookRows, which spawn and
 * setMaterial check) and their streams, each made by `make` beside the arena's vertex buffers. Only the hooks a material
 * names count, but all of them in an `editable` scene: an edit may add a material naming one that none of its own does.
 */
export function openHookStreams<B>(
  set: MaterialSet, arena: MeshArena, meshes: readonly MeshDesc[], hooks: Iterable<HookDef>, editable: boolean, make: (label: string, bytes: Uint8Array) => B,
): HookStream<B>[] {
  const drawn = [...hooks].filter(h => editable || set.hookOf!.includes(h.id)), streamed = drawn.filter(h => h.attributes.length > 0);
  bindHookBounds(set, drawn);
  if (streamed.length === 0) return [];
  const built = buildHookStreams(meshes, arena, streamed), rows: (Uint8Array | undefined)[] = [];
  arena.hookRows = rows;
  const made = new Map<readonly (Uint8Array | null)[], (B | null)[]>();
  return streamed.map(def => {
    rows[def.id] = built.rows.get(def.id);
    const data = built.data.get(def.id)!;
    let buffers = made.get(data);
    if (buffers === undefined) {
      made.set(data, buffers = data.map((bytes, layout) => bytes === null ? null : make(`hook ${def.name} stream ${LAYOUT_NAMES[layout]}`, bytes)));
    }
    return { def, buffers };
  });
}

/** openHookStreams' on WebGPU, as its draw lists take them; undefined when no hook reads an attribute. */
export function hookDrawStreams(streams: readonly HookStream<GPUBuffer>[], customHook: Uint8Array): HookDrawStreams | undefined {
  if (streams.length === 0) return undefined;
  const byHook: (readonly (GPUBuffer | null)[] | undefined)[] = [];
  const strides: number[] = [];
  for (const { def, buffers } of streams) {
    byHook[def.id] = buffers;
    strides[def.id] = def.attributeStride;
  }
  return { customHook, byHook, strides };
}

/** The streams of the scene's hooks that read attributes, from its meshes and their places in the arena. Load time. */
export function buildHookStreams(meshes: readonly MeshDesc[], arena: MeshArena, hooks: readonly HookDef[]): HookStreamData {
  const data = new Map<number, (Uint8Array | null)[]>(), rows = new Map<number, Uint8Array>();
  // Each layout's vertex count: the end of its last uploaded mesh.
  const vertices = [0, 0];
  for (let m = 0; m < meshes.length; m++) {
    if (arena.uploaded[m] === 0) continue;
    const layout = arena.geometry.layout[arena.firstGeometry[m]];
    vertices[layout] = Math.max(vertices[layout], arena.firstVertex[m] + meshes[m].vertexCount);
  }
  // Hooks that read the same attributes in the same formats and order share one stream.
  const built = new Map<string, readonly [(Uint8Array | null)[], Uint8Array]>();
  for (const def of hooks) {
    if (def.attributes.length === 0) continue;
    const key = def.attributes.map((a) => `${a.name}:${a.width}:${a.format}`).join();
    let made = built.get(key);
    if (made === undefined) {
      const ok = new Uint8Array(arena.geometry.count), streams: (Uint8Array | null)[] = [null, null];
      for (let m = 0; m < meshes.length; m++) {
        const mesh = meshes[m];
        if (arena.uploaded[m] === 0 || hookMeshProblem(mesh, def) !== null) continue;
        const first = arena.firstGeometry[m];
        const count = arena.submeshCount[m], twin = arena.twinGeometry[m];
        ok.fill(1, first, first + count);
        // The stretch and mirror rows draw these same vertices.
        if (twin >= 0) ok.fill(1, twin, twin + 2 * count);
        const layout = arena.geometry.layout[first];
        streams[layout] ??= new Uint8Array(vertices[layout] * def.attributeStride);
        writeHookVertices(streams[layout]!, arena.firstVertex[m] * def.attributeStride, def, mesh, 0, mesh.vertexCount);
      }
      built.set(key, made = [streams, ok]);
    }
    data.set(def.id, made[0]);
    rows.set(def.id, made[1]);
  }
  return { data, rows };
}
