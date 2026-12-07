// What a scene build records for camera views (src/scene/views.ts) on either backend: the statics' visibility bits
// checked, its view targets (TextureDesc.target) found, and which materials sample each target, with the union of the
// visibility bits of the statics that draw with them, which a view list is planned against (views-webgpu.ts,
// gl/views-gl.ts). Visibility bits and view targets are not yet in editable scenes.

import { fail } from '../core/assert.ts';
import { checkVisibilityBits, DEFAULT_VISIBILITY } from '../scene/views.ts';
import type { ResolvedContent } from './content-defaults.ts';
import type { DynamicSet } from './dynamic-draws.ts';

/** A scene takes at most this many view targets: a material's targets are one bit each of a 32-bit word. */
export const MAX_VIEW_TARGETS = 32;

/** The content indices of the view targets (TextureDesc.target) of `content`, in order. */
export function viewTargetIndices(content: ResolvedContent): number[] {
  return content.textures.flatMap((t, i) => (t.target !== undefined ? [i] : []));
}

/** Checks the statics' visibility bits and the view targets of `content`; returns the targets' content indices in order. */
export function checkViewContent(content: ResolvedContent, editable: boolean): number[] {
  const indices = viewTargetIndices(content);
  for (const [i, s] of content.statics.entries()) {
    if (s.visibility === undefined) continue;
    checkVisibilityBits(s.visibility, `static ${i}`);
    if (editable) fail(`static ${i}: visibility bits are not yet in editable scenes (SceneOptions.editable)`);
  }
  if (indices.length > 0) {
    if (editable) fail(`texture ${content.textures[indices[0]].name}: view targets are not yet in editable scenes (SceneOptions.editable)`);
    if (indices.length > MAX_VIEW_TARGETS) fail(`textures: a scene takes at most ${MAX_VIEW_TARGETS} view targets, not ${indices.length}`);
  }
  return indices;
}

/**
 * Which materials sample each view target (bit t of a material's word: target t in content order, read in its base
 * colour or emissive slot), set on the dynamic set so instances drawing with them note their bits; returns, per target,
 * the union of the visibility bits of the statics with a submesh drawn by a material sampling it. Call after the
 * statics are spawned (their bits come from here, not from the set). Empty for a scene without view targets.
 */
export function noteViewTargets(content: ResolvedContent, targetIndices: readonly number[], dynamic: DynamicSet): Uint32Array {
  const targets = targetIndices.length;
  const staticBits = new Uint32Array(targets);
  if (targets === 0) return staticBits;
  const ordinal = new Map(targetIndices.map((index, t) => [index, t]));
  const targetMaterials = Uint32Array.from(content.materials, (m) => {
    let bits = 0;
    for (const index of [m.baseColorTexture, m.emissiveTexture]) {
      const t = index === undefined ? undefined : ordinal.get(index);
      if (t !== undefined) bits |= 1 << t;
    }
    return bits >>> 0;
  });
  dynamic.targetMaterials = targetMaterials;
  dynamic.targetBits = new Uint32Array(targets);
  for (const s of content.statics) {
    const subs = content.meshes[s.mesh].submeshes;
    let sampled = 0;
    for (let k = 0; k < subs.length; k++) sampled |= targetMaterials[s.materials?.[k] ?? subs[k].material] ?? 0;
    const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
    for (let t = 0; t < targets; t++) if ((sampled & (1 << t)) !== 0) staticBits[t] = (staticBits[t] | bits) >>> 0;
  }
  return staticBits;
}
