// The joint palette allocator of a scene (Scene.allocateJoints, freeJoints, markJoints), on either backend: CPU
// state only. Each renderer keeps the GPU copy, which allocateJointRange's `grow` callback replaces, and uploads
// the dirty range in its frame.

import { fail } from '../core/assert.ts';

/** Joints 0..255 stay identity: unrigged skinned instances use them (uint8 joint indices). */
export const IDENTITY_JOINTS = 256;
export const JOINT_FLOATS = 12;

/**
 * A scene's joint palette and its allocator state (RenderScene's joint fields; the WebGL 2 scene has the same):
 * what allocateJointRange, freeJoints and markJoints work on, on either backend.
 */
export interface JointState {
  /** The CPU palette: JOINT_FLOATS floats (a 3×4 matrix) per joint; replaced when it grows. */
  joints: Float32Array;
  /** Joints in use or freed below this; the next new range starts here. */
  jointHigh: number;
  /** Free ranges below jointHigh, sorted by first joint, merged with their neighbours. */
  jointFreeFirst: Int32Array;
  jointFreeCount: Int32Array;
  jointFreeRanges: number;
  /** The highest jointHigh so far: joints above it were never handed out and still hold identity. */
  jointPeak: number;
  /** Joints [jointDirtyFirst, jointDirtyEnd) changed since the last upload. */
  jointDirtyFirst: number;
  jointDirtyEnd: number;
}

/**
 * allocateJoints on any backend: hands out `count` joints and, when the palette has to grow, calls `grow` with the
 * grown CPU copy (already in scene.joints) for the backend to replace and fill its own.
 */
export function allocateJointRange(scene: JointState, count: number, grow: (joints: Float32Array) => void): number {
  if (!(count > 0 && Number.isInteger(count))) fail(`allocateJoints: count must be a positive integer, got ${count}`);
  const ff = scene.jointFreeFirst, fc = scene.jointFreeCount;
  for (let i = 0; i < scene.jointFreeRanges; i++) {
    if (fc[i] < count) continue;
    const first = ff[i];
    if (fc[i] === count) {
      for (let k = i + 1; k < scene.jointFreeRanges; k++) { ff[k - 1] = ff[k]; fc[k - 1] = fc[k]; }
      scene.jointFreeRanges--;
    } else { ff[i] += count; fc[i] -= count; }
    resetJoints(scene, first, count);
    return first;
  }
  const first = scene.jointHigh;
  // Joints given back at the top and handed out again still hold their last owner's matrices.
  if (first < scene.jointPeak) resetJoints(scene, first, Math.min(count, scene.jointPeak - first));
  const capacity = scene.joints.length / JOINT_FLOATS;
  if (first + count > capacity) {
    const next = Math.max(capacity * 2, first + count);
    const joints = new Float32Array(next * JOINT_FLOATS);
    joints.set(scene.joints);
    for (let j = capacity; j < next; j++) joints[j * 12] = joints[j * 12 + 5] = joints[j * 12 + 10] = 1;
    // Grown on the GPU first: when that throws (a WebGL 2 table past the context's rows), the scene keeps the joints
    // and capacity it had, so a smaller allocation still fits both.
    grow(joints);
    scene.joints = joints;
  }
  scene.jointHigh += count;
  if (scene.jointHigh > scene.jointPeak) scene.jointPeak = scene.jointHigh;
  return first;
}

function resetJoints(scene: JointState, first: number, count: number): void {
  const j = scene.joints;
  for (let k = first * JOINT_FLOATS, end = (first + count) * JOINT_FLOATS; k < end; k++) j[k] = 0;
  for (let k = first; k < first + count; k++) j[k * 12] = j[k * 12 + 5] = j[k * 12 + 10] = 1;
  markJoints(scene, first, count);
}

/**
 * Returns joints [first, first + count) to the allocator (merged with free
 * neighbours; a range that ends at the top lowers it). A range outside the
 * allocated joints or overlapping a free one is ignored, so freeing twice is
 * harmless. Instances still drawing with these joints keep reading whatever
 * the next owner writes. Allocation-free unless the free list grows.
 */
export function freeJoints(scene: JointState, first: number, count: number): void {
  if (!(count > 0) || !(first >= IDENTITY_JOINTS) || first + count > scene.jointHigh || !Number.isInteger(first) || !Number.isInteger(count)) return;
  const end = first + count;
  let ff = scene.jointFreeFirst, fc = scene.jointFreeCount, n = scene.jointFreeRanges;
  // Insertion point: the first free range starting after `first`.
  let i = 0;
  while (i < n && ff[i] < first) i++;
  if (i > 0 && ff[i - 1] + fc[i - 1] > first) return; // overlaps the range before
  if (i < n && ff[i] < end) return; // overlaps the range after
  const joinPrev = i > 0 && ff[i - 1] + fc[i - 1] === first;
  const joinNext = i < n && ff[i] === end;
  if (joinPrev && joinNext) {
    fc[i - 1] += count + fc[i];
    for (let k = i + 1; k < n; k++) { ff[k - 1] = ff[k]; fc[k - 1] = fc[k]; }
    n--;
  } else if (joinPrev) fc[i - 1] += count;
  else if (joinNext) { ff[i] = first; fc[i] += count; }
  else {
    if (n >= ff.length) {
      const nf = new Int32Array(ff.length * 2), nc = new Int32Array(ff.length * 2);
      nf.set(ff); nc.set(fc);
      scene.jointFreeFirst = ff = nf; scene.jointFreeCount = fc = nc;
    }
    for (let k = n; k > i; k--) { ff[k] = ff[k - 1]; fc[k] = fc[k - 1]; }
    ff[i] = first; fc[i] = count;
    n++;
  }
  // A free range that reaches the top is given back to it.
  if (n > 0 && ff[n - 1] + fc[n - 1] === scene.jointHigh) { scene.jointHigh = ff[n - 1]; n--; }
  scene.jointFreeRanges = n;
}

/** Marks joints [first, first + count) for upload this frame. */
export function markJoints(scene: JointState, first: number, count: number): void {
  const end = Math.min(scene.joints.length / JOINT_FLOATS, first + count);
  first = Math.max(0, first);
  if (!(end > first) || !Number.isInteger(first) || !Number.isInteger(end)) return;
  if (scene.jointDirtyEnd <= scene.jointDirtyFirst) { scene.jointDirtyFirst = first; scene.jointDirtyEnd = end; return; }
  if (first < scene.jointDirtyFirst) scene.jointDirtyFirst = first;
  if (end > scene.jointDirtyEnd) scene.jointDirtyEnd = end;
}
