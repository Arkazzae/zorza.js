// What a build records about the view targets (TextureDesc.target) of a scene, on either backend: which materials
// sample each target and which statics draw with them. Only a scene with a target loads this file (renderer.ts and
// gl/scene.ts import it then), so other scenes pay nothing for it. Edits use targetSlots too (view-edits.ts).

import { fail } from '../core/assert.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';
import { DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import type { ResolvedContent } from './content-defaults.ts';
import type { DynamicSet } from './dynamic-draws.ts';

/** A scene takes at most this many view targets: a material's targets are one bit each of a 32-bit word. */
export const MAX_VIEW_TARGETS = 32;

export function checkTargetCount(targetIndices: readonly number[]): void {
  if (targetIndices.length > MAX_VIEW_TARGETS) fail(`textures: a scene takes at most ${MAX_VIEW_TARGETS} view targets, not ${targetIndices.length}`);
}

/**
 * The textures of `m` that can be a view target: its colour slots (base, emissive, the sheen colour map) and its hook's
 * textures. A data slot refuses a target when the scene is built, as the sampled formats differ.
 */
export function targetSlots(m: MaterialDesc): (number | undefined)[] {
  return [m.colorTexture, m.emissiveTexture, m.sheen?.colorTexture, ...Object.values(m.hookTextures ?? {})];
}

/**
 * Which materials sample each view target (bit t of a material's word: target t in content order, read in one of
 * targetSlots), set on the dynamic set so instances drawing with them note their bits; returns, per target,
 * the union of the visibility bits of the statics with a submesh drawn by a material sampling it. Call after the
 * statics are spawned (their bits come from here, not from the set).
 */
export function noteViewTargets(content: ResolvedContent, targetIndices: readonly number[], dynamic: DynamicSet): Uint32Array {
  const targets = targetIndices.length;
  const staticBits = new Uint32Array(targets);
  const ordinal = new Map(targetIndices.map((index, t) => [index, t]));
  const targetMaterials = Uint32Array.from(content.materials, (m) => {
    let bits = 0;
    for (const index of targetSlots(m)) {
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
