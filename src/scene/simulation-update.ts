// One frame of a simulated game in the usual order, as an update callback for engine.start or engine.frame:
// snapshot input, run the game's own logic, advance the world's fixed-step accumulator once, copy the interpolated
// poses of bound bodies to their instances, let the game read the step's events, then move the follow camera.
// The engine draws after the callback returns. Each piece is also usable alone (input.beginFrame, world.step,
// BodyBindings.sync, updateFollowCamera) by a game that owns its loop; this runs exactly those calls.
//
// Structural types only: nothing here imports zorzajs/physics or zorzajs/input. Allocation-free per frame.

import { fail } from '../core/assert.ts';
import type { BodyBindings, BodyPoseSource, BodyPoseTarget } from './body-bindings.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { updateFollowCamera, type FollowCamera, type ObstructionQuery } from './follow-camera.ts';

/** A world the sequence steps and reads poses from: zorzajs/physics World. */
export interface SimulatedWorld extends BodyPoseSource {
  /** Advances by dt seconds of real time in fixed steps. */
  step(dt: number): void;
}

export interface SimulationUpdateOptions {
  /** Where bound bodies' poses go: the Scene being drawn. */
  scene: BodyPoseTarget;
  world: SimulatedWorld;
  /** Snapshotted first each frame: zorzajs/input's Input. */
  input?: { beginFrame(): void };
  /** Bodies bound to instances, synced after the step. */
  bindings?: BodyBindings;
  /** Copy poses interpolated between fixed steps (default true), or as of the last step. */
  interpolate?: boolean;
  /** The game's logic before the step: read input, apply forces and impulses. */
  update?: (dt: number, time: number) => void;
  /**
   * After the step and the pose copy: read world.events (the step cleared the previous frame's), react. A body bound
   * here is copied from the next frame on, so spawn its instance at the body's pose.
   */
  afterStep?: (dt: number, time: number) => void;
  /** A follow camera moved last, after the game has seen the step. */
  follow?: {
    rig: FollowCamera;
    camera: Camera;
    /**
     * A body to follow (its pose, interpolated as `interpolate` says), or a function that writes the target's pose
     * (x, y, z, qx, qy, qz, qw) into `out` and returns false to leave the camera where it is this frame.
     */
    target: number | ((out: Float64Array) => boolean);
    obstruction?: ObstructionQuery | null;
  };
}

/** The update callback running one frame of `options` (pass it to engine.start or engine.frame). */
export function createSimulationUpdate(options: SimulationUpdateOptions): (dt: number, time: number) => void {
  const { scene, world, input, bindings, update, afterStep, follow } = options;
  if (!world || typeof world.step !== 'function' || typeof world.writePose !== 'function') fail('createSimulationUpdate: world has no step and writePose');
  if (!scene || !(scene.transforms instanceof Float32Array)) fail('createSimulationUpdate: expected a scene');
  const interpolate = options.interpolate !== false;
  const pose = new Float64Array(7);
  if (follow) {
    const t = follow.target;
    if (!(typeof t === 'function' || (Number.isInteger(t) && t > 0))) fail('createSimulationUpdate: follow.target is neither a body handle nor a function');
  }
  return (dt, time) => {
    input?.beginFrame();
    update?.(dt, time);
    world.step(dt);
    bindings?.sync(scene, world, interpolate);
    afterStep?.(dt, time);
    if (follow) {
      const t = follow.target;
      const ok = typeof t === 'function' ? t(pose) : world.writePose(t, pose, interpolate);
      if (ok) updateFollowCamera(follow.rig, follow.camera, pose, dt, follow.obstruction);
    }
  };
}
