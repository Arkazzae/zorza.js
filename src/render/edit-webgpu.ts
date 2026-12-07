// The WebGPU side of scene edits (RFC 22). prepareEdit makes, in a child scope of the scene's, what a plan adds, and
// changes nothing that draws; publishEdit installs it between frames and frees what the plan releases; discardEdit
// frees a prepared edit that will not publish. What this backend applies so far is WEBGPU_EDIT_FIELDS; prepareEdit
// refuses a plan with any other field, by name, before any GPU work (edit-apply.ts).
//
// Textures: an added texture is decoded and uploaded with its mips while frames go on (texture-upload.ts, as
// createScene does); nothing draws it until a material does, so publishing it only puts it at its index. A released
// texture is one nothing refers to any more (the edit ledger's guarantee): it is destroyed at the publish point, and
// its index stays empty (textureSize answers null).
//
// Materials: an editable scene's material set has room for more (renderer.ts EDITABLE_MATERIALS). An added material
// takes its slot within that room: prepare builds the tables of the scene's materials with it (CPU), refuses one that
// would change how the scene's other materials draw, makes a bind group only for a full key the set lacks (on the
// set's parameter buffer, with this edit's textures), and compiles the forward variants it can draw with inside the
// load mark. Publish writes its slot's blocks and entries (writeMaterialSlots) and appends the new groups; no block
// of another material moves and no bundle is recorded again. Growing the set past its room is not applied yet.

import { adoptScope, createMemory, release, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import type { EditPlan } from '../scene/edit-plan.ts';
import type { PreparedEdit } from './backend.ts';
import { addedTextures, checkApplied, uploadedTextureBytes, type EditField } from './edit-apply.ts';
import { fail } from '../core/assert.ts';
import { beginLoad, endLoad } from '../gpu/pipeline-cache.ts';
import { resolveMaterial, type ResolvedMaterial, type ResolvedTexture } from './content-defaults.ts';
import { ensureForwardVariants, materialLayoutFor } from './forward-pipelines.ts';
import { forwardVariantsFor } from './forward-variants.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import {
  buildResolvedMaterialTables, FEATURE_GLASS, makeMaterialGroup, materialGroupKeys, materialHookGroup, materialSamplerState, writeMaterialSlots,
  type MaterialGroupContext, type MaterialTables,
} from './materials.ts';
import { fillShadowDepth } from './shadow-pipelines.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { uploadTextures } from './texture-upload.ts';

/** The plan fields the WebGPU backend applies (RFC 22's table). */
export const WEBGPU_EDIT_FIELDS: readonly EditField[] = ['addTextures', 'release.textures', 'addMaterials', 'release.materials'];

export interface WebGpuPreparedEdit extends PreparedEdit {
  /** What the edit made: a child scope of the scene's, adopted by the scene's when the edit publishes. */
  readonly mem: GpuMemory;
  /** The added textures, at their content indices, with their descriptions. */
  readonly textures: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[];
  /** The added materials: their slots and the tables they were built in, and the groups of their new keys. */
  readonly materials: PreparedMaterials | null;
}

interface PreparedMaterials {
  readonly indices: readonly number[];
  readonly descs: readonly ResolvedMaterial[];
  /** The tables of every material slot up to the last one added, this edit's included, and their count. */
  readonly tables: MaterialTables;
  readonly n: number;
  /** Per added material, its full key. */
  readonly fullKeys: readonly string[];
  /** Groups made for full keys the set lacked, in the order they take their indices. */
  readonly groups: readonly { readonly fullKey: string; readonly key: string; readonly group: GPUBindGroup; readonly plain: GPUBindGroup }[];
}

/** The scene's materials with the plan's added ones, as tables over every slot (CPU), and the groups their new keys need. */
async function prepareMaterials(
  r: Renderer, scene: RenderScene, plan: EditPlan,
  added: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[],
): Promise<PreparedMaterials | null> {
  const { first, descs } = plan.addMaterials;
  if (descs.length === 0) return null;
  const edits = scene.edits ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');
  const set = scene.materials;
  const resolved = descs.map((d, k) => resolveMaterial(d, first + k));
  const n = Math.max(edits.materials.length, first + descs.length);
  if (n > set.count) fail(`scene edit: the scene's materials are full (${set.count}); growing their table is not applied yet`);
  // Every slot up to the last: the scene's materials, this edit's, and the default for a slot no live material holds.
  const all = Array.from({ length: n }, (_, i) => edits.materials[i] ?? resolveMaterial({}, i));
  resolved.forEach((m, k) => { all[first + k] = m; });
  const textures: (GPUTexture | undefined)[] = [...scene.textures];
  for (const { index, texture } of added) textures[index] = texture;
  const textureDescs: (ResolvedTexture | undefined)[] = [...edits.textures];
  for (const { index, desc } of added) textureDescs[index] = desc;
  const tables = buildResolvedMaterialTables(all, textures.length, edits.fogSpace, edits.glassFallback, edits.needsSecondary, edits.hooks);
  // The others draw as they did: their words, classes and the scene's parameter regions stay.
  const regions = tables.data.length / (MATERIAL_FLOATS * n), setRegions = set.data.length / (MATERIAL_FLOATS * set.count);
  const separateShadow = set.shadowBindGroups !== set.bindGroups;
  for (const [k, m] of resolved.entries()) {
    const i = first + k, why = (tables.featuresOf[i] & FEATURE_GLASS) !== 0 ? 'is glass, whose per-material state an edit does not extend yet'
      : tables.hookOf[i] !== 0 ? 'names a hook'
        : regions !== setRegions || tables.specular !== separateShadow ? 'needs parameter regions or shadow groups the scene was built without' : null;
    if (why !== null) fail(`scene edit: material ${i} (${m.name}) ${why}; add it at createScene`);
  }
  for (let i = 0; i < edits.materials.length; i++) {
    if (edits.materials[i] === undefined) continue;
    if (tables.featuresOf[i] !== set.featuresOf[i] || tables.alphaOf[i] !== set.alphaOf[i]) {
      fail(`scene edit: adding materials ${first} to ${first + descs.length - 1} would change how material ${i} (${set.names[i]}) draws; add them at createScene`);
    }
  }
  // The forward variants the added materials can draw with, compiled as load work.
  // By mesh index, as the twins are (meshes are not released by edits yet, so there are no holes).
  const meshes = edits.meshes.map((m, i) => m ?? fail(`scene edit: mesh ${i} was released, which this backend does not apply yet`));
  const variants = forwardVariantsFor({ meshes, materials: resolved }, r.forward, edits.fogSpace, edits.twins, edits.glassFallback);
  beginLoad(r.cache);
  try {
    await ensureForwardVariants(r.forward, variants);
  } finally {
    endLoad(r.cache);
  }
  if (r.shadowPipelines !== null) fillShadowDepth(r.shadowPipelines);
  const ctx: MaterialGroupContext = {
    device: r.device, layout: r.forward.materialLayout, defaults: r.defaults, params: set.params, textures, textureDescs,
    featureLayout: (f) => materialLayoutFor(r.forward, f),
  };
  const keys = set.keys ?? fail('scene edit: the material set keeps no keys');
  const plain = new Map(set.plainGroups ?? []);
  const fresh = new Set<string>(), fullKeys: string[] = [], groups: { fullKey: string; key: string; group: GPUBindGroup; plain: GPUBindGroup }[] = [];
  for (const [k, m] of resolved.entries()) {
    const i = first + k;
    const hookGroup = materialHookGroup(m, edits.hooks);
    const [key, fullKey] = materialGroupKeys(m, i, tables, materialSamplerState(m), hookGroup);
    fullKeys.push(fullKey);
    if (keys.has(fullKey) || fresh.has(fullKey)) continue;
    fresh.add(fullKey);
    const made = makeMaterialGroup(ctx, m, i, tables.featuresOf[i], key, plain, set.bindGroups.length + groups.length, hookGroup);
    groups.push({ fullKey, key, group: made.group, plain: made.plain });
  }
  return { indices: resolved.map((_, k) => first + k), descs: resolved, tables, n, fullKeys, groups };
}

/** The load phase: uploads what `plan` adds. Rejects after freeing what it made. */
export async function prepareSceneEdit(r: Renderer, scene: RenderScene, plan: EditPlan): Promise<WebGpuPreparedEdit> {
  checkApplied(plan, WEBGPU_EDIT_FIELDS, 'WebGPU');
  const mem = createMemory(scene.mem);
  try {
    const added = addedTextures(plan);
    const made = added.descs.length > 0 ? await uploadTextures(r.device, mem, r.mips, added.descs, r.knobs.textureMaxSize) : [];
    let uploadBytes = 0;
    for (const t of made) uploadBytes += uploadedTextureBytes(t.format, t.width, t.height, t.mipLevelCount);
    const textures = made.map((texture, k) => ({ index: added.indices[k], texture, desc: added.descs[k] }));
    const materials = await prepareMaterials(r, scene, plan, textures);
    // The added materials' blocks, which the next frame's upload writes (uploadMaterialParams).
    if (materials !== null) uploadBytes += materials.indices.length * (materials.tables.data.length / materials.n) * 4;
    return { uploadBytes, mem, textures, materials };
  } catch (e) {
    releaseScope(mem);
    throw e;
  }
}

/** Installs a prepared edit between frames. Synchronous; does not fail. */
export function publishSceneEdit(scene: RenderScene, prepared: WebGpuPreparedEdit, plan: EditPlan): void {
  adoptScope(scene.mem, prepared.mem);
  const edits = scene.edits;
  for (const { index, texture, desc } of prepared.textures) {
    scene.textures[index] = texture;
    if (edits !== null) edits.textures[index] = desc;
  }
  for (const index of plan.release.textures) {
    const texture = scene.textures[index];
    if (texture === undefined) continue;
    // The last submitted frame may still sample it: WebGPU frees it once that work completes.
    release(scene.mem, texture);
    delete scene.textures[index];
    if (edits !== null) delete edits.textures[index];
  }
  const m = prepared.materials;
  if (m !== null) {
    const set = scene.materials, keys = set.keys!, separateShadow = set.shadowBindGroups !== set.bindGroups;
    for (const g of m.groups) {
      keys.set(g.fullKey, set.bindGroups.length);
      set.bindGroups.push(g.group);
      if (separateShadow) set.shadowBindGroups.push(g.plain);
      set.plainGroups?.set(g.key, g.plain);
    }
    writeMaterialSlots(set, m.tables, m.n, m.indices);
    m.indices.forEach((i, k) => {
      set.bindGroupOf[i] = keys.get(m.fullKeys[k])!;
      if (edits !== null) edits.materials[i] = m.descs[k];
    });
  }
  // A released material is one nothing draws with any more: its slot stays, unused (never reused: indices are not).
  if (edits !== null) for (const index of plan.release.materials) delete edits.materials[index];
}

/** Frees a prepared edit that will not publish; safe after the scene was released. */
export function discardSceneEdit(prepared: WebGpuPreparedEdit): void {
  releaseScope(prepared.mem);
}
