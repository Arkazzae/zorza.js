// Which interval each animated instance gets (AnimWorld.setInterval), from how tall it stands in the views. The world
// holds poses; this chooses how often. Nothing here runs unless a game creates a throttle and calls update.
//
// The rate comes from distance and projection alone, never from whether a view sees the instance: a character that
// casts its shadow into the picture from outside it keeps the rate its distance gives. What the views see decides one
// thing only: an instance that enters them takes a fresh pose at once.

import { fail } from '../core/assert.ts';
import type { AnimInstance } from './world.ts';

/** Instances that stand lower than `height` (a fraction of the view's height) get a new pose every `interval` updates. */
export interface AnimThrottleStep {
  readonly height: number;
  readonly interval: number;
}

/** What the throttle reads of a view: the engine's Camera has this shape. */
export interface AnimThrottleView {
  readonly position: ArrayLike<number>;
  readonly target: ArrayLike<number>;
  readonly projection: 'perspective' | 'orthographic';
  readonly fovY: number;
  /** Orthographic: the view volume's height in world units. */
  readonly height: number;
  readonly aspect: number;
  /** A camera with a safe area draws off centre; its view is then taken as twice as wide and high. */
  readonly safeArea?: object;
}

export interface AnimThrottleOptions {
  /**
   * The steps, in falling height and rising interval. The defaults keep an instance taller than a tenth of the view
   * at full rate. A held walk lags its full-rate pose by up to about 0.025 × the instance's height per update held
   * (at 60 updates a second), which is what sets how low to go.
   * @default [{ height: 0.1, interval: 2 }, { height: 0.05, interval: 3 }, { height: 0.025, interval: 4 }]
   */
  readonly steps?: readonly AnimThrottleStep[];
}

/** An instance of an animation world, or a model in a scene (scene.add of a loaded model with a skeleton). */
export type AnimThrottleTarget = AnimInstance | { readonly alive: boolean };

export interface AnimThrottle {
  /**
   * Puts an instance under the throttle. Its height is that of its joints now, times its world scale; joints at one
   * point give none, and it keeps the full rate. Load time; a removed one leaves by itself.
   */
  add(target: AnimThrottleTarget): void;
  /** Takes it out and back to a new pose every update. No-op when it is not under the throttle. */
  remove(target: AnimThrottleTarget): void;
  /**
   * Sets every instance's interval for the views about to be drawn: the largest need of them. Call it once a frame,
   * after the cameras moved and before the animation update (for scene models: in the frame callback). No allocation.
   */
  update(views: AnimThrottleView | readonly AnimThrottleView[]): void;
  /** Gives every instance a fresh pose on the next animation update: after a camera cut or a teleport. */
  reset(): void;
  /** Instances under the throttle. */
  readonly count: number;
}

/** An instance that keeps its rate until it is this much lower than a step's height, so it does not flap at one. */
const MARGIN = 0.9;

const DEFAULT_STEPS: readonly AnimThrottleStep[] = [
  { height: 0.1, interval: 2 }, { height: 0.05, interval: 3 }, { height: 0.025, interval: 4 },
];

interface Entry {
  readonly target: AnimThrottleTarget;
  readonly inst: AnimInstance;
  /** The joints' box in model space: centre and height (its largest side). */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly height: number;
  /** A view saw it on the last update. */
  seen: boolean;
}

function instanceOf(target: AnimThrottleTarget): AnimInstance {
  if ('skeleton' in target) return target;
  const inst = (target as { readonly _anim?: AnimInstance | null })._anim;
  if (!inst) fail('anim throttle: the target is neither an animation instance nor a model with a skeleton');
  return inst;
}

export function createAnimThrottle(options: AnimThrottleOptions = {}): AnimThrottle {
  const steps = options.steps ?? DEFAULT_STEPS;
  for (let i = 0; i < steps.length; i++) {
    const { height, interval } = steps[i];
    if (!(height > 0 && height < Infinity && Number.isSafeInteger(interval) && interval >= 1)) {
      fail(`anim throttle: step ${i} needs a height above 0 and a whole interval of at least 1, not ${height} and ${interval}`);
    }
    if (i > 0 && !(height < steps[i - 1].height && interval > steps[i - 1].interval)) {
      fail(`anim throttle: step ${i} must be lower than the one before and have a longer interval`);
    }
  }
  const limits = Float64Array.from(steps, (s) => s.height);
  const intervals = Int32Array.from(steps, (s) => s.interval);
  const entries: Entry[] = [];
  // The instance's centre in world space, its height there and the largest of its heights on screen: arrays, so no
  // number is boxed between the loops.
  const at = new Float64Array(5);

  const intervalAt = (): number => {
    let n = 1;
    for (let i = 0; i < limits.length && at[4] < limits[i]; i++) n = intervals[i];
    return n;
  };

  const drop = (i: number): void => {
    const last = entries.pop()!;
    if (i < entries.length) entries[i] = last;
  };

  /** Whether the view's cone (its frustum's circumscribed one) reaches the sphere at `at`; raises at[4] to its height. */
  const measure = (view: AnimThrottleView): boolean => {
    const p = view.position, t = view.target;
    let fx = t[0] - p[0], fy = t[1] - p[1], fz = t[2] - p[2];
    const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    const vx = at[0] - p[0], vy = at[1] - p[1], vz = at[2] - p[2];
    const d2 = vx * vx + vy * vy + vz * vz, along = vx * fx + vy * fy + vz * fz;
    const perp = Math.sqrt(Math.max(0, d2 - along * along));
    const radius = at[3], wide = Math.sqrt(1 + view.aspect * view.aspect);
    // A safe area moves the centre of projection, at most to an edge: twice the angle holds any.
    const slack = view.safeArea === undefined ? 1 : 2;
    let on: number, inside: boolean;
    if (view.projection === 'perspective') {
      const half = Math.tan(view.fovY * 0.5);
      const spread = half * wide * slack, cos = 1 / Math.sqrt(1 + spread * spread);
      inside = (perp - along * spread) * cos <= radius;
      on = at[3] / (half * Math.max(Math.sqrt(d2), 1e-6));
    } else {
      inside = perp <= view.height * 0.5 * wide * slack + radius && along >= -radius;
      on = 2 * at[3] / view.height;
    }
    if (on > at[4]) at[4] = on;
    return inside;
  };

  return {
    get count() { return entries.length; },
    add(target) {
      const inst = instanceOf(target);
      for (let i = 0; i < entries.length; i++) if (entries[i].inst === inst) return;
      const m = inst.model, n = inst.skeleton.jointCount;
      let x0 = m[3], x1 = m[3], y0 = m[7], y1 = m[7], z0 = m[11], z1 = m[11];
      for (let j = 1; j < n; j++) {
        const x = m[j * 12 + 3], y = m[j * 12 + 7], z = m[j * 12 + 11];
        if (x < x0) x0 = x; else if (x > x1) x1 = x;
        if (y < y0) y0 = y; else if (y > y1) y1 = y;
        if (z < z0) z0 = z; else if (z > z1) z1 = z;
      }
      // Joints at one point (a single animated node: a fan, a door) say nothing of the size: full rate.
      const height = Math.max(x1 - x0, y1 - y0, z1 - z0) || Infinity;
      entries.push({ target, inst, x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: (z0 + z1) / 2, height, seen: false });
    },
    remove(target) {
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].target !== target) continue;
        (entries[i].inst as { interval: number }).interval = 1;
        drop(i);
        return;
      }
    },
    reset() {
      for (let i = 0; i < entries.length; i++) entries[i].inst.dirty = true;
    },
    update(views) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i], inst = e.inst;
        if (!inst.alive || !e.target.alive) { drop(i); continue; }
        // The centre through the instance's world transform (position, scale, quaternion).
        const w = inst.world, s = w[3], x = e.x * s, y = e.y * s, z = e.z * s;
        const qx = w[4], qy = w[5], qz = w[6], qw = w[7];
        const cx = 2 * (qy * z - qz * y), cy = 2 * (qz * x - qx * z), cz = 2 * (qx * y - qy * x);
        at[0] = w[0] + x + qw * cx + (qy * cz - qz * cy);
        at[1] = w[1] + y + qw * cy + (qz * cx - qx * cz);
        at[2] = w[2] + z + qw * cz + (qx * cy - qy * cx);
        at[3] = e.height * Math.abs(s) * 0.5;
        at[4] = 0;
        let seen = false;
        if (Array.isArray(views)) {
          for (let v = 0; v < views.length; v++) if (measure((views as readonly AnimThrottleView[])[v])) seen = true;
        } else seen = measure(views as AnimThrottleView);
        const was = inst.interval;
        let next = intervalAt();
        if (next > was) {
          at[4] /= MARGIN;
          next = Math.max(was, intervalAt());
        }
        // Came closer, or into view: the pose it holds may not be shown.
        if (next < was || (seen && !e.seen)) inst.dirty = true;
        e.seen = seen;
        (inst as { interval: number }).interval = next;
      }
    },
  };
}
