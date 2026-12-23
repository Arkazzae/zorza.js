// Walks a CharacterController of zorzajs/physics along the routes of a finder: each step moves towards the next
// waypoint over XZ and leaves height to gravity and the controller. The route is copied, so the finder may serve
// others while the character walks. The controller is imported as a type only: a game that only finds routes does not
// load the physics engine.

import { fail } from '../core/assert.ts';
import type { CharacterController } from '../physics/character.ts';
import { NavMeshArrays } from './nav-mesh.ts';
import type { Route, RouteFinder } from './route-finder.ts';

/** A waypoint this close in XZ counts as reached, m. */
const ARRIVE = 0.02;
/** Coming this much closer to the next waypoint counts as progress, m. */
const PROGRESS = 0.05;

/** What `new RouteFollower(character, finder, options)` takes. @experimental */
export interface RouteFollowerOptions {
  /** Walking speed, m/s, above 0. */
  readonly speed: number;
  /** Seconds without coming closer to the next waypoint after which `stuck` is set, above 0. @default 1 */
  readonly stuckAfter?: number;
}

/** Steers one character controller to a goal. @experimental */
export class RouteFollower {
  readonly character: CharacterController;
  readonly finder: RouteFinder;
  /** Walking speed, m/s. */
  speed: number;
  readonly stuckAfter: number;
  /** The waypoint being walked to; `count` once the route is done. */
  next = 0;
  count = 0;
  /** False while the goal cannot be reached and the character walks to the nearest point instead. */
  reachable = true;
  /** True while the character has not come closer to the next waypoint for `stuckAfter` seconds. It keeps trying. */
  stuck = false;
  /** Routes taken because a door changed. */
  replans = 0;
  readonly #mesh: NavMeshArrays;
  readonly #points: Float64Array;
  readonly #portals: Int32Array;
  #crossed = 0;
  readonly #goal = new Float64Array(3);
  readonly #feet = new Float64Array(3);
  #revision = 0;
  #fall = 0;
  #best = Infinity;
  #since = 0;

  constructor(character: CharacterController, finder: RouteFinder, options: RouteFollowerOptions) {
    const speed = options?.speed, stuckAfter = options?.stuckAfter ?? 1;
    if (!(speed > 0 && speed < Infinity)) fail(`route follower: speed must be positive, not ${speed}`);
    if (!(stuckAfter > 0 && stuckAfter < Infinity)) fail(`route follower: stuckAfter must be positive, not ${stuckAfter}`);
    this.character = character;
    this.finder = finder;
    this.speed = speed;
    this.stuckAfter = stuckAfter;
    this.#mesh = finder.mesh as NavMeshArrays;
    this.#points = new Float64Array(finder.route.waypoints.length);
    this.#portals = new Int32Array(finder.route.portals.length);
  }

  /** True once there is nothing left to walk. */
  get done(): boolean { return this.next >= this.count; }

  /**
   * Takes the route from where the character stands to `goal` (x, y, z). The returned object is the finder's, which
   * its next query rewrites.
   */
  goTo(goal: ArrayLike<number>): Route {
    for (let k = 0; k < 3; k++) this.#goal[k] = goal[k];
    return this.#plan();
  }

  /** Forgets the route: the character stays where it is. */
  stop(): void {
    this.next = this.count = 0;
    this.stuck = false;
    this.reachable = true;
  }

  /** One frame of walking, before world.step(). `gravity` is the downward acceleration, m/s². */
  step(dt: number, gravity = 9.81): void {
    const mesh = this.#mesh;
    if (mesh.revision !== this.#revision && this.count > 0) {
      this.#revision = mesh.revision;
      // An unreachable goal may have opened up; a route is taken again when a door on it has closed.
      let again = !this.reachable;
      for (let i = 0; i < this.#crossed && !again; i++) again = mesh.closed[this.#portals[i]] === 1;
      if (again) { this.replans++; this.#plan(); }
    }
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
    if (this.next >= this.count) return;
    // Arrival is read from where the character ended up: a blocked move does not skip a waypoint.
    const tx = this.#points[this.next * 3] - c.position.x, tz = this.#points[this.next * 3 + 2] - c.position.z;
    const d = Math.sqrt(tx * tx + tz * tz);
    if (d <= ARRIVE) { this.next++; this.#progress(); }
    else if (d < this.#best - PROGRESS) { this.#best = d; this.#since = 0; this.stuck = false; }
    else if ((this.#since += dt) >= this.stuckAfter) this.stuck = true;
  }

  #progress(): void {
    this.#best = Infinity;
    this.#since = 0;
    this.stuck = false;
  }

  #plan(): Route {
    const c = this.character, feet = this.#feet;
    feet[0] = c.position.x; feet[1] = c.position.y - c.shape.boundingRadius; feet[2] = c.position.z;
    const route = this.finder.find(feet, this.#goal);
    for (let i = 0; i < route.count * 3; i++) this.#points[i] = route.waypoints[i];
    for (let i = 0; i < route.portalCount; i++) this.#portals[i] = route.portals[i];
    this.#crossed = route.portalCount;
    this.count = route.count;
    // The first waypoint is the start itself, unless the character stands off the mesh and has to get back to it.
    this.next = route.startMoved > 0.1 ? 0 : 1;
    this.reachable = route.status === 'found';
    this.#revision = this.#mesh.revision;
    this.#progress();
    return route;
  }
}
