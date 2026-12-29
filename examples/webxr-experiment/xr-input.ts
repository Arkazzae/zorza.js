// Controllers and hands in the world: a box per controller at its grip, a small box per hand joint, and the primary
// action of either (a trigger, or the pinch the device reports as one) as a ray that picks, or else moves the player to
// the floor spot it points at. Pinch is also read from the joints, for hands that should grab without a pick.

import type { Instance, MeshHit, Scene } from '../../src/index.ts';
import { floorHit, pinched, poseQuaternion, poseRay, toWorld, type Rig } from './xr-math.ts';
import type { XrFrame, XrInputSource, XrReferenceSpace, XrSelectEvent, XrSession } from './xr-types.ts';

export interface XrInputView {
  /** Places what stands for each input source; call once per XR frame. */
  update(frame: XrFrame, space: XrReferenceSpace, session: XrSession): void;
  select(event: XrSelectEvent, space: XrReferenceSpace): void;
  /** Removes everything it added, when the session ends. */
  clear(): void;
  /** Sources shown now. */
  readonly count: number;
  /** Whether a hand's thumb and index tips are together. */
  pinching(source: XrInputSource): boolean;
  /** The object the last select met, or null. */
  readonly picked: Instance | null;
}

export interface XrInputMeshes {
  readonly controller: string;
  readonly joint: string;
}

interface Shown { readonly boxes: Map<string, Instance>; pinch: boolean }

export function createInputView(scene: Scene, rig: Rig, head: { readonly position: ArrayLike<number> }, hit: MeshHit, meshes: XrInputMeshes): XrInputView {
  const shown = new Map<XrInputSource, Shown>();
  const q = new Float32Array(4), p = new Float32Array(3), ray = new Float32Array(6), floor = [0, 0];
  let picked: Instance | null = null;

  const place = (of: Shown, key: string, mesh: string, m: ArrayLike<number> | null): void => {
    let box = of.boxes.get(key);
    if (box === undefined) {
      // Pointing must go through the hand: the ray's mask leaves bit 2 out.
      box = scene.add(mesh, {});
      box.visibility = 2;
      of.boxes.set(key, box);
    }
    box.visible = m !== null;
    if (m === null) return;
    toWorld(p, rig, m[12], m[13], m[14], true);
    poseQuaternion(q, m, rig);
    box.position.set(p[0], p[1], p[2]);
    box.quaternion.set(q[0], q[1], q[2], q[3]);
  };
  const drop = (of: Shown): void => { for (const box of of.boxes.values()) box.remove(); };

  return {
    update(frame, space, session) {
      let seen = 0;
      for (const source of session.inputSources) {
        seen++;
        let of = shown.get(source);
        if (of === undefined) shown.set(source, of = { boxes: new Map(), pinch: false });
        if (source.hand !== undefined && frame.getJointPose !== undefined) {
          for (const [name, joint] of source.hand) place(of, name, meshes.joint, frame.getJointPose(joint, space)?.transform.matrix ?? null);
          const thumb = source.hand.get('thumb-tip'), index = source.hand.get('index-finger-tip');
          const a = thumb && frame.getJointPose(thumb, space), b = index && frame.getJointPose(index, space);
          of.pinch = a && b ? pinched(of.pinch, a.transform.matrix, b.transform.matrix) : false;
        } else if (source.gripSpace !== undefined) {
          place(of, 'grip', meshes.controller, frame.getPose(source.gripSpace, space)?.transform.matrix ?? null);
        }
      }
      // A source that left the list takes its boxes with it. Sizes differ only then, so a steady frame builds nothing.
      if (shown.size !== seen) {
        const live = new Set(session.inputSources);
        for (const [source, of] of shown) if (!live.has(source)) { drop(of); shown.delete(source); }
      }
    },
    select(event, space) {
      const pose = event.frame.getPose(event.inputSource.targetRaySpace, space);
      if (!pose) return;
      poseRay(ray, pose.transform.matrix, rig);
      picked = scene.pick(ray, hit, 1) ? hit.object : null;
      if (picked !== null) return;
      if (!floorHit(floor, ray, rig.y)) return;
      // The spot comes under the head, wherever in the room the player stands.
      rig.x += floor[0] - head.position[0];
      rig.z += floor[1] - head.position[2];
    },
    clear() {
      for (const of of shown.values()) drop(of);
      shown.clear();
    },
    get count() { return shown.size; },
    pinching: (source) => shown.get(source)?.pinch ?? false,
    get picked() { return picked; },
  };
}
