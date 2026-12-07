// Scene edits (RFC 22) as a renderer applies them: the CPU side both backends share. It names the fields of a plan,
// refuses those a backend does not apply yet, resolves what the plan adds as createScene resolves content, and counts
// the bytes an upload writes, the same way on WebGPU and WebGL 2. It grows with the applier, slice by slice: textures
// first, then materials, meshes (arena pages) and statics (chunks and merge groups). Each backend does its own GPU
// work with what this gives it (edit-webgpu.ts; src/render/gl/ for WebGL 2).

import { fail } from '../core/assert.ts';
import { blockBytes } from '../gpu/texture-levels.ts';
import type { EditPlan, EditTextureDesc } from '../scene/edit-plan.ts';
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
 * The textures `plan` adds, resolved as createScene resolves its content's, with their content indices. An editable
 * one is refused until region writes are applied: it must keep its size on every tier, which the tier's texture limit
 * would shrink.
 */
export function addedTextures(plan: EditPlan): { readonly indices: number[]; readonly descs: ResolvedTexture[] } {
  const { first, descs } = plan.addTextures;
  descs.forEach((d, k) => {
    if ((d as EditTextureDesc).editable === true) fail(`scene edit: texture ${first + k} (${d.name}) is editable, which is not applied yet`);
  });
  return { indices: descs.map((_, k) => first + k), descs: descs.map((d, k) => resolveTexture(d, first + k)) };
}

const BLOCK_FORMATS: ReadonlySet<string> = new Set(['bc7-rgba-unorm', 'bc7-rgba-unorm-srgb', 'bc5-rg-unorm']);

/**
 * The bytes uploading a texture writes (EditReport.uploadBytes): every level of a block-compressed one, as given; the
 * base level of any other, whose mips the GPU generates.
 */
export function uploadedTextureBytes(format: string, width: number, height: number, levels: number): number {
  if (!BLOCK_FORMATS.has(format)) return width * height * texelSize(format as GPUTextureFormat);
  let bytes = 0;
  for (let l = 0; l < levels; l++) bytes += blockBytes(Math.max(1, width >> l), Math.max(1, height >> l));
  return bytes;
}
