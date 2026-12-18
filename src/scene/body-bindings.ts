// Explicit pose copies for games that choose their own sync point. For an automatic copy before each
// frame use Instance.follow. Keep object references so reusing a slot cannot redirect a binding.

import type { Instance } from './instance.ts';
import { fail } from '../core/assert.ts';

/** Body pose reader implemented by zorzajs/physics World. Writes origin xyz followed by quaternion xyzw. */
export interface BodyPoseSource {
  writePose(body: number, out: Float64Array, interpolate: boolean): boolean;
}

/** Where poses go: a Scene. */
export interface BodyPoseTarget {
  readonly transforms: Float32Array;
}

export interface BodyBindings {
  /** Bindings held. */
  readonly count: number;
  /**
   * Binds a dynamic instance to a body: from the next sync the instance takes the body's origin and orientation
   * (its scale stays). Binding an instance again replaces its body. `body` is a physics body (its `id` is used) or
   * a body handle. Handles are not checked here; a dead one is dropped by the next sync.
   */
  bind(instance: Instance, body: number | { readonly id: number }): void;
  /** Removes the instance's binding. False when it had none. */
  unbind(instance: Instance): boolean;
  /** The body bound to the instance, or 0. */
  bodyOf(instance: Instance): number;
  /**
   * Copies every bound body's pose to its instance (interpolated between fixed steps unless `interpolate` is false)
   * and drops each binding whose instance or body is dead. Returns how many it copied.
   */
  sync(scene: BodyPoseTarget, world: BodyPoseSource, interpolate?: boolean): number;
  /** Removes every binding. */
  clear(): void;
}

const handle = (where: string, name: string, v: number): void => {
  if (!(Number.isInteger(v) && v > 0)) fail(`${where}: ${name} is ${v}, not a handle (a positive integer)`);
};

/** An empty table of bindings with room for `capacity` before it grows. */
export function createBodyBindings(capacity = 64): BodyBindings {
  if (!(Number.isInteger(capacity) && capacity > 0)) fail(`createBodyBindings: capacity is ${capacity}, not a positive integer`);
  const instances: Instance[] = [], pose = new Float64Array(7);
  let bodies = new Int32Array(capacity);
  let count = 0;
  /** Index of each bound instance in the arrays. */
  const indexOf = new Map<Instance, number>();

  const removeAt = (i: number): void => {
    indexOf.delete(instances[i]);
    const last = --count;
    if (i !== last) {
      instances[i] = instances[last];
      bodies[i] = bodies[last];
      indexOf.set(instances[i], i);
    }
    instances.pop();
  };

  return {
    get count() { return count; },
    bind(instance, given) {
      const body = typeof given === 'object' && given !== null ? given.id : given;
      if (!instance || !instance._root || typeof instance.alive !== 'boolean') fail('bind: expected an instance of scene.add');
      handle('bind', 'body', body);
      const at = indexOf.get(instance);
      if (at !== undefined) { bodies[at] = body; return; }
      if (count === bodies.length) {
        const grown = new Int32Array(count * 2);
        grown.set(bodies);
        bodies = grown;
      }
      instances[count] = instance;
      bodies[count] = body;
      indexOf.set(instance, count++);
    },
    unbind(instance) {
      const at = indexOf.get(instance);
      if (at === undefined) return false;
      removeAt(at);
      return true;
    },
    bodyOf(instance) {
      const at = indexOf.get(instance);
      return at === undefined ? 0 : bodies[at];
    },
    sync(scene, world, interpolate = true) {
      let copied = 0;
      // Backwards, so a removal moves an already visited binding into the hole.
      for (let i = count - 1; i >= 0; i--) {
        const o = instances[i];
        if (!o.alive || !world.writePose(bodies[i], pose, interpolate)) { removeAt(i); continue; }
        if (o._root.dyn!.transforms !== scene.transforms) fail('sync: the instance belongs to another scene');
        o.position.set(pose[0], pose[1], pose[2]);
        o.quaternion.set(pose[3], pose[4], pose[5], pose[6]);
        copied++;
      }
      return copied;
    },
    clear() {
      indexOf.clear();
      instances.length = count = 0;
    },
  };
}
