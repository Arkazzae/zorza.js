// Camera views in an editable scene (RFC 22 with views.ts): what a scene edit may do there. A scene build records, from
// its own content, which materials sample each view target (TextureDesc.target) and the visibility bits of the statics
// drawing with them (content-defaults.ts noteViewTargets), and a view list is planned against that. An edit keeps it
// true: the materials it adds that sample a target are recorded as the build records its own, so instances spawned or
// switched to them note their bits, the upscaler marks their pixels and a temporal view samples them without its jitter
// (view-unjitter.ts unjitterAdded); and the statics it adds note their visibility bits as an instance does. Targets stay
// the scene's: an edit cannot release or replace one. Both appliers run the check when they prepare an edit.

import { fail } from '../core/assert.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { MaterialDesc, MeshDesc } from '../scene-contract/content-types.ts';
import { DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import type { DynamicSet } from './dynamic-draws.ts';

type Targets = readonly { readonly index: number }[];

/** Refuses, by name, a view target that `plan` would release or replace. */
export function checkViewTargetEdit(plan: EditPlan, targets: ReadonlySet<number>): void {
  if (targets.size === 0) return;
  for (const i of [...plan.release.textures, ...plan.replaceTextures.map((r) => r.index)]) {
    if (targets.has(i)) fail(`scene edit: texture ${i} is a view target (TextureDesc.target), which an edit cannot release or replace yet`);
  }
}

/** Bit t: `m` samples the scene's view target t in its base colour or emissive slot (content-defaults.ts noteViewTargets). */
function targetBitsOf(m: MaterialDesc, targets: Targets): number {
  let bits = 0;
  for (let t = 0; t < targets.length; t++) if (m.colorTexture === targets[t].index || m.emissiveTexture === targets[t].index) bits |= 1 << t;
  return bits >>> 0;
}

/** Records the targets the materials an edit adds sample, at their slots (`count`: the set's slots). At publish. */
export function noteEditedTargets(dynamic: DynamicSet, targets: Targets, slots: readonly number[], descs: readonly MaterialDesc[], count: number): void {
  let of = dynamic.targetMaterials;
  if (of === null) return;
  if (count > of.length) {
    const grown = new Uint32Array(count);
    grown.set(of);
    dynamic.targetMaterials = of = grown;
  }
  slots.forEach((slot, k) => { of[slot] = targetBitsOf(descs[k], targets); });
}

/**
 * Per view target, the visibility bits of the statics an edit adds that draw with a material sampling it: what WebGPU's
 * merged statics give the view planner, as a spawned instance does (dynamic-draws.ts noteTargetSampler). Null for none.
 * `statics` and `meshes` name material slots, and `added` holds the edit's materials by slot.
 */
export function editedStaticTargets(
  dynamic: DynamicSet, targets: Targets, statics: EditPlan['addStatics']['descs'], meshes: readonly (MeshDesc | undefined)[],
  added: ReadonlyMap<number, MaterialDesc>,
): Uint32Array | null {
  const of = dynamic.targetMaterials;
  if (of === null) return null;
  let out: Uint32Array | null = null;
  for (const s of statics) {
    const subs = meshes[s.mesh]?.submeshes ?? [];
    let sampled = 0;
    for (let k = 0; k < subs.length; k++) {
      const slot = s.materials?.[k] ?? subs[k].material, m = added.get(slot);
      sampled |= m !== undefined ? targetBitsOf(m, targets) : of[slot] ?? 0;
    }
    for (let t = 0; sampled !== 0 && t < targets.length; t++) {
      if ((sampled & (1 << t)) === 0) continue;
      out ??= new Uint32Array(targets.length);
      out[t] = (out[t] | (s.visibility ?? DEFAULT_VISIBILITY)) >>> 0;
    }
  }
  return out;
}

/** Adds editedStaticTargets' bits to the set's, which the next frame's view list is planned against. At publish. */
export function noteEditedStatics(dynamic: DynamicSet, bits: Uint32Array): void {
  for (let t = 0; t < bits.length; t++) {
    const was = dynamic.targetBits[t], now = (was | bits[t]) >>> 0;
    if (now !== was) { dynamic.targetBits[t] = now; dynamic.targetBitsVersion++; }
  }
}
