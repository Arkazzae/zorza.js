// The WebGPU side of scene edits (RFC 22). prepareEdit makes, in a child scope of the scene's, what a plan adds, and
// changes nothing that draws; publishEdit installs it between frames and frees what the plan releases; discardEdit
// frees a prepared edit that will not publish. What this backend applies so far is WEBGPU_EDIT_FIELDS; prepareEdit
// refuses a plan with any other field, by name, before any GPU work (edit-apply.ts).
//
// Textures: an added texture is decoded and uploaded with its mips while frames go on (texture-upload.ts, as
// createScene does); nothing draws it until a material does, so publishing it only puts it at its index. A released
// texture is one nothing refers to any more (the edit ledger's guarantee): it is destroyed at the publish point, and
// its index stays empty (textureSize answers null).

import { adoptScope, createMemory, release, releaseScope, type GpuMemory } from '../gpu/resources.ts';
import type { EditPlan } from '../scene/edit-plan.ts';
import type { PreparedEdit } from './backend.ts';
import { addedTextures, checkApplied, uploadedTextureBytes, type EditField } from './edit-apply.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { uploadTextures } from './texture-upload.ts';

/** The plan fields the WebGPU backend applies (RFC 22's table). */
export const WEBGPU_EDIT_FIELDS: readonly EditField[] = ['addTextures', 'release.textures'];

export interface WebGpuPreparedEdit extends PreparedEdit {
  /** What the edit made: a child scope of the scene's, adopted by the scene's when the edit publishes. */
  readonly mem: GpuMemory;
  /** The added textures, at their content indices. */
  readonly textures: readonly { readonly index: number; readonly texture: GPUTexture }[];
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
    return { uploadBytes, mem, textures: made.map((texture, k) => ({ index: added.indices[k], texture })) };
  } catch (e) {
    releaseScope(mem);
    throw e;
  }
}

/** Installs a prepared edit between frames. Synchronous; does not fail. */
export function publishSceneEdit(scene: RenderScene, prepared: WebGpuPreparedEdit, plan: EditPlan): void {
  adoptScope(scene.mem, prepared.mem);
  for (const { index, texture } of prepared.textures) scene.textures[index] = texture;
  for (const index of plan.release.textures) {
    const texture = scene.textures[index];
    if (texture === undefined) continue;
    // The last submitted frame may still sample it: WebGPU frees it once that work completes.
    release(scene.mem, texture);
    delete scene.textures[index];
  }
}

/** Frees a prepared edit that will not publish; safe after the scene was released. */
export function discardSceneEdit(prepared: WebGpuPreparedEdit): void {
  releaseScope(prepared.mem);
}
