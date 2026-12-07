// Where a selected model node is in the world (TocModel.nodes; zorzajs/anim nodeJoint finds its joint): the
// placement's transform composed with the node's joint in its animated instance, by the same code a child attached
// to that joint is placed with (attachments.ts writeJointWorld), so a camera read from the node and a prop attached
// to it agree. The pose is the one the last AnimWorld.update computed.
//
// Per-frame code: no allocation; a stale scene handle or a removed animated instance answers false, as
// scene.syncBody does for a dead body.

import { fail } from '../core/assert.ts';
import { writeJointWorld, type JointSource } from './attachments.ts';

/** What nodeWorldPose reads of the scene (the engine's Scene has this shape). */
export interface NodePlacementSource {
  /** Transform slot of a live handle, or −1. */
  slotOf(handle: number): number;
  /** 8 floats per slot: px, py, pz, uniform scale, qx, qy, qz, qw. */
  readonly transforms: Float32Array;
}

/** What nodeWorldPose reads of the placement's animated instance (src/anim's AnimInstance has this shape). */
export interface NodePoseSource extends JointSource {
  /** False once removed from its world. */
  readonly alive: boolean;
}

const scratch = new Float64Array(11);

/**
 * Writes the world pose of joint `joint` of `source`, the animated instance that poses the scene instance `handle`,
 * to out[offset..offset+8) as px, py, pz, uniform scale, qx, qy, qz, qw (Scene.transforms' layout): position through
 * the full joint matrix, rotation from its columns normalised, scale their RMS length times the placement's.
 * Returns false, writing nothing, when `handle` is not live or `source` was removed. The placement's per-axis
 * stretch (SceneOptions.stretch) is not applied. Throws for a joint outside the skeleton.
 */
export function nodeWorldPose(
  scene: NodePlacementSource, handle: number, source: NodePoseSource, joint: number, out: Float32Array | Float64Array, offset = 0,
): boolean {
  if (!(Number.isInteger(joint) && joint >= 0 && joint < source.skeleton.jointCount)) {
    fail(`nodeWorldPose: joint ${joint} is outside the skeleton (${source.skeleton.jointCount} joints)`);
  }
  const slot = scene.slotOf(handle);
  if (slot < 0 || !source.alive) return false;
  const t = scene.transforms, b = slot * 8, m = source.model, j = joint * 12, s = scratch;
  s[8] = m[j + 3]; s[9] = m[j + 7]; s[10] = m[j + 11];
  writeJointWorld(
    s, 0, t[b], t[b + 1], t[b + 2], t[b + 3], t[b + 4], t[b + 5], t[b + 6], t[b + 7],
    m[j], m[j + 1], m[j + 2], m[j + 4], m[j + 5], m[j + 6], m[j + 8], m[j + 9], m[j + 10],
  );
  for (let k = 0; k < 8; k++) out[offset + k] = s[k];
  return true;
}
