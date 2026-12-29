// Scene edits (RFC 22) as a renderer applies them: the CPU side both backends share. It names the fields of a plan,
// refuses those a backend does not apply yet, resolves what the plan adds as createScene resolves content, writes added
// materials into their slots, and counts the bytes an upload writes, the same way on WebGPU and WebGL 2. It grows with the applier, slice by slice: textures
// first, then materials, meshes (arena pages) and statics (chunks and merge groups). Each backend does its own GPU
// work with what this gives it (edit-webgpu.ts; src/render/gl/ for WebGL 2).

import { fail } from '../core/assert.ts';
import type { TextureSampledAs } from '../gpu/texture-levels.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import { resolveTexture, type ResolvedMaterial, type ResolvedTexture } from './content-defaults.ts';
import type { HookParam } from './hook-core.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import { ALPHA_MASK, markParams, type MaterialSet, type MaterialTables } from './materials.ts';
import { texelSize } from './texture-decode.ts';

/** A field of an edit plan, for the table of what each backend applies (RFC 22). */
export type EditField =
  | 'addMeshes' | 'replaceMeshes' | 'updateMeshes' | 'addTextures' | 'replaceTextures' | 'addMaterials' | 'writeTextures'
  | 'addStatics' | 'removeStatics' | 'release.meshes' | 'release.textures' | 'release.materials';

/** The fields of `plan` with something in them, in the plan's order. */
export function planFields(plan: EditPlan): EditField[] {
  const out: EditField[] = [];
  if (plan.addMeshes.descs.length > 0) out.push('addMeshes');
  if (plan.replaceMeshes.length > 0) out.push('replaceMeshes');
  if (plan.updateMeshes.length > 0) out.push('updateMeshes');
  if (plan.addTextures.descs.length > 0) out.push('addTextures');
  if (plan.replaceTextures.length > 0) out.push('replaceTextures');
  if (plan.addMaterials.descs.length > 0) out.push('addMaterials');
  if (plan.writeTextures.length > 0) out.push('writeTextures');
  if (plan.addStatics.descs.length > 0) out.push('addStatics');
  if (plan.removeStatics.length > 0) out.push('removeStatics');
  if (plan.release.meshes.length > 0) out.push('release.meshes');
  if (plan.release.textures.length > 0) out.push('release.textures');
  if (plan.release.materials.length > 0) out.push('release.materials');
  return out;
}

/**
 * Whether `plan` changes texels a masked material cuts its shadow from, so that cached shadow views hold the old shape.
 * A caster that runs a vertex hook or a shader definition is drawn in every frame, so its texels need no mark.
 */
export function changesCuts(plan: EditPlan, materials: readonly (ResolvedMaterial | undefined)[], alphaOf: Uint8Array): boolean {
  if (plan.replaceTextures.length === 0 && plan.writeTextures.length === 0) return false;
  return materials.some((m, i) => m !== undefined && alphaOf[i] === ALPHA_MASK
    && (plan.replaceTextures.some((r) => r.index === m.colorTexture) || plan.writeTextures.some((w) => w.texture === m.colorTexture)));
}

/** Fails, naming them, on the fields of `plan` that `backend` does not apply yet: before any GPU work. */
export function checkApplied(plan: EditPlan, applied: readonly EditField[], backend: string): void {
  const missing = planFields(plan).filter((f) => !applied.includes(f));
  if (missing.length > 0) fail(`scene edit: ${backend} does not apply ${missing.join(', ')} yet`);
}

/**
 * The textures `plan` adds, resolved as createScene resolves its content's, with their content indices (an editable one
 * keeps its `editable`, which decoding reads: texture-decode.ts decodeTextures).
 */
export function addedTextures(plan: EditPlan): { readonly indices: number[]; readonly descs: ResolvedTexture[] } {
  const { first, descs } = plan.addTextures;
  return { indices: descs.map((_, k) => first + k), descs: descs.map((d, k) => resolveTexture(d, first + k)) };
}

/**
 * The bytes uploading `texture` wrote (EditReport.uploadBytes): every level of a block-compressed one, as its upload
 * recorded them (TextureSampledAs.uploadBytes); the base level of any other, of `format` at width × height, whose mips
 * the GPU generates.
 */
export function uploadedTextureBytes(texture: object, format: string, width: number, height: number): number {
  return (texture as TextureSampledAs).uploadBytes ?? width * height * texelSize(format as GPUTextureFormat);
}

/**
 * Copies material i of `tables` (built for `n` materials) into slot i of `set`, for each i of `indices`: its parameter
 * blocks, at the set's stride (zero in the regions the set has past the tables'), and its per-material entries; the
 * blocks are marked for upload. This is how a scene edit adds materials within the set's capacity (RFC 22). Their bind
 * group indices are the caller's to set.
 */
export function writeMaterialSlots<P, G>(set: MaterialSet<P, G>, tables: MaterialTables, n: number, indices: readonly number[]): void {
  const regions = n === 0 ? 1 : tables.data.length / (MATERIAL_FLOATS * n), N = set.count, setRegions = set.data.length / (MATERIAL_FLOATS * N);
  if (!(regions <= setRegions)) fail(`material set: ${regions} parameter regions do not fit the set's ${setRegions}`);
  const names = set.names as string[];
  for (const i of indices) {
    if (!(i >= 0 && i < N && i < n)) fail(`material set: slot ${i} is outside the set (${N}) or the tables (${n})`);
    for (let k = 0; k < setRegions; k++) {
      const from = (k * n + i) * MATERIAL_FLOATS, to = (k * N + i) * MATERIAL_FLOATS;
      // A region past the tables' (no material of theirs uses it) is zero, as a build leaves it for a material that does not.
      if (k < regions) set.data.set(tables.data.subarray(from, from + MATERIAL_FLOATS), to);
      else set.data.fill(0, to, to + MATERIAL_FLOATS);
      markParams(set, to);
    }
    set.featuresOf[i] = tables.featuresOf[i];
    set.features2Of[i] = tables.features2Of[i];
    set.alphaOf[i] = tables.alphaOf[i];
    set.doubleSidedOf[i] = tables.doubleSidedOf[i];
    set.uvFold[i] = tables.uvFold[i];
    set.uv.set(tables.uv.subarray(i * 4, i * 4 + 4), i * 4);
    set.uvBakeOf[i] = tables.uvBakeOf[i];
    names[i] = tables.names[i];
    set.animatedOf[i] = tables.animatedOf[i];
    set.unseen.set(tables.unseen.subarray(i * 6, i * 6 + 6), i * 6);
    set.unseenIdentity[i] = tables.unseenIdentity[i];
    if (set.hookOf) set.hookOf[i] = tables.hookOf[i];
    if (set.noCastOf) set.noCastOf[i] = tables.noCastOf[i];
    if (set.hookParamsOf) (set.hookParamsOf as (readonly HookParam[])[])[i] = tables.hookParamsOf?.[i] ?? [];
    if (set.secondaryOf && tables.secondaryOf) set.secondaryOf[i] = tables.secondaryOf[i];
  }
  // Rows of the added slots in the shared regions are parts of hooks' blocks, which the loop wrote over.
  set.shared?.place(set.data, N);
}
