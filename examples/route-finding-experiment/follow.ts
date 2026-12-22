// Walks a CharacterController along a route: each step moves towards the next waypoint over XZ and leaves height to
// gravity and the controller. The route is copied, so the finder may be asked again while the character walks.

import { fail } from '../../src/core/assert.ts';
import type { CharacterController } from '../../src/physics/character.ts';
import type { Route } from './route-finder.ts';

/** A waypoint this close in XZ counts as reached, m. */
const ARRIVE = 0.02;

/** Steers one character controller along a copy of a route. */
export class RouteFollower {
  readonly character: CharacterController;
  /** Walking speed, m/s. */
  speed: number;
  /** The waypoint being walked to; `count` once the route is done. */
  next = 0;
  count = 0;
  #points = new Float64Array(0);
  #fall = 0;

  constructor(character: CharacterController, speed: number) {
    if (!(speed > 0 && speed < Infinity)) fail(`route follower: speed must be positive, not ${speed}`);
    this.character = character;
    this.speed = speed;
  }

  get done(): boolean { return this.next >= this.count; }

  /** Takes a new route, from wherever the character is. Allocates only for a longer route than any before. */
  follow(route: Route): void {
    const n = route.count * 3;
    if (this.#points.length < n) this.#points = new Float64Array(n);
    for (let i = 0; i < n; i++) this.#points[i] = route.waypoints[i];
    this.count = route.count;
    // The first waypoint is the start itself.
    this.next = Math.min(1, route.count);
  }

  /** One frame of walking, before world.step(). `gravity` is the downward acceleration, m/s². */
  step(dt: number, gravity = 9.81): void {
    const c = this.character;
    let dx = 0, dz = 0;
    if (this.next < this.count) {
      const tx = this.#points[this.next * 3] - c.position.x, tz = this.#points[this.next * 3 + 2] - c.position.z;
      const d = Math.sqrt(tx * tx + tz * tz), stride = this.speed * dt;
      // A move ends at a corner at the latest, so the corner is walked and not cut.
      if (d > stride) { dx = (tx / d) * stride; dz = (tz / d) * stride; }
      else { dx = tx; dz = tz; }
    }
    this.#fall = c.grounded ? 0 : this.#fall + gravity * dt;
    c.move(dx, -(this.#fall + gravity * dt) * dt, dz, dt);
    // Arrival is read from where the character ended up: a blocked move does not skip a waypoint.
    if (this.next < this.count) {
      const tx = this.#points[this.next * 3] - c.position.x, tz = this.#points[this.next * 3 + 2] - c.position.z;
      if (tx * tx + tz * tz <= ARRIVE * ARRIVE) this.next++;
    }
  }
}
