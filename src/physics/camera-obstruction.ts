// What stands between a follow camera's anchor and the camera (src/scene/follow-camera.ts ObstructionQuery),
// found with rays: they reach triangle meshes and heightfields, which shapeCast skips. Besides the centre ray along
// the arm, four rays fan out from the anchor to points `radius` either side of the camera's end, across the arm,
// so a post or a ledge beside the line of sight that would clip the camera's near plane stops the camera as well.
// The fan starts at the anchor itself, so a wall right beside the target does not count. The distance reported is
// the nearest hit's, measured along the arm. A ray starting inside a collider hits it at once.
//
// A query, not part of the step: it reads the world and changes nothing but `arm`. Allocation-free per call.

import { fail } from '../core/assert.ts';
import { QueryFilter, RayHit, rayArgs, rayCastArgs, type QueryFilterOptions } from './queries.ts';
import type { World } from './world.ts';

export interface CameraObstructionOptions {
  /** Half-width of the probe at the camera's end, in metres (default 0.2; 0 casts the centre ray alone). */
  radius?: number;
  /** Which colliders block the camera: set excludeBody to the followed body. Default: every collider but sensors. */
  filter?: QueryFilterOptions;
}

/**
 * An obstruction query over `world` for updateFollowCamera. It reads the arm from `arm` (anchor x, y, z, unit
 * direction towards the camera x, y, z, distance to search) and lowers arm[6] to the distance, along the arm, of
 * the nearest hit; it leaves arm[6] when the way is clear.
 */
export function cameraObstruction(world: World, options: CameraObstructionOptions = {}): (arm: Float64Array) => void {
  const radius = options.radius ?? 0.2;
  if (!(typeof radius === 'number' && radius >= 0 && radius < Infinity)) fail(`cameraObstruction: radius is ${radius}, not a finite number of at least 0`);
  const filter = new QueryFilter();
  const given = options.filter ?? {};
  if (given.mask !== undefined) filter.mask = given.mask;
  if (given.excludeBody !== undefined) filter.excludeBody = given.excludeBody;
  if (given.excludeBody2 !== undefined) filter.excludeBody2 = given.excludeBody2;
  if (given.includeSensors !== undefined) filter.includeSensors = given.includeSensors;
  if (given.excludeStatic !== undefined) filter.excludeStatic = given.excludeStatic;
  if (given.excludeDynamic !== undefined) filter.excludeDynamic = given.excludeDynamic;
  const hit = new RayHit();
  return arm => {
    const ox = arm[0], oy = arm[1], oz = arm[2], dx = arm[3], dy = arm[4], dz = arm[5], maxDistance = arm[6];
    if (!(maxDistance > 0)) return;
    // The rays go through rayArgs: computed doubles passed to a call would each be boxed.
    rayArgs[0] = ox; rayArgs[1] = oy; rayArgs[2] = oz; rayArgs[3] = dx; rayArgs[4] = dy; rayArgs[5] = dz; rayArgs[6] = maxDistance;
    let best = maxDistance;
    if (rayCastArgs(world, hit, filter)) best = hit.distance;
    if (radius === 0) { arm[6] = best; return; }
    // Two unit axes across the arm: u level (the arm crossed with +y), v = d × u.
    let ux = -dz, uz = dx;
    let l = Math.sqrt(ux * ux + uz * uz);
    if (!(l > 1e-9)) { ux = 1; uz = 0; l = 1; }
    ux /= l; uz /= l;
    const vx = uz * dy, vy = ux * dz - uz * dx, vz = -ux * dy;
    for (let k = 0; k < 4; k++) {
      const su = k === 0 ? 1 : k === 1 ? -1 : 0, sv = k === 2 ? 1 : k === 3 ? -1 : 0;
      const ex = dx * maxDistance + (su * ux + sv * vx) * radius;
      const ey = dy * maxDistance + sv * vy * radius;
      const ez = dz * maxDistance + (su * uz + sv * vz) * radius;
      const length = Math.sqrt(ex * ex + ey * ey + ez * ez);
      rayArgs[0] = ox; rayArgs[1] = oy; rayArgs[2] = oz; rayArgs[3] = ex; rayArgs[4] = ey; rayArgs[5] = ez; rayArgs[6] = length;
      // Along the arm, a hit at distance t on this ray lies t · maxDistance / length from the anchor.
      if (rayCastArgs(world, hit, filter)) best = Math.min(best, hit.distance * (maxDistance / length));
    }
    arm[6] = best;
  };
}
