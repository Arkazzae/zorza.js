// Growing an editable scene's material set past its room on WebGPU (RFC 22). A scene edit whose live materials need
// more slots than the set has prepares a parameter buffer for max(2N, the slots needed) in its child scope, makes
// every group a live material draws with again on it under the same index (a group binds the buffer; MaterialSet.keys
// keeps its full key), and records every chunk's bundles again from the draw lists the world keeps (StaticWorld
// casterLists and blendLists, and what each chunk was recorded with), with the new groups: no chunk is planned or
// merged again and no mesh byte moves. The chunks the edit's statics touch are recorded against the grown set by
// edit-statics.ts. Publish widens the set's tables to the new stride from what frames left in them, uploads the whole
// buffer at the next frame's upload, swaps the groups into the arrays every DrawResources binds from, installs the
// bundles and frees the old buffer, which the last submitted frame may still read (WebGPU frees it after that work).

import type { EditSlicer } from './edit-slice.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import type { DrawList, DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import { fail } from '../core/assert.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import {
  materialGroupKeys, materialHookGroup, materialHookTextures, materialSamplerState, type MaterialSet, type MaterialTables,
} from './materials.ts';
import { markAllParams, withCapacity, withRegions } from './material-options.ts';
import { makeMaterialGroup, type MaterialGroupContext } from './materials-webgpu.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import type { PreparedMeshes } from './edit-arena.ts';

/** A grown material set's buffer and groups, as a prepare makes them. */
export interface GrownMaterials {
  /** The slots of the grown set: the stride of its parameter regions. */
  readonly count: number;
  /** Its parameter regions: more than the set's where an edit added the first material of the states family. */
  readonly regions: number;
  readonly params: GPUBuffer;
  /** Every group at its index: those live materials draw with made again on `params`, the others as they were (bound by nothing). */
  readonly bindGroups: readonly GPUBindGroup[];
  readonly shadowBindGroups: readonly GPUBindGroup[];
  readonly plainGroups: Map<string, GPUBindGroup>;
}

/** A chunk's bundles recorded again with a grown set's groups, and what they were recorded with. */
export interface RegrownChunk {
  readonly chunk: number;
  readonly opaque: GPURenderBundle[] | null;
  readonly blend: GPURenderBundle[] | null;
  /** Its depth bundle, or undefined when the scene has no shadow views or the chunk casts none. */
  readonly shadow: GPURenderBundle[] | null | undefined;
  readonly resources: DrawResources;
}

/** The slots a set of `count` slots grows to for `needed` of them. */
export const grownCount = (count: number, needed: number): number => Math.max(2 * count, needed);

/**
 * The buffer of a set grown to `count` slots, made in `mem`, and every group its live materials draw with made again on
 * it (`ctx` with any other field: the textures as the edit leaves them). `tables` holds every slot up to the last in
 * use, this edit's included; `live` lists the slots of the scene's live materials. Fails, naming the group, if a group
 * made again would not have the full key the set keeps for it.
 */
export function growMaterialGroups(
  r: Renderer, scene: RenderScene, mem: GpuMemory, count: number, regions: number, tables: MaterialTables, live: readonly number[],
  ctx: Omit<MaterialGroupContext, 'params'>,
): GrownMaterials {
  const set = scene.materials, edits = scene.edits!;
  const bytes = regions * count * MATERIAL_FLOATS * 4;
  const limit = r.device.limits.maxStorageBufferBindingSize;
  if (bytes > limit) fail(`scene edit: ${count} material slots need a ${bytes}-byte parameter buffer, past the device's ${limit}`);
  // At the set's own count (a texture replaced, RFC 22 replaceTextures) the groups are made again on its buffer.
  const params = count === set.count && regions * count * MATERIAL_FLOATS === set.data.length ? set.params : createBuffer(r.device, mem, 'material params', bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const bindGroups = [...set.bindGroups], shadowBindGroups = [...set.shadowBindGroups];
  const plainGroups = new Map<string, GPUBindGroup>(), made = new Set<number>(), full: MaterialGroupContext = { ...ctx, params };
  for (const s of live) {
    const g = set.bindGroupOf[s];
    if (made.has(g)) continue;
    made.add(g);
    const m = edits.materials[s]!;
    const hookGroup = materialHookGroup(m, edits.hooks), hookTextures = materialHookTextures(m, edits.hooks);
    const [key, fullKey] = materialGroupKeys(m, s, tables, materialSamplerState(m), hookGroup, hookTextures);
    if (fullKey !== edits.groupKeys[g]) fail(`scene edit: material ${s} (${m.name}) would key group ${g} as ${fullKey}, which the set keys as ${edits.groupKeys[g]}`);
    const group = makeMaterialGroup(full, m, s, tables.featuresOf[s], key, plainGroups, g, hookGroup, hookTextures);
    bindGroups[g] = group.group;
    shadowBindGroups[g] = group.plain;
  }
  return { count, regions, params, bindGroups, shadowBindGroups, plainGroups };
}

/**
 * The per-material tables of `set` widened to `count` slots (its parameter regions at that stride) and to `regions`
 * regions, from what they hold now.
 */
export function widenedTables(set: MaterialSet<GPUBuffer, GPUBindGroup>, count: number, regions: number): Partial<MaterialSet<GPUBuffer, GPUBindGroup>> {
  const t = withRegions(withCapacity(set as unknown as MaterialTables, set.count, count), count, regions);
  const bindGroupOf = new Uint16Array(count);
  bindGroupOf.set(set.bindGroupOf);
  return {
    data: t.data, featuresOf: t.featuresOf, features2Of: t.features2Of, alphaOf: t.alphaOf, doubleSidedOf: t.doubleSidedOf, uvFold: t.uvFold, uv: t.uv, uvBakeOf: t.uvBakeOf,
    names: t.names, animatedOf: t.animatedOf, unseen: t.unseen, unseenIdentity: t.unseenIdentity, hookOf: t.hookOf, noCastOf: t.noCastOf,
    ...(set.secondaryOf !== undefined ? { secondaryOf: t.secondaryOf } : {}), ...(set.hookParamsOf !== undefined ? { hookParamsOf: t.hookParamsOf } : {}),
    bindGroupOf, count,
  };
}

/**
 * Records the bundles of every chunk but `skip` again with the groups of `set` (a grown set as the edit leaves it), on
 * the arena and pages `meshes` leaves: each from the draw lists its world keeps and what it was recorded with.
 */
export async function encodeChunksAgain(
  r: Renderer, scene: RenderScene, set: MaterialSet<GPUBuffer, GPUBindGroup>, meshes: PreparedMeshes, skip: ReadonlySet<number>,
  slicer: EditSlicer | null = null,
): Promise<RegrownChunk[]> {
  const w = scene.world, st = scene.edits!.statics, out: RegrownChunk[] = [];
  const shadows = scene.shadows.viewCount > 0 ? r.shadowPipelines!.depth : null;
  const record = (list: DrawList, label: string, res: DrawResources, colour: boolean): GPURenderBundle[] | null => {
    if (list.count === 0) return null;
    const enc = r.device.createRenderBundleEncoder(colour
      ? { label, colorFormats: (label.endsWith('.opaque') ? res.pipelines.inputs?.formats(scene.colorFormat) : undefined) ?? [scene.colorFormat], depthStencilFormat: DEPTH_FORMAT, sampleCount: r.forward.sampleCount }
      : { label, colorFormats: [], depthStencilFormat: DEPTH_FORMAT, sampleCount: 1 });
    encodeDraws(enc, list, 0, list.count, res);
    return [enc.finish({ label })];
  };
  for (let c = 0; c < w.chunkCount; c++) {
    // A chunk is a unit of work: past the slice's budget the task yields first (edit-slice.ts).
    const due = slicer?.next();
    if (due !== undefined) await due;
    if (skip.has(c)) continue;
    const opaqueList = w.casterLists[c], blendList = w.blendLists[c];
    if (opaqueList.count === 0 && blendList.count === 0) continue;
    const resources: DrawResources = {
      ...(st.chunkResources[c] ?? w.resources), materialBindGroups: set.bindGroups, geometry: meshes.arena.geometry,
      vertexPages: meshes.vertexPages, indexPages: meshes.indexPages,
      ...(meshes.streams !== null ? { hookStreams: meshes.streams.draw } : {}),
    };
    const shadow = shadows === null || w.chunkCasts[c] === 0 ? undefined
      : record(opaqueList, `static.chunk${c}.depth`, { ...resources, pipelines: shadows, materialBindGroups: set.shadowBindGroups, frameBindGroup: scene.shadows.currentGroup! }, false);
    out.push({
      chunk: c, opaque: record(opaqueList, `static.chunk${c}.opaque`, resources, true), blend: record(blendList, `static.chunk${c}.blend`, resources, true),
      shadow, resources,
    });
  }
  return out;
}

/**
 * Installs a grown set in the scene's, between frames: its tables widened from what frames left in them, the buffer
 * (written whole at the next upload), the groups in the arrays every DrawResources binds from, and the bundles of the
 * chunks recorded again; frees the old buffer.
 */
export function publishGrowth(scene: RenderScene, grown: GrownMaterials, chunks: readonly RegrownChunk[]): void {
  const set = scene.materials as Mutable<MaterialSet<GPUBuffer, GPUBindGroup>>, old = set.params, grows = grown.params !== old;
  if (grows) Object.assign(set, widenedTables(set, grown.count, grown.regions), { params: grown.params });
  set.bindGroups.splice(0, set.bindGroups.length, ...grown.bindGroups);
  set.shadowBindGroups.splice(0, set.shadowBindGroups.length, ...grown.shadowBindGroups);
  set.plainGroups?.clear();
  for (const [key, group] of grown.plainGroups) set.plainGroups?.set(key, group);
  if (grows) {
    markAllParams(set);
    release(scene.mem, old);
  }
  // The shadow views carry the stride when animated materials made them read the parameters (renderer.ts).
  if (scene.shadows.materialStride !== 0) scene.shadows.materialStride = grown.count;
  const w = scene.world, st = scene.edits!.statics;
  for (const c of chunks) {
    w.opaqueBundles[c.chunk] = c.opaque;
    w.blendBundles[c.chunk] = c.blend;
    if (c.shadow !== undefined) w.shadowBundles[c.chunk] = c.shadow;
    st.chunkResources[c.chunk] = c.resources;
  }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
