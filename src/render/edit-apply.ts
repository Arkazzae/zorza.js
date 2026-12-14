// Scene edits (RFC 22) as a renderer applies them: the CPU side both backends share. It names the fields of a plan,
// refuses those a backend does not apply yet, resolves what the plan adds as createScene resolves content, and counts
// the bytes an upload writes, the same way on WebGPU and WebGL 2. It grows with the applier, slice by slice: textures
// first, then materials, meshes (arena pages) and statics (chunks and merge groups). Each backend does its own GPU
// work with what this gives it (edit-webgpu.ts; src/render/gl/ for WebGL 2).

import { fail } from '../core/assert.ts';
import { blockFormatInfo, blockLevelBytes } from '../gpu/block-formats.ts';
import type { BlockFormat } from '../gpu/texture-levels.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import { resolveTexture, type ResolvedTexture } from './content-defaults.ts';
import { texelSize } from './texture-sources.ts';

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
 * The bytes uploading a texture writes (EditReport.uploadBytes): every level of a block-compressed one, as given, in
 * whole blocks of its format (block-formats.ts); the base level of any other, whose mips the GPU generates.
 */
export function uploadedTextureBytes(format: string, width: number, height: number, levels: number): number {
  if (blockFormatInfo(format) === undefined) return width * height * texelSize(format as GPUTextureFormat);
  let bytes = 0;
  for (let l = 0; l < levels; l++) bytes += blockLevelBytes(format as BlockFormat, Math.max(1, width >> l), Math.max(1, height >> l));
  return bytes;
}
