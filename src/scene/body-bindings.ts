// Bodies bound to dynamic instances: a table the game fills when it spawns a simulated object, and one call per
// frame that copies every bound body's pose to its instance through Scene.syncBody. Both handles are
// generation-checked where they are read (the scene's slot, and the world's body: ARCHITECTURE §12), so a binding
// whose instance was despawned or whose body was destroyed fails its copy and is dropped in that same call: it never
// moves an instance that reused the slot, and a body that reused a slot never moves the old instance.
//
// bind and unbind may grow the table; sync allocates nothing.

import { fail } from '../core/assert.ts';

/** Body pose reader implemented by zorzajs/physics World. Writes origin xyz followed by quaternion xyzw. */
export interface BodyPoseSource {
  writePose(body: number, out: Float64Array, interpolate: boolean): boolean;
}

/** Where poses go: a Scene. */
export interface BodyPoseTarget {
  syncBody(handle: number, world: BodyPoseSource, body: number, interpolate?: boolean): boolean;
}

export interface BodyBindings {
  /** Bindings held. */
  readonly count: number;
  /**
   * Binds a dynamic instance to a body: from the next sync the instance takes the body's origin and orientation
   * (its scale stays). Binding an instance again replaces its body. `body` is a physics body (its `id` is used) or
   * a body handle. Handles are not checked here; a dead one is dropped by the next sync.
   */
  bind(instance: number, body: number | { readonly id: number }): void;
  /** Removes the instance's binding. False when it had none. */
  unbind(instance: number): boolean;
  /** The body bound to the instance, or 0. */
  bodyOf(instance: number): number;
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
  let instances = new Int32Array(capacity), bodies = new Int32Array(capacity);
  let count = 0;
  /** Index of each bound instance in the arrays. */
  const indexOf = new Map<number, number>();

  const removeAt = (i: number): void => {
    indexOf.delete(instances[i]);
    const last = --count;
    if (i !== last) {
      instances[i] = instances[last];
      bodies[i] = bodies[last];
      indexOf.set(instances[i], i);
    }
  };

  return {
    get count() { return count; },
    bind(instance, given) {
      const body = typeof given === 'object' && given !== null ? given.id : given;
      handle('bind', 'instance', instance);
      handle('bind', 'body', body);
      const at = indexOf.get(instance);
      if (at !== undefined) { bodies[at] = body; return; }
      if (count === instances.length) {
        const grownInstances = new Int32Array(count * 2), grownBodies = new Int32Array(count * 2);
        grownInstances.set(instances); grownBodies.set(bodies);
        instances = grownInstances; bodies = grownBodies;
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
        if (scene.syncBody(instances[i], world, bodies[i], interpolate)) copied++;
        else removeAt(i);
      }
      return copied;
    },
    clear() {
      indexOf.clear();
      count = 0;
    },
  };
}
