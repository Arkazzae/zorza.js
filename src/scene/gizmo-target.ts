// What a transform gizmo moves: an object of scene.add, a group or linked object (SceneNode), or one instance of an
// addMany block. Each is read as a world pose, a local pose and the frame of its parent, and written as a local pose.
//
// The local pose is what the object's own setters take (its parent's space); cancel and undo write the same numbers
// back. Only the channels a gizmo mode changes are written, so a translation leaves the rotation's Euler angles usable.

import { fail } from '../core/assert.ts';
import { parentWorld } from './attachments.ts';
import { Instance, readWorldPose } from './instance.ts';
import type { SceneNode } from './groups.ts';
import type { Many } from './many.ts';
import type { Scene } from '../engine.ts';

/** A pose in the parent's space: metres, a unit quaternion [x, y, z, w] and a factor per axis. */
export interface GizmoTransform {
  readonly position: Float64Array;
  readonly quaternion: Float64Array;
  readonly scale: Float64Array;
}

/** One instance of a block of addMany. */
export interface GizmoMember {
  readonly block: Many;
  readonly index: number;
}

/** What a gizmo, readTransform and applyTransform take. */
export type GizmoObject = Instance | SceneNode | GizmoMember;

/** Returns the identity pose: at the origin, unrotated, scale 1. */
export function createTransform(): GizmoTransform {
  return { position: new Float64Array(3), quaternion: new Float64Array([0, 0, 0, 1]), scale: new Float64Array([1, 1, 1]) };
}

export function copyTransform(out: GizmoTransform, a: GizmoTransform): void {
  out.position.set(a.position);
  out.quaternion.set(a.quaternion);
  out.scale.set(a.scale);
}

export interface Target {
  /** What the game attached. */
  readonly object: GizmoObject;
  alive(): boolean;
  /** Whether group.add or detach changed what holds the object since this target was made. */
  relinked(): boolean;
  /** Whether a live physics body moves the object. */
  held(): boolean;
  /** Which scale handles the object can hold: none, one factor for all axes, or one per axis. */
  scaleAxes(): 0 | 1 | 3;
  /** World position and rotation, as the next frame draws it. */
  readWorld(position: Float64Array, quaternion: Float64Array): void;
  readLocal(out: GizmoTransform): void;
  /** The parent frame: rotation and per-axis scale (signs are mirrors). Identity and 1 without a parent. */
  readParent(rotation: Float64Array, scale: Float64Array): void;
  writePosition(p: Float64Array): void;
  writeRotation(q: Float64Array): void;
  writeScale(s: Float64Array): void;
  /** Keeps what restoreAngles needs: call before the first rotation write. */
  keepAngles(): void;
  /** After writeRotation put the start quaternion back: makes the Euler angles readable again if they were. */
  restoreAngles(): void;
}

const pose = new Float64Array(11);

/** Euler angles of an Instance or SceneNode, kept across a rotation that writes the quaternion. */
function anglesKeeper(owner: { readonly rotation: import('./instance.ts').Rotation | import('./groups.ts').NodeRotation }): { keep(): void; restore(): void } {
  const kept = new Float64Array(3);
  let order: import('../core/math/quat.ts').EulerOrder | null = null;
  return {
    keep() {
      order = null;
      // Reading an angle throws once something else set the quaternion; there is then nothing to restore.
      try {
        const r = owner.rotation;
        kept[0] = r.x; kept[1] = r.y; kept[2] = r.z;
        order = r.order;
      } catch { /* unknown angles */ }
    },
    restore() {
      if (order !== null) owner.rotation.set(kept[0], kept[1], kept[2], order);
    },
  };
}

function instanceTarget(scene: Scene, o: Instance): Target {
  const angles = anglesKeeper(o);
  return {
    object: o,
    alive: () => o.alive,
    relinked: () => o._linked !== null,
    held: () => !!o._binding?.body.alive,
    scaleAxes() {
      const st = o._root.dyn!.st;
      if (st === null) return 1;
      return st.capable[o.slot] !== 0 ? 3 : 1;
    },
    readWorld(p, q) {
      readWorldPose(o, pose);
      for (let k = 0; k < 3; k++) p[k] = pose[k];
      for (let k = 0; k < 4; k++) q[k] = pose[4 + k];
    },
    readLocal(out) {
      const p = o.position, q = o.quaternion, s = o.scale;
      out.position[0] = p.x; out.position[1] = p.y; out.position[2] = p.z;
      out.quaternion[0] = q.x; out.quaternion[1] = q.y; out.quaternion[2] = q.z; out.quaternion[3] = q.w;
      out.scale[0] = s.x; out.scale[1] = s.y; out.scale[2] = s.z;
    },
    readParent(q, s) {
      const att = scene.attachments, slot = o.slot, dyn = o._root.dyn!;
      const row = att.count !== 0 && slot < att.slotCapacity ? att.rowOf[slot] : -1;
      if (row < 0) { q[0] = q[1] = q[2] = 0; q[3] = 1; s[0] = s[1] = s[2] = 1; return; }
      const parent = o.parent;
      if (att.source[row] === null && parent !== null) {
        readWorldPose(parent, pose);
        for (let k = 0; k < 4; k++) q[k] = pose[4 + k];
        for (let k = 0; k < 3; k++) s[k] = pose[3] * pose[8 + k];
        return;
      }
      // A joint: its frame as the last frame resolved the parent, with the joint's uniform scale.
      parentWorld(att, dyn, row, pose, 0, null, 0);
      for (let k = 0; k < 4; k++) q[k] = pose[4 + k];
      s[0] = s[1] = s[2] = pose[3];
    },
    writePosition(p) { o.position.set(p[0], p[1], p[2]); },
    writeRotation(q) { o.quaternion.set(q[0], q[1], q[2], q[3]); },
    writeScale(s) { o.scale.set(s[0], s[1], s[2]); },
    keepAngles: angles.keep,
    restoreAngles: angles.restore,
  };
}

function nodeTarget(n: SceneNode): Target {
  const angles = anglesKeeper(n);
  return {
    object: n,
    alive: () => n.alive,
    relinked: () => false,
    held: () => false,
    scaleAxes() {
      const o = n.object;
      if (o === null) return n.children.length === 0 ? 3 : 1;
      if (o instanceof Instance) return o._root.dyn!.st?.capable[o.slot] ? 3 : 1;
      // A light or a camera has no size; a packed node takes one factor.
      return '_parts' in o ? 1 : 0;
    },
    readWorld(p, q) {
      // Composed from the chain: the linked object is only written at the frame's sync.
      const w = n._computeWorld();
      p[0] = w[0]; p[1] = w[1]; p[2] = w[2];
      q[0] = w[4]; q[1] = w[5]; q[2] = w[6]; q[3] = w[7];
    },
    readLocal(out) {
      const p = n.position, q = n.quaternion, s = n.scale;
      out.position[0] = p.x; out.position[1] = p.y; out.position[2] = p.z;
      out.quaternion[0] = q.x; out.quaternion[1] = q.y; out.quaternion[2] = q.z; out.quaternion[3] = q.w;
      out.scale[0] = s.x; out.scale[1] = s.y; out.scale[2] = s.z;
    },
    readParent(q, s) {
      const parent = n.parent;
      if (parent === null) { q[0] = q[1] = q[2] = 0; q[3] = 1; s[0] = s[1] = s[2] = 1; return; }
      const w = parent._computeWorld();
      q[0] = w[4]; q[1] = w[5]; q[2] = w[6]; q[3] = w[7];
      s[0] = s[1] = s[2] = w[3];
    },
    writePosition(p) { n.position.set(p[0], p[1], p[2]); },
    writeRotation(q) { n.quaternion.set(q[0], q[1], q[2], q[3]); },
    writeScale(s) { n.scale.set(s[0], s[1], s[2]); },
    keepAngles: angles.keep,
    restoreAngles: angles.restore,
  };
}

function memberTarget(object: GizmoMember): Target {
  const { block, index } = object;
  if (!(Number.isInteger(index) && index >= 0 && index < block.capacity)) fail(`gizmo: instance ${index} is not in the block of ${block.capacity}`);
  const b = index * 8;
  return {
    object,
    alive: () => block.alive && index < block.count,
    relinked: () => false,
    held: () => false,
    scaleAxes: () => 1,
    readWorld(p, q) {
      const t = block.transforms;
      for (let k = 0; k < 3; k++) p[k] = t[b + k];
      for (let k = 0; k < 4; k++) q[k] = t[b + 4 + k];
    },
    readLocal(out) {
      const t = block.transforms;
      for (let k = 0; k < 3; k++) out.position[k] = t[b + k];
      for (let k = 0; k < 4; k++) out.quaternion[k] = t[b + 4 + k];
      out.scale[0] = out.scale[1] = out.scale[2] = t[b + 3];
    },
    readParent(q, s) { q[0] = q[1] = q[2] = 0; q[3] = 1; s[0] = s[1] = s[2] = 1; },
    writePosition(p) {
      const t = block.transforms;
      for (let k = 0; k < 3; k++) t[b + k] = p[k];
      block.changed(index, 1);
    },
    writeRotation(q) {
      const t = block.transforms;
      for (let k = 0; k < 4; k++) t[b + 4 + k] = q[k];
      block.changed(index, 1);
    },
    writeScale(s) {
      block.transforms[b + 3] = s[0];
      block.changed(index, 1);
    },
    keepAngles() {},
    restoreAngles() {},
  };
}

/** An object linked into a group is moved through its node, whose pose its own setters refuse. */
function linkedTarget(o: Instance, node: SceneNode): Target {
  return { ...nodeTarget(node), object: o, alive: () => o.alive, relinked: () => o._linked !== node };
}

/** The target of `object` as it is linked now; a body may hold it (Target.held). */
export function targetOf(scene: Scene, object: GizmoObject, where: string): Target {
  if (object !== null && typeof object === 'object') {
    let t: Target | null = null;
    if ('block' in object) t = memberTarget(object);
    else if (object instanceof Instance) {
      if (!object.alive) fail(`${where}: the object was removed`);
      t = object._linked !== null ? linkedTarget(object, object._linked) : instanceTarget(scene, object);
    } else if ('_computeWorld' in object) t = nodeTarget(object);
    if (t !== null) {
      if (!t.alive()) fail(`${where}: the object was removed`);
      return t;
    }
  }
  return fail(`${where}: expected an object of scene.add, a group node or { block, index } of addMany`);
}

/** targetOf, refusing an object a physics body moves. */
export function createTarget(scene: Scene, object: GizmoObject, where: string): Target {
  const t = targetOf(scene, object, where);
  if (t.held()) fail(`${where}: the object follows a physics body; call follow(null) first`);
  return t;
}

/**
 * Writes the object's pose, in its parent's space, into `out` and returns it.
 *
 * @throws EngineError for a removed object.
 */
export function readTransform(scene: Scene, object: GizmoObject, out: GizmoTransform = createTransform()): GizmoTransform {
  createTarget(scene, object, 'readTransform').readLocal(out);
  return out;
}

/**
 * Writes a pose of readTransform (or a gizmo change's before or after) back: the channels that differ from the object's
 * current ones. This is what an undo or a redo calls.
 *
 * @throws EngineError for a removed object.
 */
export function applyTransform(scene: Scene, object: GizmoObject, t: GizmoTransform): void {
  const target = createTarget(scene, object, 'applyTransform');
  const now = createTransform();
  target.readLocal(now);
  // The storage is float32: compare as it would hold the numbers.
  const differs = (a: Float64Array, b: Float64Array): boolean => a.some((v, i) => Math.fround(v) !== Math.fround(b[i]));
  if (differs(t.position, now.position)) target.writePosition(t.position);
  if (differs(t.quaternion, now.quaternion)) target.writeRotation(t.quaternion);
  if (differs(t.scale, now.scale)) target.writeScale(t.scale);
}
