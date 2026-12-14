// The same path driver and geometric checks for every adapter.
import type { PhysicsAdapter } from './runner.ts';
import { STEP, type CharacterSpec, type PScene } from './scenes.ts';
import { qmul, qrot, type Q4 } from './geometry.ts';
import { solidOf } from './overlap.ts';
import { insideBounds, surfaceDepth, surfaceIndex, underSurface } from './surface.ts';

/** x, y, z, grounded (0/1). */
export function characterCourse(a: PhysicsAdapter, spec: CharacterSpec) {
  const state = new Float64Array(4);
  a.characterState!(state);
  let next = 0, pushTime = 0, vy = 0, maxPushExcess = 0, missedClimbs = 0, fell = false;
  return {
    move() {
      const goal = spec.path[next];
      const dx = goal ? goal.x - state[0] : 0, dz = goal ? goal.z - state[2] : 0;
      const scale = Math.min(1, spec.speed * STEP / (Math.hypot(dx, dz) || 1));
      vy = (state[3] ? 0 : vy) - 9.81 * STEP;
      a.moveCharacter!(scale * dx, vy * STEP, scale * dz);
    },
    observe() {
      a.characterState!(state);
      if (!state.every(Number.isFinite)) throw new Error('non-finite character state');
      const foot = state[1] - spec.halfHeight - spec.radius;
      if (foot < -spec.skin * 2) fell = true;
      const goal = spec.path[next];
      if (!goal) return;
      if (goal.push) {
        maxPushExcess = Math.max(maxPushExcess, foot - goal.push.maxFootY);
        pushTime++;
        if (pushTime >= Math.ceil(goal.push.seconds / STEP)) { pushTime = 0; next++; }
      } else if (Math.hypot(goal.x - state[0], goal.z - state[2]) <= spec.reach) {
        if (goal.climb !== undefined && foot < goal.climb - 2 * spec.skin) missedClimbs++;
        next++;
      }
    },
    result() {
      const finished = next === spec.path.length;
      return { waypoints: next, total: spec.path.length, finished, missedClimbs, maxPushExcess, fell,
        position: Array.from(state.subarray(0, 3)), grounded: !!state[3],
        pass: finished && !fell && !missedClimbs && !maxPushExcess && !!state[3] };
    },
  };
}

export function surfaceChecks(a: PhysicsAdapter, scene: PScene, measureDepth: boolean) {
  const surface = surfaceIndex(scene)!;
  const pose = new Float64Array(7);
  let outside = 0, below = 0, deepest = 0;
  for (const [i, body] of scene.bodies.entries()) {
    if (!body.dynamic) continue;
    a.pose(i, pose);
    if (!pose.every(Number.isFinite)) throw new Error(`non-finite pose for body ${i}`);
    if (!insideBounds(surface, pose[0], pose[2])) outside++;
    else if (underSurface(surface, pose[0], pose[1], pose[2])) below++;
    if (measureDepth) deepest = Math.max(deepest, surfaceDepth(surface, solidOf(body.shape, pose)));
  }
  return { outside, below, maxSurfaceDepthMm: measureDepth ? deepest * 1000 : undefined, pass: !outside && !below };
}

/** A and B started with a common axis. Recover their turns from the original poses, then decompose B relative to A. */
export function ragdollErrors(scene: PScene, rotations: Float64Array) {
  const conjugate = (q: Q4): Q4 => [-q[0], -q[1], -q[2], q[3]];
  const turns = scene.bodies.map((b, i) => qmul(rotations.subarray(4 * i, 4 * i + 4), conjugate(b.q)));
  let swingError = 0, twistError = 0;
  for (const j of scene.joints) {
    const rel = qmul(conjugate(turns[j.a]), turns[j.b]);
    const axis = j.axis!;
    const b = qrot(rel, axis);
    const swing = Math.acos(Math.max(-1, Math.min(1, axis[0] * b[0] + axis[1] * b[1] + axis[2] * b[2])));
    const sin = rel[0] * axis[0] + rel[1] * axis[1] + rel[2] * axis[2];
    const twist = 2 * Math.atan2(rel[3] < 0 ? -sin : sin, Math.abs(rel[3]));
    const low = j.type === 'hinge' ? j.lower! : -j.twist!;
    const high = j.type === 'hinge' ? j.upper! : j.twist!;
    swingError = Math.max(swingError, swing - (j.cone ?? 0));
    twistError = Math.max(twistError, low - twist, twist - high);
  }
  return { swingError, twistError };
}
