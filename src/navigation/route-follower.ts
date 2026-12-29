// Walks a CharacterController of zorzajs/physics along the routes of a finder: each step moves towards the next
// waypoint over XZ and leaves height to gravity and the controller. The route is copied, so the finder may serve
// others while the character walks. A link is not walked: the follower stops at its start and names it, the game moves
// the character across, and finishLink() goes on. The controller is imported as a type only: a game that only finds routes does not
// load the physics engine.

import { fail } from '../core/assert.ts';
import type { CharacterController } from '../physics/character.ts';
import { NavMeshArrays, REACH } from './nav-mesh.ts';
import type { Route, RouteCosts, RouteFinder } from './route-finder.ts';

/** A waypoint this close in XZ counts as reached, m. */
const ARRIVE = 0.02;
/** Coming this much closer to the next waypoint counts as progress, m. */
const PROGRESS = 0.05;
/** A route taken again starts this far back towards where the character came from, m. */
const BACK = 1e-3;

/** What `new RouteFollower(character, finder, options)` takes. @experimental */
export interface RouteFollowerOptions {
  /** Walking speed, m/s, above 0. */
  readonly speed: number;
  /** Seconds without coming closer to the next waypoint after which `stuck` is set, above 0. @default 1 */
  readonly stuckAfter?: number;
  /** How this walker weighs areas and links, for every route it takes. */
  readonly costs?: RouteCosts;
}

/** Steers one character controller to a goal. @experimental */
export class RouteFollower {
  readonly character: CharacterController;
  readonly finder: RouteFinder;
  #speed = 0;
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
  /**
   * The link the character stands at the start of, as a place in the mesh's links, or −1. While it is 0 or more,
   * {@link RouteFollower.step} leaves the character alone: the game plays the jump and calls
   * {@link RouteFollower.finishLink}.
   */
  link = -1;
  /** How this walker weighs areas and links. Read at each route it takes. */
  costs: RouteCosts | undefined;
  readonly #mesh: NavMeshArrays;
  #points: Float64Array;
  #portals: Int32Array;
  #links: Int32Array;
  #crossed = 0;
  readonly #goal = new Float64Array(3);
  readonly #feet = new Float64Array(3);
  #revision = 0;
  #fall = 0;
  #best = Infinity;
  #since = 0;
  /** x, z of where the character was before the last step that moved it over the floor. */
  readonly #before = new Float64Array(2).fill(Number.NaN);

  constructor(character: CharacterController, finder: RouteFinder, options: RouteFollowerOptions) {
    const stuckAfter = options?.stuckAfter ?? 1;
    this.speed = options?.speed as number;
    if (!(stuckAfter > 0 && stuckAfter < Infinity)) fail(`route follower: stuckAfter must be positive, not ${stuckAfter}`);
    this.character = character;
    this.finder = finder;
    this.stuckAfter = stuckAfter;
    this.#mesh = finder.mesh as NavMeshArrays;
    this.#points = new Float64Array(finder.route.waypoints.length);
    this.#portals = new Int32Array(finder.route.portals.length);
    this.#links = new Int32Array(finder.route.links.length);
    this.costs = options.costs;
  }

  /** Walking speed, m/s, above 0. */
  get speed(): number { return this.#speed; }
  set speed(speed: number) {
    if (!(speed > 0 && speed < Infinity)) fail(`route follower: speed must be positive, not ${speed}`);
    this.#speed = speed;
  }

  /** True once there is nothing left to walk. */
  get done(): boolean { return this.next >= this.count; }

  /**
   * Takes the route from where the character stands to `goal` (x, y, z). The returned object is the finder's, which
   * its next query rewrites.
   */
  goTo(goal: ArrayLike<number>): Route {
    // A refused goal leaves the one in hand: a later door change plans towards it.
    for (let k = 0; k < 3; k++) if (!(Math.abs(goal[k]) <= REACH)) fail(`route follower: the goal must be three numbers within ${REACH} m`);
    for (let k = 0; k < 3; k++) this.#goal[k] = goal[k];
    return this.#plan();
  }

  /** Forgets the route: the character stays where it is. */
  stop(): void {
    this.next = this.count = 0;
    this.link = -1;
    this.stuck = false;
    this.reachable = true;
  }

  /** Goes on from the far end of {@link RouteFollower.link}, once the game has moved the character there. */
  finishLink(): void {
    if (this.link < 0) return;
    this.link = -1;
    this.next++;
    // A door that changed meanwhile is looked at by the next step, and the character is no longer where it walked.
    this.#before.fill(Number.NaN);
    this.#fall = 0;
    this.#progress();
  }

  /** One frame of walking, before world.step(). `gravity` is the downward acceleration, m/s². */
  step(dt: number, gravity = 9.81): void {
    if (this.link >= 0) return;
    const mesh = this.#mesh;
    if (mesh.revision !== this.#revision && this.count > 0) {
      this.#revision = mesh.revision;
      // An unreachable goal may have opened up; a route is taken again when a door on it has closed. A character that
      // has arrived stays where it is, pushed or not.
      let again = !this.reachable;
      for (let i = 0; i < this.#crossed && !again && !this.done; i++) again = mesh.closed[this.#portals[i]] === 1;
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
    const x = c.position.x, z = c.position.z;
    c.move(dx, -(this.#fall + gravity * dt) * dt, dz, dt);
    if (Math.abs(c.position.x - x) > 1e-6 || Math.abs(c.position.z - z) > 1e-6) { this.#before[0] = x; this.#before[1] = z; }
    if (this.next >= this.count) return;
    // Arrival is read from where the character ended up: a blocked move does not skip a waypoint.
    const tx = this.#points[this.next * 3] - c.position.x, tz = this.#points[this.next * 3 + 2] - c.position.z;
    const d = Math.sqrt(tx * tx + tz * tz);
    if (d <= ARRIVE) {
      // A link starts here: the game takes it, then finishLink() counts its far end as next.
      const link = this.#links[this.next];
      if (link >= 0 && this.next + 1 < this.count) this.link = link;
      else this.next++;
      this.#progress();
    }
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
    // A character can stand exactly on the corner of a door that has just closed, which floor on both sides shares.
    // Where it came from tells the side.
    const bx = this.#before[0] - feet[0], bz = this.#before[1] - feet[2], back = Math.sqrt(bx * bx + bz * bz);
    if (back > 0) {
      const t = Math.min(1, BACK / back);
      feet[0] += bx * t; feet[2] += bz * t;
    }
    const route = this.finder.find(feet, this.#goal, this.costs);
    // A route with links can outgrow what the finder began with.
    if (route.count * 3 > this.#points.length) this.#points = new Float64Array(route.waypoints.length);
    if (route.count > this.#links.length) this.#links = new Int32Array(route.links.length);
    if (route.portalCount > this.#portals.length) this.#portals = new Int32Array(route.portals.length);
    for (let i = 0; i < route.count; i++) this.#links[i] = route.links[i];
    for (let i = 0; i < route.count * 3; i++) this.#points[i] = route.waypoints[i];
    for (let i = 0; i < route.portalCount; i++) this.#portals[i] = route.portals[i];
    this.#crossed = route.portalCount;
    this.count = route.count;
    // The first waypoint is the start itself, unless the character stands off the mesh and has to get back to it.
    this.next = route.startMoved > 0.1 ? 0 : 1;
    // Standing at a link's start already.
    this.link = this.next === 1 && this.#links[0] >= 0 && route.count > 1 ? this.#links[0] : -1;
    if (this.link >= 0) this.next = 0;
    this.reachable = route.status === 'found';
    this.#revision = this.#mesh.revision;
    this.#progress();
    return route;
  }
}
