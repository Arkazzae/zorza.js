// The vertex streams of hooks that read mesh vertex attributes (RFC 20 rung 1; hooks.ts HookDesc.attributes,
// MeshDesc.attributes). A hook's stream holds, for every vertex of a layout's arena buffer, the attributes it reads in
// its declaration order (HookDef.attributeStride bytes a vertex), so the draw's base vertex finds a mesh's values as it
// finds its vertices: the stream is bound beside the layout's vertex buffer (hooks.ts HOOK_STREAM_SLOT) by the hook's
// pipelines, forward and depth, and the pipeline stays a function of (hook, word). A vertex of a mesh without the
// attributes holds zeros, and such a mesh is refused where a material with the hook is put on it (hookMeshProblem):
// at createScene, spawn and setMaterial, through the rows table. Only a layout one of whose uploaded meshes has every
// attribute gets a stream, and a scene without such hooks none.

import { fail } from '../core/assert.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { ResolvedContent, ResolvedMaterial } from './content-defaults.ts';
import type { EditHooks } from './backend.ts';
import type { FogSpace } from './fog.ts';
import { isShaderDef } from './hook-core.ts';
import type { HookDef } from './hooks.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';
import type { MaterialSet } from './materials.ts';
import type { MeshArena } from './meshes.ts';
import type { ShadowViews } from './shadow-views.ts';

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
 * Refuses a hooked material on geometry a hook cannot take yet (morph targets, a secondary UV set), or
 * on a mesh without the vertex attributes its hook reads (hook-streams.ts hookMeshProblem).
 */
export function checkHookedGeometry(
  content: ResolvedContent, hookOf: Uint8Array, twins: ArrayLike<number>, hooks: readonly (HookDef | null)[], fields: InstanceFieldLayout | null,
): void {
  for (const id of new Set(hookOf)) if (id !== 0) checkHookFields(hooks[id]!, fields);
  const check = (mesh: number, material: number, where: string): void => {
    if (material < 0 || material >= hookOf.length || hookOf[material] === 0) return;
    const m = content.meshes[mesh];
    const why = hookGeometry(m) ?? (twins[mesh] && content.materials[material].shader !== undefined ? 'per-axis scale on a custom material shader' : null);
    if (why !== null) fail(`${where}: material ${material} (${content.materials[material].name}) has a hook, which cannot draw a mesh with ${why} yet`);
    const missing = hookMeshProblem(m, hooks[hookOf[material]]!);
    if (missing !== null) fail(`${where}: material ${material} (${content.materials[material].name}): ${missing}`);
  };
  for (const [i, m] of content.meshes.entries()) for (const sm of m.submeshes) check(i, sm.material, `mesh ${i} (${m.name})`);
  for (const [i, s] of content.statics.entries()) for (const k of s.materials?.keys() ?? []) check(s.mesh, s.materials![k], `static ${i}`);
}

/** The geometry of `mesh` that no hook can draw yet, for a message, or null. */
function hookGeometry(mesh: MeshDesc): string | null {
  return mesh.morph !== undefined ? 'morph targets' : mesh.secondaryUv !== undefined ? 'a secondary UV set' : null;
}

/** Refuses material `material` (its hook `def`) on a mesh or static an edit adds, as checkHookedGeometry refuses a scene's. */
export function checkHookedPlacement(mesh: MeshDesc, def: Pick<HookDef, 'name' | 'attributes' | 'unjitter'>, where: string, material: number, name: string): void {
  // The engine's unjitter hook leaves the plain variant on geometry it cannot take (view-unjitter.ts).
  const why = def.unjitter ? null : hookGeometry(mesh), missing = why === null ? hookMeshProblem(mesh, def) : null;
  if (why !== null) fail(`${where}: material ${material} (${name}) has a hook, which cannot draw a mesh with ${why} yet`);
  if (missing !== null) fail(`${where}: material ${material} (${name}): ${missing}`);
}

/**
 * Each backend counts its stock fragment samplers for a material (`stock`). Only hooks that add textures are checked.
 * `materials`: the scene's, or an edit's, whose first is the scene's material `first`; `hookOf` holds the hook of each.
 */
export function checkHookTextureBudget(
  materials: readonly ResolvedMaterial[], hookOf: ArrayLike<number>, hooks: readonly (HookDef | null)[], limit: number, stock: (m: ResolvedMaterial) => number,
  first = 0,
): void {
  for (const [i, m] of materials.entries()) {
    const def = hookOf[i] === 0 ? null : hooks[hookOf[i]]!;
    if (def === null || def.textures.length === 0) continue;
    const engine = stock(m);
    if (engine + def.textures.length > limit) {
      fail(`material ${first + i} (${m.name}): hook '${def.name}' samples ${def.textures.length} textures where the engine's shaders already sample ${engine} in the fragment stage, of the ${limit} this device allows`);
    }
  }
}

/**
 * The arena holds undeformed geometry. The same mesh may be drawn with many different materials. `hooks`: those the
 * scene's materials name, or all of an editable scene's, whose edits may add a material naming any of them.
 */
export function bindHookBounds(set: MaterialSet, hooks: readonly HookDef[]): void {
  if (!hooks.some(h => h.maxDisplacement > 0)) return;
  const byId = [0];
  let max = 0;
  for (const h of hooks) {
    byId[h.id] = h.maxDisplacement;
    max = Math.max(max, h.maxDisplacement);
  }
  set.hookBounds = { byId, max };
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
  set: MaterialSet, shadows: Pick<ShadowViews, 'animated' | 'cacheEnabled' | 'materialStride' | 'fieldStride' | 'staticValid'>,
  materials: Iterable<ResolvedMaterial | undefined>, hooks: ReadonlyMap<string, Pick<HookDef, 'vertex' | 'castShadows'>>, fieldStride: number,
): void {
  let moves = false, casts = false;
  for (const m of materials) {
    const h = m?.hook === undefined ? undefined : hooks.get(m.hook);
    if (h === undefined || !h.vertex) continue;
    moves = true;
    casts ||= h.castShadows;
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
  }
  return null;
}

/** A scene's hook streams, before upload. */
export interface HookStreamData {
  /** By hook id, for hooks with attributes: each layout's stream bytes, null for a layout without a mesh that has them. */
  readonly data: ReadonlyMap<number, readonly (Uint8Array | null)[]>;
  /** By hook id, for hooks with attributes: 1 for each geometry row whose mesh can be drawn with the hook. */
  readonly rows: ReadonlyMap<number, Uint8Array>;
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
  for (const def of hooks) {
    if (def.attributes.length === 0) continue;
    const ok = new Uint8Array(arena.geometry.count), streams: (Uint8Array | null)[] = [null, null];
    const floats = def.attributeStride / 4;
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
      const out = new Float32Array(streams[layout]!.buffer);
      const base = arena.firstVertex[m];
      for (const a of def.attributes) {
        const own = mesh.attributes!.find((x) => x.name === a.name)!;
        const view = new DataView(own.data.buffer, own.data.byteOffset, own.data.byteLength);
        for (let v = 0; v < mesh.vertexCount; v++) {
          for (let c = 0; c < a.width; c++) out[(base + v) * floats + a.offset + c] = view.getFloat32((v * a.width + c) * 4, true);
        }
      }
    }
    data.set(def.id, streams);
    rows.set(def.id, ok);
  }
  return { data, rows };
}
