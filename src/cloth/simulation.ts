// All cloths of a scene, the air between them and the bodies that move through. A world is stepped with fixed steps, all
// cloths through the same small steps, so that they can push one another. Same input, same motion.
import { assertFiniteArray, fail } from '../core/assert.ts';
import { Air } from './air.ts';
import { Cloth, type ClothDef } from './cloth.ts';
import { ClothCapsule, Contacts } from './contact.ts';
import { cross } from './crossing.ts';
import { type ClothBudget, type ClothView, Levels } from './detail.ts';
import { Grid, Pairs } from './layers.ts';
import { PhysicsContacts, type PhysicsOptions } from './physics-contact.ts';
import type { Net, Pace } from './solve.ts';

/** Timing, forces and simulation budget shared by the sheets of a world. */
export interface ClothWorldOptions extends PhysicsOptions {
  /** Length of a fixed step, s. @default 1 / 60 */
  readonly timestep?: number;
  /** Small steps in each, an even number: more makes cloth stretch less and costs as much more. @default 12 */
  readonly substeps?: number;
  /** Maximum fixed steps per call. After a pause, overdue time is dropped. @default 4 */
  readonly maxStepsPerCall?: number;
  /** Acceleration in m/s². @default [0, -9.81, 0] */
  readonly gravity?: ArrayLike<number>;
  /** Wind velocity in m/s, added to each cloth's own wind. @default [0, 0, 0] */
  readonly wind?: ArrayLike<number>;
  /** Strength of the world's gusts, from 0 (steady) to 1. @default 0.5 */
  readonly gust?: number;
  /** Frequency of the main gust wave in Hz. @default 0.4 */
  readonly gustFrequency?: number;
  /** Height of the floor under all cloths, m. @default -Infinity */
  readonly floor?: number;
  /** Seed for gusts and eddies, a signed or unsigned 32-bit integer. @default 1 */
  readonly seed?: number;
  /** Points that may move at once, see `ClothBudget`. @default Infinity */
  readonly points?: number;
  /**
   * Whether cloth that no body is near takes every second step, twice as long, and is drawn in between. True if left out:
   * it saves half of its time, and the cloth stretches a little more.
   * @default true
   */
  readonly alternate?: boolean;
}

/** No point goes faster than this, m/s. */
const fastest = 14;
/** The folds are far softer than the threads: every fourth small step is enough for them. */
const foldEvery = 4;
/** Friction of cloth on cloth. */
const layerFriction = 0.3;
/** A body that is further from where it was than this has been put there, m for each step. */
const jump = 0.6;
/**
 * A cloth takes every step while a body is this close to it, m, and for this many seconds after contact.
 * Above 2 m/s only an open sheet with wide cells can still alternate. In a gale long steps tore fine hems into each other.
 */
const closeBy = 0.3, settling = 1.2, flying = 2;

// development only {
const warned = new WeakSet<Cloth>();
// } development only

/** Cloths that share air, colliders and a fixed step. */
export class ClothWorld {
  readonly cloths: Cloth[] = [];
  /** @internal */ readonly air: Air;
  readonly timestep: number;
  readonly substeps: number;
  // V8 boxes a computed fraction passed to a call it cannot inline. Reuse each duration across
  // all the nets and small steps, and the same plan for every capsule.
  private readonly byPace: readonly number[];
  private readonly bySpan: readonly number[];
  /** Elapsed time, lead of the capsule over the picture, and distance counted as a jump. */
  private readonly plan = new Float64Array(3);
  floor: number;
  /** Seconds that the picture is behind the solver on top of one step: for a world that runs in a worker. */
  delay = 0;
  readonly budget: ClothBudget;
  private readonly levels = new Levels();
  private readonly most: number;
  private readonly gravity: Float64Array;
  private readonly physics: PhysicsContacts | null;
  private readonly capsules: ClothCapsule[] = [];
  private readonly contacts: Contacts[] = [];
  private readonly grid = new Grid();
  /** The points of each cloth that may touch others of the same one, in the order of `cloths`, and those between cloths. */
  private readonly layers: Pairs[] = [];
  private readonly between = new Pairs();
  /** The nets that move in this step, their cloths, what each touches, and its layers unless they pass through each other. */
  private readonly moving: Net[] = [];
  private readonly movers: Cloth[] = [];
  private readonly touching: Contacts[] = [];
  private readonly folding: (Pairs | null)[] = [];
  private readonly pacing: Pace[] = [];
  /** The nets that hang close to another one, and the boxes around them. */
  private readonly close: Net[] = [];
  private readonly boxes: Float64Array[] = [];
  private late = 0;
  private readonly alternate: boolean;
  /** Which of two steps in a row this is, and the points of the cloths that wait for either. */
  private turn = 0;
  private readonly load = [0, 0];
  /** Cloths added so far. */
  private added = 0;
  /** Seconds since the last fixed step was run. */
  private since = 0;

  constructor({ timestep = 1 / 60, substeps = 12, maxStepsPerCall = 4, gravity = [0, -9.81, 0], floor = -Infinity,
    wind = [0, 0, 0], gust = 0.5, gustFrequency = 0.4, world, filter, seed = 1, points = Infinity, alternate = true }: ClothWorldOptions = {}) {
    if (!(Number.isSafeInteger(substeps) && substeps >= 2 && substeps % 2 === 0)) fail(`cloth: substeps must be an even safe integer of at least 2, got ${substeps}`);
    if (!(timestep < Infinity && timestep / substeps > 0)) fail(`cloth: timestep must give a positive finite step after division by ${substeps}, got ${timestep}`);
    if (!(Number.isSafeInteger(maxStepsPerCall) && maxStepsPerCall >= 1)) fail(`cloth: maxStepsPerCall must be a positive integer, got ${maxStepsPerCall}`);
    assertFiniteArray(gravity, 3, 'cloth: gravity');
    assertFiniteArray(wind, 3, 'cloth: wind');
    if (!(Number.isFinite(gust) && gust >= 0 && gust <= 1)) fail(`cloth: gust must be from 0 to 1, got ${gust}`);
    if (!(Number.isFinite(gustFrequency) && gustFrequency >= 0 && gustFrequency <= 100)) fail(`cloth: gustFrequency must be from 0 to 100 Hz, got ${gustFrequency}`);
    if (!(floor < Infinity)) fail(`cloth: floor must be finite or −Infinity, got ${floor}`);
    if (!(Number.isInteger(seed) && seed >= -0x80000000 && seed <= 0xffffffff)) fail(`cloth: seed must be a signed or unsigned 32-bit integer, got ${seed}`);
    if (!(points >= 0)) fail(`cloth: point budget must be non-negative, got ${points}`);
    this.timestep = timestep;
    this.substeps = substeps;
    const h = timestep / substeps;
    this.byPace = Object.freeze([h, 2 * h, 4 * h, 8 * h]);
    this.bySpan = Object.freeze([0, timestep, 2 * timestep]);
    this.most = maxStepsPerCall;
    this.gravity = Float64Array.of(gravity[0], gravity[1], gravity[2]);
    this.floor = floor;
    this.physics = world ? new PhysicsContacts(world, filter) : null;
    this.air = new Air(seed, gust, gustFrequency);
    this.setWind(wind[0], wind[1], wind[2]);
    this.budget = { points };
    this.alternate = alternate;
  }

  /** Wakes every cloth and discards cached queries after moving a static collider or changing the query filter. */
  wake(): void {
    this.physics?.refresh();
    for (let i = 0; i < this.cloths.length; i++) {
      const { clear } = this.contacts[i];
      if (clear) clear.net = -1;
      this.cloths[i].wake();
    }
  }

  /** Changes the wind shared by all cloths, in m/s. */
  setWind(x: number, y: number, z: number): void {
    if (!Number.isFinite(x + y + z) || !Number.isFinite(x * x + y * y + z * z)) fail(`cloth: setWind needs a finite speed, got [${x}, ${y}, ${z}]`);
    const w = this.air.wind;
    if (w[0] === x && w[1] === y && w[2] === z) return;
    this.air.setWind(x, y, z);
    for (let i = 0; i < this.cloths.length; i++) this.cloths[i].wake();
  }

  add(def: ClothDef): Cloth {
    const cloth = new Cloth(def, this.added, this.timestep / this.substeps, foldEvery), { load } = this;
    this.added++;
    cloth.turn = this.cloths.find((other) => reaches(cloth, other))?.turn ?? (load[1] < load[0] ? 1 : 0);
    load[cloth.turn] += cloth.fine.count;
    for (const other of this.cloths) {
      if (!cross(cloth.fine, other.fine)) continue;
      (cloth.fabric.density < other.fabric.density ? cloth : other).stuck = true;
      for (const a of [cloth.fine, cloth.coarse]) for (const b of [other.fine, other.coarse]) if (a && b) { a.crossed.add(b.id); b.crossed.add(a.id); }
    }
    cloth.owner = this;
    this.cloths.push(cloth);
    this.contacts.push(new Contacts(this.physics ? cloth.fine.count : 0));
    this.layers.push(new Pairs());
    return cloth;
  }

  remove(cloth: Cloth): void {
    const i = this.cloths.indexOf(cloth);
    if (i < 0) return;
    cloth.undraw();
    cloth.owner = null;
    this.cloths.splice(i, 1);
    this.load[cloth.turn] -= cloth.fine.count;
    this.contacts.splice(i, 1);
    this.layers.splice(i, 1);
    // The last step and view may have been the last ones in this world.
    this.levels.clear();
    this.moving.length = this.movers.length = this.touching.length = this.folding.length = 0;
    this.close.length = this.boxes.length = 0;
    for (const other of this.cloths) {
      if (!other.fine.crossed.has(cloth.fine.id)) continue;
      for (const net of [other.fine, other.coarse]) {
        net?.crossed.delete(cloth.fine.id);
        if (cloth.coarse) net?.crossed.delete(cloth.coarse.id);
      }
      if (other.stuck) other.stuck = this.cloths.some((peer) => other.fine.crossed.has(peer.fine.id) &&
        (peer.fabric.density > other.fabric.density || (peer.fabric.density === other.fabric.density && peer.fine.id > other.fine.id)));
    }
  }

  /**
   * Adds a capsule that cloth gives way to. `tip` is the radius of its second end, if that is thinner. With `wake` it stirs
   * the air behind it: for one capsule of a body.
   */
  addCapsule(a: ArrayLike<number>, b: ArrayLike<number>, radius: number, { tip = radius, friction = 1, wake = false }: { readonly tip?: number; readonly friction?: number; readonly wake?: boolean } = {}): ClothCapsule {
    const capsule = new ClothCapsule(a, b, radius, tip, friction, wake);
    this.capsules.push(capsule);
    if (capsule.wake) this.air.wakes.push(capsule.wake);
    return capsule;
  }

  removeCapsule(capsule: ClothCapsule): void {
    const i = this.capsules.indexOf(capsule);
    if (i < 0) return;
    this.capsules.splice(i, 1);
    if (capsule.wake) this.air.wakes.splice(this.air.wakes.indexOf(capsule.wake), 1);
    this.wake();
  }

  /** An impulse along a unit vector, starting at `speed` m/s and falling to zero at `reach` metres. */
  blast(x: number, y: number, z: number, dx: number, dy: number, dz: number, speed: number, reach: number): void {
    if (!Number.isFinite(x + y + z + dx + dy + dz + speed + reach) || reach < 0) {
      fail(`cloth: blast needs finite coordinates, speed and non-negative reach, got [${x}, ${y}, ${z}], [${dx}, ${dy}, ${dz}], ${speed}, ${reach}`);
    }
    for (const cloth of this.cloths) {
      const net = cloth.net, b = cloth.bounds;
      if (!net || !cloth.running || x + reach < b[0] || x - reach > b[3] || y + reach < b[1] || y - reach > b[4] || z + reach < b[2] || z - reach > b[5]) continue;
      const { positions: p, velocity: v, weight } = net, light = speed / (1 + 6 * cloth.fabric.density);
      for (let i = 0, o = 0; i < net.count; i++, o += 3) {
        if (weight[i] === 0) continue;
        const ax = p[o] - x, ay = p[o + 1] - y, az = p[o + 2] - z, far = Math.sqrt(ax * ax + ay * ay + az * az) + 0.05;
        if (far >= reach) continue;
        // A quarter of the impulse in all directions, the rest along the given axis.
        const ahead = (ax * dx + ay * dy + az * dz) / far, open = ahead > 0 ? ahead : 0, left = 1 - far / reach, s = light * left * left * (0.25 + 0.75 * open * open * open) / far;
        v[o] += ax * s; v[o + 1] += ay * s; v[o + 2] += az * s;
      }
      cloth.wake();
      cloth.sinceTouch = 0;
    }
  }

  /**
   * Pushes every cloth along a ray in the given unit direction, out to `far` metres. Each net gets
   * `speed` m/s where it is hit. A positive radius is widened to at least ¾ of a cell so
   * rays can reach points between threads. The impulse fades over 1.5 times that distance.
   */
  shoot(x: number, y: number, z: number, dx: number, dy: number, dz: number, far: number, speed: number, radius: number): void {
    if (!Number.isFinite(x + y + z + dx + dy + dz + speed + radius) || radius < 0 || !(far >= 0)) {
      fail(`cloth: shoot needs finite coordinates and speed, a finite non-negative radius and non-negative range, got [${x}, ${y}, ${z}], [${dx}, ${dy}, ${dz}], ${speed}, ${radius}, ${far}`);
    }
    if (radius === 0) return;
    for (const cloth of this.cloths) {
      const { net } = cloth;
      if (!net || !cloth.running) continue;
      // The place on the way that comes closest to a point of the net. The net is dense enough for that to be the hit.
      const { positions: p } = net, wide = Math.max(radius, 0.75 * net.made.spacingAcross, 0.75 * net.made.spacingDown);
      let best = wide * wide, at = -1;
      for (let o = 0; o < p.length; o += 3) {
        const ax = p[o] - x, ay = p[o + 1] - y, az = p[o + 2] - z, t = ax * dx + ay * dy + az * dz;
        if (t < 0 || t > far) continue;
        const off = ax * ax + ay * ay + az * az - t * t;
        if (off < best) { best = off; at = t; }
      }
      if (at >= 0) cloth.push(x + dx * at, y + dy * at, z + dz * at, dx * speed, dy * speed, dz * speed, wide * 1.5);
    }
  }

  /** Chooses the nets of all cloths that leave it to the world, by how large they are in one view or in the largest of several. */
  look(views: ClothView | readonly ClothView[]): void { this.levels.choose(this.cloths, views, this.budget); }

  /** Uploads each changed pose once. Call after stepping, before drawing the scene. */
  write(): void {
    for (let i = 0; i < this.cloths.length; i++) this.cloths[i].updateDrawing();
  }

  /** Advances the simulation clock by one timestep, keeping the same interpolation as step. */
  fixedStep(): void { this.step(this.timestep); }

  /** Moves everything on by `dt` seconds of the scene, and works out what is drawn. Returns the fixed steps it took. */
  step(dt: number): number {
    if (!(dt >= 0 && dt < Infinity)) return 0;
    const { capsules, plan } = this, timestep = this.bySpan[1];
    // At a fixed tick with no remainder there is no clock arithmetic to do. In particular V8 need
    // not box the intermediate fractions when a world with no capsules follows one with bodies.
    let steps = 1;
    if (dt !== timestep || this.late !== 0) {
      this.late += dt;
      const due = Math.floor(this.late / timestep + 1e-6);
      steps = Math.min(this.most, due);
      // Apply the same rounding when dropping excess ticks. Otherwise step(0) could
      // advance a capsule with no elapsed time to estimate its velocity.
      this.late = due > steps ? 0 : Math.max(0, this.late - steps * timestep);
    }
    if (steps > 0) {
      const single = steps === 1;
      if (capsules.length > 0) {
        plan[0] = this.since === 0 ? dt : this.since + dt;
        plan[1] = this.delay === 0 ? timestep : timestep + this.delay;
        plan[2] = single ? jump : jump * steps;
        for (let c = 0; c < capsules.length; c++) if (capsules[c].plan(plan)) this.wake();
      }
      this.since = 0;
      for (let s = 0; s < steps; s++) {
        const from = single ? 0 : s / steps, to = single ? 1 : (s + 1) / steps;
        for (let c = 0; c < capsules.length; c++) capsules[c].setOut(from, to, timestep);
        this.advance();
      }
    } else this.since += dt;
    const alpha = this.late === 0 ? 0 : Math.min(1, this.late / timestep);
    for (let c = 0; c < this.cloths.length; c++) {
      const cloth = this.cloths[c];
      if (cloth.running) cloth.pose(alpha, dt, steps > 0); else cloth.posed = false;
      if (cloth.pendingPose) {
        cloth.posed = true;
        cloth.pendingPose = false;
      }
    }
    return steps;
  }

  /** Lists the nets that hang close to another one, and their points that may touch. */
  private findClose(): void {
    const { movers, moving, close, boxes, between } = this;
    let count = 0;
    for (let n = 0; n < movers.length; n++) if (hasNeighbour(movers, moving, n)) {
      // Neighbours share the same contact sweeps.
      if (this.pacing[n] === 3) this.pacing[n] = 2;
      close[count] = moving[n]; boxes[count++] = movers[n].bounds;
    }
    close.length = boxes.length = count;
    if (count > 0) between.between(this.grid, close, boxes); else between.drop();
  }

  /** Whether the step of a cloth goes on, or it rests, so that nothing is left to do for it. Chooses how long its next one is. */
  private waits(cloth: Cloth): boolean {
    const { cloths, turn } = this;
    // Cloth that a body is near takes every step, and so does what it may push, and what hangs beside cloth of the other turn.
    let every = !this.alternate || cloth.busy;
    for (let c = 0; c < cloths.length && !every; c++) { const other = cloths[c]; every = other !== cloth && other.running && (other.busy || other.turn !== cloth.turn) && reaches(cloth, other); }
    if (cloth.span === 2 && cloth.gone === 0) {
      if (!every) { cloth.gone = 1; return true; }
      cloth.halve();
    }
    cloth.gone = 0;
    // One that is still because another holds it up has to go on holding against it.
    if (cloth.idle && !leansOn(cloths, cloth)) { cloth.sleep(); return true; }
    if (cloth.quiet > 1.5) cloth.wake();
    cloth.span = every || turn !== cloth.turn ? 1 : 2;
    return false;
  }

  /**
   * A free sheet can advance from fold to fold if even the speed limit carries a point less than a thread
   * in that time. Keep at least three sweeps and the usual pace on a net that stands in for a finer one.
   */
  private canStride(cloth: Cloth, net: Net): boolean {
    return this.substeps >= 3 * foldEvery && this.substeps % foldEvery === 0 && net.shortest > fastest * this.byPace[3]
      && net === cloth.fine && !net.wrap && !net.drive && !this.physics && !cloth.backdrop
      && (this.floor === -Infinity || cloth.bounds[1] > this.floor + cloth.thickness + Math.max(0.05, fastest * this.bySpan[2]));
  }

  private advance(): void {
    const { bySpan, byPace, substeps, cloths, capsules, contacts, moving, movers, touching, folding, pacing, layers, between, air, gravity } = this;
    const dt = bySpan[1], { physics } = this, { wind } = air;
    const breeze = wind[0] * wind[0] + wind[1] * wind[1] + wind[2] * wind[2];
    air.advance(dt);
    this.turn = 1 - this.turn;
    let count = 0;
    for (let c = 0; c < cloths.length; c++) {
      const cloth = cloths[c], { wind: w, drift, eddies } = cloth;
      if (cloth.rewired) { layers[c].drop(); cloth.rewired = false; }
      if (cloth.running && cloth.moving) cloth.beginMotion();
      const body = physics !== null && cloth.running && cloth.net !== null && physics.near(cloth, dt, true);
      const { clear } = contacts[c];
      if (clear) clear.moving = body;
      cloth.idle = cloth.quiet > 1.5 && !body && breeze + w[0] * w[0] + w[1] * w[1] + w[2] * w[2] + eddies * eddies < 0.0025 && !stirred(capsules, cloth.bounds);
      if (!cloth.running || !cloth.net) { cloth.busy = false; continue; }
      for (let k = 0; k < 3; k++) drift[k] += (w[k] + wind[k]) * dt;
      cloth.sinceTouch += dt;
      // Keep the alternating schedule on an open sheet while a point travels less than a third of a cell per tick.
      const fast = cloth.speed > flying && (cloth.speed >= 2 * flying || 3 * cloth.speed * dt >= cloth.net.shortest
        || layers[c].length !== 0 || !this.canStride(cloth, cloth.net));
      cloth.busy = cloth.moving || body || fast || cloth.sinceTouch < settling || visited(capsules, cloth.bounds);
    }
    for (let c = 0; c < cloths.length; c++) {
      const cloth = cloths[c], net = cloth.running ? cloth.net : null;
      if (!net) { layers[c].drop(); continue; }
      if (this.waits(cloth)) continue;
      const { wind, drift } = cloth, long = bySpan[cloth.span], contact = contacts[c];
      net.stepStart.set(net.positions);
      net.findNormals();
      net.findAir(air, wind, cloth.gust, cloth.eddies, drift);
      net.calm(long);
      contact.find(net, capsules, cloth, this.floor, long, physics);
      if (contact.touched) cloth.sinceTouch = 0;
      const own = net.clearance > 0 ? layers[c] : null;
      if (own) own.within(this.grid, cloth.alone, long); else layers[c].drop();
      moving[count] = net; movers[count] = cloth; touching[count] = contact; folding[count] = own;
      // Only a double step with no contacts can also combine two sweeps over the threads.
      if (cloth.span === 2) pacing[count] = !contact.touched && !own?.length && this.canStride(cloth, net) ? 3 : 2;
      else pacing[count] = contact.touched || cloth.moving ? 0 : 1;
      count++;
    }
    // A single alternating sheet skips every other tick. Cutting the arrays to zero then frees their storage in V8.
    if (count === 0) return;
    moving.length = movers.length = touching.length = folding.length = pacing.length = count;
    this.findClose();
    // The last sweep over cloth that is pulled about goes from the bottom up. Going down, each hands what is too long on
    // to the row above, and no further: where a hem slipped under a body, that ran up its edge like the crack of a whip.
    for (let k = 0; k < substeps; k++) {
      const second = k % 2 === 1, folds = k % foldEvery === foldEvery - 1;
      for (let c = 0; c < capsules.length; c++) capsules[c].go(k, substeps);
      for (let n = 0; n < count; n++) {
        const net = moving[n], pace = pacing[n], long = byPace[pace];
        // A wide, free sheet flies at the start of each group and solves its threads and folds together at the end.
        if (pace === 3 && k % foldEvery !== 0 && !folds) continue;
        if (pace === 0 || !second) { net.fly(long, gravity, fastest, k > 0); net.draw(long); }
        if (movers[n].moving) movers[n].sweep(net, k + 1, substeps);
        if (pace === 0 || second) { net.pull(pace, pace === 0 && k === substeps - 1); if (folds) net.bend(pace); }
      }
      for (let n = 0; n < count; n++) {
        const pace = pacing[n];
        if (pace === 0 || second) folding[n]?.push(movers[n].alone, layerFriction, byPace[pace]);
      }
      if (second) between.push(this.close, layerFriction, byPace[1]);
      for (let n = 0; n < count; n++) {
        const cloth = movers[n], net = moving[n], pace = pacing[n], long = byPace[pace];
        if (pace > 0 && !second) continue;
        if (pace !== 3) touching[n].push(net, capsules, cloth, long);
        if (k === substeps - 1) net.land(long);
      }
    }
    for (let n = 0; n < count; n++) {
      const cloth = movers[n], net = moving[n], v = net.velocity;
      physics?.sweep(net, cloth);
      let most = 0;
      for (let o = 0; o < v.length; o += 3) {
        const square = v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2];
        most = Math.max(square, most);
      }
      if (!Number.isFinite(most)) {
        // development only {
        if (!warned.has(cloth)) {
          warned.add(cloth);
          console.warn(`[zorza] cloth: reset cloth ${cloths.indexOf(cloth)} after a non-finite step`);
        }
        // } development only
        // Discard the previous pose as well, so interpolation cannot carry a bad point into the next picture.
        cloth.reset();
        continue;
      }
      const speed = cloth.speed = Math.sqrt(most);
      cloth.quiet = speed < 0.02 ? cloth.quiet + cloth.span * dt : 0;
      cloth.measure();
    }
  }
}

/** Whether the cloth in place n hangs so close to another that the two may touch, and is not made through it. */
function hasNeighbour(movers: readonly Cloth[], moving: readonly Net[], n: number): boolean {
  const cloth = movers[n], net = moving[n];
  if (movers.length < 2 || net.clearance === 0) return false;
  for (let m = 0; m < movers.length; m++) {
    const other = movers[m], beside = moving[m];
    if (m !== n && beside.clearance > 0 && !net.crossed.has(beside.id) && meet(cloth.bounds, other.bounds, (net.clearance >= beside.clearance ? net : beside).ranges[1])) return true;
  }
  return false;
}

/** Whether two cloths may touch, now or in the next steps. */
const reaches = (a: Cloth, b: Cloth): boolean => a.fine.clearance > 0 && b.fine.clearance > 0 && !a.fine.crossed.has(b.fine.id)
  && meet(a.bounds, b.bounds, (a.fine.clearance >= b.fine.clearance ? a.fine : b.fine).ranges[1]);

/** Whether two boxes are no more than `gap` apart. */
const meet = (a: Float64Array, b: Float64Array, gap: number): boolean =>
  a[0] - gap < b[3] && b[0] - gap < a[3] && a[1] - gap < b[4] && b[1] - gap < a[4] && a[2] - gap < b[5] && b[2] - gap < a[5];

/** Whether a body moves close to a cloth. */
function stirred(capsules: readonly ClothCapsule[], bounds: Float64Array): boolean {
  for (let c = 0; c < capsules.length; c++) { const capsule = capsules[c]; if (capsule.speed >= 0.01 && within(capsule.now, capsule.radius, bounds, 0.1)) return true; }
  return false;
}

/** Whether a cloth that moves is so close to this one that the two may touch. */
function leansOn(cloths: readonly Cloth[], cloth: Cloth): boolean {
  for (let c = 0; c < cloths.length; c++) {
    const other = cloths[c];
    if (other !== cloth && !other.idle && other.running && other.net && meet(cloth.bounds, other.bounds, cloth.fine.clearance + 0.02)) return true;
  }
  return false;
}

/** Whether a body is or soon will be where a cloth may touch it, moving or not. */
function visited(capsules: readonly ClothCapsule[], bounds: Float64Array): boolean {
  for (let c = 0; c < capsules.length; c++) if (within(capsules[c].now, capsules[c].radius, bounds, closeBy)) return true;
  return false;
}

/** Whether a capsule is less than `gap` metres outside of a box. */
function within(now: Float64Array, radius: number, b: Float64Array, gap: number): boolean {
  for (let k = 0; k < 3; k++) if (Math.max(now[k], now[k + 3]) + radius + gap < b[k] || Math.min(now[k], now[k + 3]) - radius - gap > b[k + 3]) return false;
  return true;
}

/** Creates an empty world that advances when stepped. */
export const createClothWorld = (options?: ClothWorldOptions): ClothWorld => new ClothWorld(options);
