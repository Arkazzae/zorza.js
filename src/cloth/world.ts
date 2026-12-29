// Cloth: nets of points solved with extended position based dynamics (Macklin, Müller, Chentanez, "XPBD:
// position-based simulation of compliant constrained dynamics", 2016) in small substeps of one iteration each
// (Macklin et al., "Small steps in physics simulation", 2019). One iteration needs no stored multipliers: each
// constraint's correction is Δλ = −C / (w₁ + w₂ + α/h²). Long-range attachments to the pins keep a hanging net
// from stretching under its own weight (Kim, Chentanez, Müller-Chentanez, 2012). Contact friction is applied to
// positions (Macklin et al., "Unified particle physics for real-time applications", 2014).
//
// Deterministic as the rigid bodies are: a fixed step, index order, + − × ÷, Math.sqrt and the engine's own sine.
// Nothing here allocates once a cloth exists. The net is drawn in draw.ts.

import { assertFiniteArray, fail } from '../core/assert.ts';
import type { PointHit, QueryFilterOptions, RayHit } from '../physics/queries.ts';
import type { World } from '../physics/world.ts';
import type { Instance } from '../scene/instance.ts';
import { ClothDrawing, type ClothInstanceOptions, type ClothScene } from './draw.ts';
import { netLinks, restPoints, LINK_BEND, LINK_SHEAR, LINK_STRETCH, type ClothShape, type Links } from './net.ts';

export interface ClothWorldOptions {
  /** Length of a fixed step, s. @default 1 / 60 */
  timestep?: number;
  /** Substeps of each fixed step; more makes the cloth stretch less and costs as much more. @default 3 */
  substeps?: number;
  /** Fixed steps one `step()` call may run. @default 4 */
  maxStepsPerCall?: number;
  /** m/s². @default [0, −9.81, 0] */
  gravity?: ArrayLike<number>;
  /** Wind velocity, m/s. @default [0, 0, 0] */
  wind?: ArrayLike<number>;
  /** How far the wind swings around its velocity, 0 (steady) to 1. @default 0.5 */
  gust?: number;
  /** Gusts a second. @default 0.4 */
  gustFrequency?: number;
  /** Seed of the gusts: the same seed and calls give the same motion. @default 1 */
  seed?: number;
  /** A physics world of `zorzajs/physics`: the cloth does not pass through its colliders. */
  world?: World;
  /** Which of the world's colliders the cloth meets. @default { excludeDynamic: true } */
  filter?: QueryFilterOptions;
}

/** A cloth: its shape, where it starts, what holds it and how it behaves. */
export interface ClothDef extends ClothShape {
  /** Where the cloth's local space is, world x, y, z, m. @default [0, 0, 0] */
  position?: ArrayLike<number>;
  /** Turn of the local space, a unit quaternion x, y, z, w. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
  /** Points that are held: the top row, its two corners, or a list of indices (row × columns + column). @default 'top' */
  pins?: 'top' | 'corners' | ArrayLike<number>;
  /** Mass of the whole cloth, kg. Left out, 0.3 kg for each m² of the net. */
  mass?: number;
  /** Compliance of the edges, m/N; 0 is as stiff as the substeps allow. @default 0 */
  stretchCompliance?: number;
  /** Compliance of the cell diagonals, m/N. @default 0.0001 */
  shearCompliance?: number;
  /** Compliance of the links across two cells, which resist bending, m/N. @default 0.01 */
  bendCompliance?: number;
  /** A point gets no further from its nearest pin than this times its distance along the net. 0 leaves it free. @default 1.02 */
  maxStretch?: number;
  /** Loss of velocity, 1/s. @default 0.2 */
  damping?: number;
  /** How strongly the air takes the cloth along, 1/s. @default 1.5 */
  drag?: number;
  /** Distance kept from colliders, m. @default 0.02 */
  thickness?: number;
  /** Friction against colliders, 0 or more. @default 0.3 */
  friction?: number;
  /** The fastest a point may move, m/s. @default 20 */
  maxSpeed?: number;
  /** A frame that moves further than this in one step (m) takes the cloth with it instead of pulling it. @default 0.5 */
  teleportDistance?: number;
  /** Whether a resting cloth stops being solved. @default true */
  allowSleep?: boolean;
}

const SLEEP_SPEED = 0.02, SLEEP_TIME = 1;
/** Wind above this speed keeps every cloth awake, m/s. */
const WAKING_WIND = 0.5;
/** Most substeps a fast capsule can ask of one step. */
const MOST_SUBSTEPS = 32;
const DEFAULT_FILTER: QueryFilterOptions = { excludeDynamic: true };
/** A point that moved less than this since it asked the world keeps the answer, m. */
const KEPT_ANSWER = 0.01;
/** Steps after which it asks again anyway, so a collider added later is met within half a second. */
const ASK_AGAIN = 30;

/** A sine of period 1 from two parabolas: gusts need a smooth swing, and the same bits everywhere, not a true sine. */
function wave(turns: number): number {
  const t = turns - Math.floor(turns + 0.5);
  return 8 * t - 16 * t * Math.abs(t);
}

function number(value: number | undefined, fallback: number, what: string, least: number, most: number): number {
  const v = value ?? fallback;
  if (!(typeof v === 'number' && v >= least && v <= most)) fail(`${what}: a number from ${least} to ${most}, got ${String(v)}`);
  return v;
}

function vector(value: ArrayLike<number> | undefined, x: number, y: number, z: number, what: string): Float64Array {
  if (value === undefined) return Float64Array.of(x, y, z);
  assertFiniteArray(value, 3, what);
  return Float64Array.of(value[0], value[1], value[2]);
}

/** A capsule the cloth gives way to; both ends at one place make a sphere. Move it with `set`. */
export class ClothCapsule {
  /** @internal The ends now and at the last step: ax, ay, az, bx, by, bz. */
  readonly now = new Float64Array(6);
  /** @internal */
  readonly before = new Float64Array(6);
  /** Radius, m. */
  readonly radius: number;
  #owner: ClothWorld | null;

  /** @internal Made by ClothWorld.addCapsule. */
  constructor(owner: ClothWorld, a: ArrayLike<number>, b: ArrayLike<number>, radius: number) {
    assertFiniteArray(a, 3, 'addCapsule: a');
    assertFiniteArray(b, 3, 'addCapsule: b');
    this.radius = number(radius, 0, 'addCapsule: radius', 0, 1e4);
    this.#owner = owner;
    this.set(a[0], a[1], a[2], b[0], b[1], b[2]);
    this.before.set(this.now);
  }

  /** Moves the ends, world metres; a sphere takes one point. The cloth meets the whole way there over the next step. */
  set(ax: number, ay: number, az: number, bx: number = ax, by: number = ay, bz: number = az): void {
    if (!(Number.isFinite(ax + ay + az + bx + by + bz))) fail('ClothCapsule.set: an end is not finite');
    const n = this.now;
    n[0] = ax; n[1] = ay; n[2] = az; n[3] = bx; n[4] = by; n[5] = bz;
  }

  /** Moves the capsule without sweeping the way there: after a teleport. */
  teleport(ax: number, ay: number, az: number, bx: number = ax, by: number = ay, bz: number = az): void {
    this.set(ax, ay, az, bx, by, bz);
    this.before.set(this.now);
    this.#owner?.wake();
  }

  /** Takes the capsule away. */
  remove(): void {
    this.#owner?._removeCapsule(this);
    this.#owner = null;
  }
}

/** One cloth of a ClothWorld: its points, its pins and, once drawn, its object in the scene. */
export class Cloth {
  /** Points across. */
  readonly columns: number;
  /** Points down. */
  readonly rows: number;
  /** Whether the last column joins the first. */
  readonly wrap: boolean;
  /** World position of every point, x, y, z, row by row. Read only: the solver owns it. */
  readonly positions: Float64Array;
  /** The rest points in local space, x, y, z, row by row. Read only. */
  readonly rest: Float64Array;
  /** Distance kept from colliders, m. */
  readonly thickness: number;

  /** @internal */ readonly links: Links;
  /** @internal */ readonly velocity: Float64Array;
  /** @internal Positions before the last fixed step, for the picture between steps and the walls. */
  readonly stepStart: Float64Array;
  /** @internal */ readonly held: Uint8Array;
  private readonly previous: Float64Array;
  /** Held points in the frame's local space, in the world where the next step leaves them and where it starts. */
  private readonly pinLocal: Float64Array;
  private readonly pinTarget: Float64Array;
  private readonly pinFrom: Float64Array;
  /** Both ends of every link as offsets into the positions; a weight at each such offset, 0 for a held point. */
  private readonly ends: Int32Array;
  private readonly weight: Float64Array;
  private readonly soft = new Float64Array(3);
  /** The substep's length, where in the step it ends and the part it takes: fractions a call would box. */
  private readonly sub = new Float64Array(3);
  private readonly normals: Float64Array;
  private readonly air: Float64Array;
  private readonly anchor: Int16Array;
  private readonly reach: Float64Array;
  private readonly planes: Float64Array;
  private readonly planed: Uint8Array;
  /** Where each point last asked the world, and how many steps the answer still holds. */
  private readonly asked: Float64Array;
  private readonly fresh: Uint8Array;
  /** Position and quaternion: as set, and as the last step used it. */
  private readonly frame = Float64Array.of(0, 0, 0, 0, 0, 0, 1);
  private readonly applied = Float64Array.of(0, 0, 0, 0, 0, 0, 1);
  private readonly box = new Float64Array(6);
  private readonly invMass: number;
  private readonly alpha = new Float64Array(3);
  private readonly maxStretch: number;
  private readonly damping: number;
  private readonly drag: number;
  private readonly friction: number;
  private readonly maxSpeed: number;
  private readonly teleportDistance: number;
  private readonly allowSleep: boolean;
  private still = 0;
  private asleep = false;
  private running = true;
  /** @internal */ drawing: ClothDrawing | null = null;
  /** @internal */ owner: ClothWorld | null;

  /** @internal Made by ClothWorld.add. */
  constructor(owner: ClothWorld, def: ClothDef) {
    this.owner = owner;
    this.rest = restPoints(def, 'cloth');
    this.columns = def.columns;
    this.rows = def.rows;
    this.wrap = def.wrap === true;
    const n = this.columns * this.rows;
    this.links = netLinks(this.rest, this.columns, this.rows, this.wrap, 'cloth');
    let area = 0;
    for (let r = 0; r < this.rows - 1; r++) {
      for (let c = 0; c < (this.wrap ? this.columns : this.columns - 1); c++) {
        const i = r * this.columns + c, right = r * this.columns + (c + 1) % this.columns;
        area += span(this.rest, i, right) * span(this.rest, i, i + this.columns);
      }
    }
    const mass = number(def.mass, Math.max(1e-3, 0.3 * area), 'cloth: mass', 1e-6, 1e6);
    this.invMass = n / mass;
    this.alpha[LINK_STRETCH] = number(def.stretchCompliance, 0, 'cloth: stretchCompliance', 0, 1e6);
    this.alpha[LINK_SHEAR] = number(def.shearCompliance, 1e-4, 'cloth: shearCompliance', 0, 1e6);
    this.alpha[LINK_BEND] = number(def.bendCompliance, 1e-2, 'cloth: bendCompliance', 0, 1e6);
    this.maxStretch = def.maxStretch === 0 ? 0 : number(def.maxStretch, 1.02, 'cloth: maxStretch', 1, 100);
    this.damping = number(def.damping, 0.2, 'cloth: damping', 0, 1000);
    this.drag = number(def.drag, 1.5, 'cloth: drag', 0, 1000);
    this.thickness = number(def.thickness, 0.02, 'cloth: thickness', 0, 100);
    this.friction = number(def.friction, 0.3, 'cloth: friction', 0, 100);
    this.maxSpeed = number(def.maxSpeed, 20, 'cloth: maxSpeed', 0.1, 1000);
    this.teleportDistance = number(def.teleportDistance, 0.5, 'cloth: teleportDistance', 0, 1e6);
    this.allowSleep = def.allowSleep !== false;

    this.positions = new Float64Array(n * 3);
    this.velocity = new Float64Array(n * 3);
    this.previous = new Float64Array(n * 3);
    this.stepStart = new Float64Array(n * 3);
    this.held = new Uint8Array(n);
    this.pinLocal = new Float64Array(n * 3);
    this.pinTarget = new Float64Array(n * 3);
    this.pinFrom = new Float64Array(n * 3);
    this.normals = new Float64Array(n * 3);
    this.air = new Float64Array(n * 3);
    this.ends = new Int32Array(this.links.a.length * 2);
    for (let k = 0; k < this.links.a.length; k++) {
      this.ends[2 * k] = 3 * this.links.a[k];
      this.ends[2 * k + 1] = 3 * this.links.b[k];
    }
    this.weight = new Float64Array(n * 3);
    this.anchor = new Int16Array(n);
    this.reach = new Float64Array(n);
    this.planes = new Float64Array(n * 4);
    this.planed = new Uint8Array(n);
    this.asked = new Float64Array(n * 3);
    this.fresh = new Uint8Array(n);

    const pins = def.pins ?? 'top';
    if (pins === 'top') for (let c = 0; c < this.columns; c++) this.held[c] = 1;
    else if (pins === 'corners') this.held[0] = this.held[this.columns - 1] = 1;
    else {
      if (typeof pins !== 'object' || typeof pins.length !== 'number') fail(`cloth: pins is 'top', 'corners' or a list of point indices, got ${String(pins)}`);
      for (let k = 0; k < pins.length; k++) this.held[this.point(pins[k], 'cloth: pins')] = 1;
    }
    this.pinLocal.set(this.rest);
    this.place(def.position, def.quaternion, 'cloth');
    this.reset();
    this.anchors();
  }

  /** Number of points. */
  get count(): number { return this.columns * this.rows; }

  /** Whether the cloth rests and is not solved. */
  get sleeping(): boolean { return this.asleep; }

  /**
   * Set false for a cloth nobody sees: it keeps its shape and costs nothing until set true again. A frame moved in
   * between takes the cloth with it, so it does not jump.
   * @default true
   */
  get active(): boolean { return this.running; }
  set active(on: boolean) {
    if (on === this.running) return;
    this.running = on;
    if (!on) return;
    this.carry();
    this.velocity.fill(0);
    this.stepStart.set(this.positions);
    this.planed.fill(0);
    this.redraw();
    this.wake();
  }

  /** The object in the scene, once `draw` was called. */
  get object(): Instance | null { return this.drawing?.object ?? null; }

  /** Solves a resting cloth again: call it after changing what the cloth lies on. */
  wake(): void {
    this.rouse();
    this.fresh.fill(0);
  }

  /**
   * `wake` for what moves the cloth and not what it lies on: a rail, a pin, the wind, often set every frame. A point
   * that has hardly moved keeps the world's answer.
   * @internal
   */
  rouse(): void {
    this.still = 0;
    this.asleep = false;
  }

  /** Holds a point where it is now. */
  pin(index: number): void {
    const i = this.point(index, 'pin');
    this.pinTarget.set(this.positions.subarray(i * 3, i * 3 + 3), i * 3);
    this.toLocal(this.positions, i);
    this.held[i] = 1;
    this.anchors();
    this.wake();
  }

  /** Lets a held point go. */
  unpin(index: number): void {
    this.held[this.point(index, 'unpin')] = 0;
    this.anchors();
    this.wake();
  }

  /** Takes a held point to a world position over the next step; a point that was free is held from then on. */
  movePin(index: number, x: number, y: number, z: number): void {
    const i = this.point(index, 'movePin');
    if (!Number.isFinite(x + y + z)) fail(`movePin: the position of point ${i} is not finite`);
    const t = this.pinTarget;
    t[i * 3] = x; t[i * 3 + 1] = y; t[i * 3 + 2] = z;
    this.toLocal(t, i);
    if (this.held[i] === 0) { this.held[i] = 1; this.anchors(); }
    this.rouse();
  }

  /**
   * Where the cloth's local space is from the next step on, and every held point with it: a rail that slides, a door
   * that turns, shoulders that walk. A move past `teleportDistance` or a quarter turn takes the whole cloth along.
   */
  setFrame(position: ArrayLike<number>, quaternion?: ArrayLike<number>): void {
    this.place(position, quaternion, 'setFrame');
    const f = this.frame, a = this.applied;
    for (let i = 0; i < 7; i++) if (f[i] !== a[i]) { this.rouse(); return; }
  }

  /** `setFrame` that always takes the whole cloth along, at rest relative to its frame. */
  teleport(position: ArrayLike<number>, quaternion?: ArrayLike<number>): void {
    this.place(position, quaternion, 'teleport');
    this.carry();
    this.stepStart.set(this.positions);
    this.planed.fill(0);
    this.redraw();
    this.wake();
  }

  /** Puts every point back at its rest place in the current frame, at rest. */
  reset(): void {
    const p = this.positions;
    for (let i = 0; i < this.count; i++) this.toWorld(this.frame, this.held[i] === 1 ? this.pinLocal : this.rest, i, p);
    this.velocity.fill(0);
    this.stepStart.set(p);
    this.pinTarget.set(p);
    this.applied.set(this.frame);
    this.planed.fill(0);
    this.redraw();
    this.wake();
  }

  /**
   * Draws the cloth: one object of a mesh made by `clothMesh` or `clothSkin` for a net of this shape, with joints
   * allocated from the scene. Cloths of one mesh draw together. `ClothWorld.write` then moves it every frame.
   */
  draw(scene: ClothScene, mesh: string | number, options?: ClothInstanceOptions): Instance {
    if (this.owner === null) fail('draw: the cloth was removed');
    // Its object is gone when the game removed it or its scene was destroyed: then it may be drawn again.
    if (this.drawing?.object.alive) fail('draw: the cloth is drawn already');
    this.drawing?.release();
    this.drawing = null;
    this.drawing = new ClothDrawing(this, scene, mesh, options);
    this.drawing.write(this.positions);
    return this.drawing.object;
  }

  /** Takes the cloth out of its world and out of the scene, and gives its joints back. */
  remove(): void {
    this.drawing?.release();
    this.drawing = null;
    this.owner?._remove(this);
    this.owner = null;
  }

  private redraw(): void {
    if (this.drawing !== null) this.drawing.stale = true;
  }

  private point(index: number, what: string): number {
    if (!(Number.isInteger(index) && index >= 0 && index < this.count)) fail(`${what}: point ${String(index)} is not in 0 to ${this.count - 1}`);
    return index;
  }

  private place(position: ArrayLike<number> | undefined, quaternion: ArrayLike<number> | undefined, what: string): void {
    const f = this.frame;
    if (position !== undefined) {
      assertFiniteArray(position, 3, `${what}: position`);
      f[0] = position[0]; f[1] = position[1]; f[2] = position[2];
    }
    if (quaternion !== undefined) {
      assertFiniteArray(quaternion, 4, `${what}: quaternion`);
      const x = quaternion[0], y = quaternion[1], z = quaternion[2], w = quaternion[3], l = Math.sqrt(x * x + y * y + z * z + w * w);
      if (!(l > 1e-9)) fail(`${what}: quaternion has no length`);
      f[3] = x / l; f[4] = y / l; f[5] = z / l; f[6] = w / l;
    }
    for (let i = 0; i < this.held.length; i++) if (this.held[i] === 1) this.toWorld(f, this.pinLocal, i, this.pinTarget);
  }

  /** out[i] = frame · local[i]. */
  private toWorld(f: Float64Array, local: Float64Array, i: number, out: Float64Array): void {
    const o = i * 3;
    const x = local[o], y = local[o + 1], z = local[o + 2], qx = f[3], qy = f[4], qz = f[5], qw = f[6];
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    out[o] = f[0] + x + qw * tx + qy * tz - qz * ty;
    out[o + 1] = f[1] + y + qw * ty + qz * tx - qx * tz;
    out[o + 2] = f[2] + z + qw * tz + qx * ty - qy * tx;
  }

  /** pinLocal[i] = frame⁻¹ · world[i]. */
  private toLocal(world: Float64Array, i: number): void {
    const f = this.frame, o = i * 3;
    const x = world[o] - f[0], y = world[o + 1] - f[1], z = world[o + 2] - f[2], qx = -f[3], qy = -f[4], qz = -f[5], qw = f[6];
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    this.pinLocal[o] = x + qw * tx + qy * tz - qz * ty;
    this.pinLocal[o + 1] = y + qw * ty + qz * tx - qx * tz;
    this.pinLocal[o + 2] = z + qw * tz + qx * ty - qy * tx;
  }

  /** Moves the whole net rigidly from the frame the last step used to the frame set now. */
  private carry(): void {
    const f = this.frame, a = this.applied, p = this.positions, v = this.velocity;
    // Not moved: the arithmetic below would still change the last bits of every point.
    if (f.every((x, i) => x === a[i])) return;
    // q = f.q · a.q⁻¹, the turn from the old frame to the new one.
    const ax = -a[3], ay = -a[4], az = -a[5], aw = a[6], bx = f[3], by = f[4], bz = f[5], bw = f[6];
    const qx = bw * ax + bx * aw + by * az - bz * ay;
    const qy = bw * ay - bx * az + by * aw + bz * ax;
    const qz = bw * az + bx * ay - by * ax + bz * aw;
    const qw = bw * aw - bx * ax - by * ay - bz * az;
    for (let o = 0; o < p.length; o += 3) {
      for (let pass = 0; pass < 2; pass++) {
        const t = pass === 0 ? p : v;
        const x = pass === 0 ? t[o] - a[0] : t[o], y = pass === 0 ? t[o + 1] - a[1] : t[o + 1], z = pass === 0 ? t[o + 2] - a[2] : t[o + 2];
        const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
        t[o] = x + qw * tx + qy * tz - qz * ty;
        t[o + 1] = y + qw * ty + qz * tx - qx * tz;
        t[o + 2] = z + qw * tz + qx * ty - qy * tx;
        if (pass === 0) { t[o] += f[0]; t[o + 1] += f[1]; t[o + 2] += f[2]; }
      }
    }
    for (let i = 0; i < this.held.length; i++) if (this.held[i] === 1) this.toWorld(f, this.pinLocal, i, p);
    this.pinTarget.set(p);
    a.set(f);
  }

  /** Whether the frame went further than a step should pull the cloth. */
  private jumped(): boolean {
    const f = this.frame, a = this.applied, limit = this.teleportDistance;
    const dx = f[0] - a[0], dy = f[1] - a[1], dz = f[2] - a[2];
    // Half angles: the quaternions of a quarter turn have a dot product of cos 45°.
    const dot = f[3] * a[3] + f[4] * a[4] + f[5] * a[5] + f[6] * a[6];
    return dx * dx + dy * dy + dz * dz > limit * limit || Math.abs(dot) < Math.SQRT1_2;
  }

  /** Each point's nearest pin along the net, and how far it may get from it (relaxed over edges and diagonals). */
  private anchors(): void {
    const n = this.count, { a, b, rest, kind } = this.links, dist = this.reach, anchor = this.anchor;
    for (let i = 0; i < n; i++) {
      dist[i] = this.held[i] === 1 ? 0 : Infinity;
      anchor[i] = this.held[i] === 1 ? i : -1;
      this.weight[3 * i] = this.held[i] === 1 ? 0 : this.invMass;
    }
    // Until nothing changes: at most 256 points, and only when the pins change.
    for (let changed = true; changed;) {
      changed = false;
      for (let k = 0; k < a.length; k++) {
        if (kind[k] === LINK_BEND) continue;
        const i = a[k], j = b[k];
        if (dist[i] + rest[k] < dist[j]) { dist[j] = dist[i] + rest[k]; anchor[j] = anchor[i]; changed = true; }
        else if (dist[j] + rest[k] < dist[i]) { dist[i] = dist[j] + rest[k]; anchor[i] = anchor[j]; changed = true; }
      }
    }
    for (let i = 0; i < n; i++) dist[i] *= this.maxStretch;
  }

  /** The box of the points; a margin is added by the caller, since a fraction passed in a call is boxed. */
  private bounds(): Float64Array {
    const p = this.positions, box = this.box;
    let ax = p[0], ay = p[1], az = p[2], bx = ax, by = ay, bz = az;
    for (let o = 3; o < p.length; o += 3) {
      const x = p[o], y = p[o + 1], z = p[o + 2];
      if (x < ax) ax = x; else if (x > bx) bx = x;
      if (y < ay) ay = y; else if (y > by) by = y;
      if (z < az) az = z; else if (z > bz) bz = z;
    }
    box[0] = ax; box[1] = ay; box[2] = az; box[3] = bx; box[4] = by; box[5] = bz;
    return box;
  }

  /** Whether a held point has somewhere to go. */
  private pinsMoved(): boolean {
    const p = this.positions, t = this.pinTarget;
    for (let i = 0; i < this.held.length; i++) {
      if (this.held[i] === 0) continue;
      const o = i * 3, dx = t[o] - p[o], dy = t[o + 1] - p[o + 1], dz = t[o + 2] - p[o + 2];
      if (dx * dx + dy * dy + dz * dz > 1e-12) return true;
    }
    return false;
  }

  /** @internal One fixed step. */
  fixedStep(world: ClothWorld): void {
    if (!this.running) return;
    if (this.jumped()) {
      this.carry();
      this.planed.fill(0);
      this.fresh.fill(0);
      this.redraw();
    }
    const p = this.positions, v = this.velocity, capsules = world.capsules, near = world.near;
    // A collider that moves wakes what it reaches, and a fast one asks for shorter substeps.
    const box = this.bounds(), margin = this.thickness + 0.25;
    let touching = 0, moved = false, substeps = world.substeps;
    for (let k = 0; k < capsules.length; k++) {
      const c = capsules[k], now = c.now, before = c.before, r = c.radius;
      let apart = false;
      for (let axis = 0; axis < 3 && !apart; axis++) {
        const lo = Math.min(now[axis], now[axis + 3], before[axis], before[axis + 3]) - r;
        const hi = Math.max(now[axis], now[axis + 3], before[axis], before[axis + 3]) + r;
        apart = lo > box[axis + 3] + margin || hi < box[axis] - margin;
      }
      if (apart) continue;
      near[touching++] = k;
      let far = 0;
      for (let end = 0; end < 6; end += 3) {
        const dx = now[end] - before[end], dy = now[end + 1] - before[end + 1], dz = now[end + 2] - before[end + 2];
        far = Math.max(far, dx * dx + dy * dy + dz * dz);
      }
      if (far === 0) continue;
      moved = true;
      // No more than half the reach a substep, so a point stays on the side of the axis it is on.
      substeps = Math.max(substeps, Math.min(MOST_SUBSTEPS, Math.ceil(2 * Math.sqrt(far) / Math.max(1e-3, r + this.thickness))));
    }
    if (this.asleep) {
      if (!moved && !this.pinsMoved()) { this.stepStart.set(p); return; }
      this.wake();
    }
    this.applied.set(this.frame);
    this.stepStart.set(p);
    this.pinFrom.set(p);
    this.blow(world);
    if (world.physics !== null) this.probe(world);
    const sub = this.sub, h = sub[0] = world.timestep / substeps, inv = 1 / h, prev = this.previous, most = this.maxSpeed, held = this.held;
    for (let s = 0; s < substeps; s++) {
      sub[1] = (s + 1) / substeps;
      sub[2] = 1 / substeps;
      this.integrate(world);
      this.solve();
      this.attach();
      if (touching > 0) this.collideCapsules(world, touching);
      if (world.physics !== null) this.collidePlanes();
      for (let i = 0; i < held.length; i++) {
        const o = i * 3;
        let vx = (p[o] - prev[o]) * inv, vy = (p[o + 1] - prev[o + 1]) * inv, vz = (p[o + 2] - prev[o + 2]) * inv;
        const speed2 = vx * vx + vy * vy + vz * vz;
        if (speed2 > most * most) {
          const k = most / Math.sqrt(speed2);
          vx *= k; vy *= k; vz *= k;
        }
        v[o] = vx; v[o + 1] = vy; v[o + 2] = vz;
      }
    }
    if (world.physics !== null) this.stopAtWalls(world);
    if (!this.allowSleep) return;
    let fastest = 0;
    for (let o = 0; o < v.length; o += 3) fastest = Math.max(fastest, v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2]);
    this.still = fastest < SLEEP_SPEED * SLEEP_SPEED && !moved && world.windSpeed <= WAKING_WIND ? this.still + world.timestep : 0;
    if (this.still >= SLEEP_TIME) {
      this.asleep = true;
      v.fill(0);
      this.stepStart.set(p);
      this.redraw();
    }
  }

  /** The wind and the surface normal at every point, once a step. */
  private blow(world: ClothWorld): void {
    const p = this.positions, air = this.air, normals = this.normals, wind = world.wind, dir = world.windAxis;
    const swing = world.gust, phase = world.phase, gusty = swing > 0 && world.windSpeed > 0;
    const columns = this.columns, rows = this.rows, wrap = this.wrap;
    for (let r = 0; r < rows; r++) {
      const row = r * columns, up = r > 0 ? -columns : 0, down = r < rows - 1 ? columns : 0;
      for (let c = 0; c < columns; c++) {
        const i = row + c, o = i * 3;
        const l = (c > 0 ? i - 1 : wrap ? i + columns - 1 : i) * 3, q = (c < columns - 1 ? i + 1 : wrap ? row : i) * 3;
        const u = (i + up) * 3, d = (i + down) * 3;
        const ax = p[q] - p[l], ay = p[q + 1] - p[l + 1], az = p[q + 2] - p[l + 2];
        const bx = p[d] - p[u], by = p[d + 1] - p[u + 1], bz = p[d + 2] - p[u + 2];
        const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const nn = Math.sqrt(nx * nx + ny * ny + nz * nz), k = nn > 1e-9 ? 1 / nn : 0;
        normals[o] = nx * k; normals[o + 1] = ny * k; normals[o + 2] = nz * k;
        let wx = wind[0], wy = wind[1], wz = wind[2];
        if (gusty) {
          // Two waves travelling down the wind, and a weaker one across it.
          const at = (p[o] * dir[0] + p[o + 1] * dir[1] + p[o + 2] * dir[2]) * 0.27;
          const f = 1 + swing * (wave(phase[0] - at) * 0.65 + wave(phase[1] - 2.3 * at + p[o + 1] * 0.21) * 0.35);
          const side = wave(phase[2] - 1.4 * at + p[o + 1] * 0.33) * 0.35 * swing * world.windSpeed;
          wx = wx * f + dir[3] * side; wy *= f; wz = wz * f + dir[5] * side;
        }
        air[o] = wx; air[o + 1] = wy; air[o + 2] = wz;
      }
    }
  }

  private integrate(world: ClothWorld): void {
    const h = this.sub[0], along = this.sub[1];
    const p = this.positions, v = this.velocity, prev = this.previous, held = this.held, air = this.air, normals = this.normals;
    const g = world.gravity, gx = h * g[0], gy = h * g[1], gz = h * g[2];
    const keep = 1 / (1 + h * this.damping), take = Math.min(1, h * this.drag);
    for (let i = 0; i < held.length; i++) {
      const o = i * 3;
      prev[o] = p[o]; prev[o + 1] = p[o + 1]; prev[o + 2] = p[o + 2];
      if (held[i] === 1) {
        for (let k = o; k < o + 3; k++) p[k] = this.pinFrom[k] + (this.pinTarget[k] - this.pinFrom[k]) * along;
        continue;
      }
      let vx = (v[o] + gx) * keep, vy = (v[o + 1] + gy) * keep, vz = (v[o + 2] + gz) * keep;
      // Air acts on the cloth mostly along its normal, a tenth of that along the surface.
      const nx = normals[o], ny = normals[o + 1], nz = normals[o + 2];
      const rx = air[o] - vx, ry = air[o + 1] - vy, rz = air[o + 2] - vz;
      const push = 0.9 * (rx * nx + ry * ny + rz * nz);
      vx += take * (0.1 * rx + push * nx); vy += take * (0.1 * ry + push * ny); vz += take * (0.1 * rz + push * nz);
      p[o] += h * vx; p[o + 1] += h * vy; p[o + 2] += h * vz;
    }
  }

  private solve(): void {
    const h = this.sub[0];
    // Pairs as offsets into the positions, and a weight per point that is 0 for a held one: the loop that costs.
    const oa = this.ends, rest = this.links.rest, kind = this.links.kind, p = this.positions, w = this.weight, soft = this.soft;
    for (let k = 0; k < 3; k++) soft[k] = this.alpha[k] / (h * h);
    for (let k = 0, n = rest.length; k < n; k++) {
      const oi = oa[2 * k], oj = oa[2 * k + 1], wi = w[oi], wj = w[oj];
      const dx = p[oj] - p[oi], dy = p[oj + 1] - p[oi + 1], dz = p[oj + 2] - p[oi + 2];
      const d2 = dx * dx + dy * dy + dz * dz, under = (wi + wj + soft[kind[k]]) * d2;
      if (!(under > 1e-18)) continue;
      const s = (d2 - rest[k] * Math.sqrt(d2)) / under;
      p[oi] += wi * s * dx; p[oi + 1] += wi * s * dy; p[oi + 2] += wi * s * dz;
      p[oj] -= wj * s * dx; p[oj + 1] -= wj * s * dy; p[oj + 2] -= wj * s * dz;
    }
  }

  private attach(): void {
    if (this.maxStretch === 0) return;
    const p = this.positions, anchor = this.anchor, reach = this.reach, held = this.held;
    for (let i = 0; i < anchor.length; i++) {
      const j = anchor[i];
      if (j < 0 || held[i] === 1) continue;
      const o = i * 3, q = j * 3;
      const dx = p[o] - p[q], dy = p[o + 1] - p[q + 1], dz = p[o + 2] - p[q + 2];
      const d2 = dx * dx + dy * dy + dz * dz, most = reach[i];
      if (d2 <= most * most) continue;
      const s = most / Math.sqrt(d2);
      p[o] = p[q] + dx * s; p[o + 1] = p[q + 1] + dy * s; p[o + 2] = p[q + 2] + dz * s;
    }
  }

  private collideCapsules(world: ClothWorld, touching: number): void {
    const along = this.sub[1], share = this.sub[2];
    const p = this.positions, prev = this.previous, held = this.held, friction = this.friction;
    for (let k = 0; k < touching; k++) {
      const c = world.capsules[world.near[k]], now = c.now, was = c.before;
      const ax = was[0] + (now[0] - was[0]) * along, ay = was[1] + (now[1] - was[1]) * along, az = was[2] + (now[2] - was[2]) * along;
      const ex = was[3] + (now[3] - was[3]) * along - ax, ey = was[4] + (now[4] - was[4]) * along - ay, ez = was[5] + (now[5] - was[5]) * along - az;
      const e2 = ex * ex + ey * ey + ez * ez, reach = c.radius + this.thickness;
      for (let i = 0; i < held.length; i++) {
        if (held[i] === 1) continue;
        const o = i * 3;
        let t = e2 > 0 ? ((p[o] - ax) * ex + (p[o + 1] - ay) * ey + (p[o + 2] - az) * ez) / e2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        let nx = p[o] - ax - ex * t, ny = p[o + 1] - ay - ey * t, nz = p[o + 2] - az - ez * t;
        const d2 = nx * nx + ny * ny + nz * nz;
        if (d2 >= reach * reach) continue;
        const d = Math.sqrt(d2);
        if (d > 1e-9) { nx /= d; ny /= d; nz /= d; } else { nx = 0; ny = 1; nz = 0; }
        const depth = reach - d;
        p[o] += nx * depth; p[o + 1] += ny * depth; p[o + 2] += nz * depth;
        // Friction against the collider's own motion at the contact.
        let mx = p[o] - prev[o] - ((now[0] - was[0]) * (1 - t) + (now[3] - was[3]) * t) * share;
        let my = p[o + 1] - prev[o + 1] - ((now[1] - was[1]) * (1 - t) + (now[4] - was[4]) * t) * share;
        let mz = p[o + 2] - prev[o + 2] - ((now[2] - was[2]) * (1 - t) + (now[5] - was[5]) * t) * share;
        const mn = mx * nx + my * ny + mz * nz;
        mx -= mn * nx; my -= mn * ny; mz -= mn * nz;
        const slide = Math.sqrt(mx * mx + my * my + mz * mz);
        if (!(slide > 0)) continue;
        const stop = Math.min(1, friction * depth / slide);
        p[o] -= mx * stop; p[o + 1] -= my * stop; p[o + 2] -= mz * stop;
      }
    }
  }

  /**
   * Once a step: for each point, the surface of the world it may meet, as a plane. A ray along its motion finds what
   * it would cross, the closest point what it rests against.
   */
  private probe(world: ClothWorld): void {
    const physics = world.physics!, p = this.positions, v = this.velocity, planes = this.planes, planed = this.planed;
    const H = world.timestep, ray = world.ray, close = world.close, filter = world.filter;
    let fastest = 0;
    for (let o = 0; o < p.length; o += 3) fastest = Math.max(fastest, v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2]);
    // One search from the middle of the net says whether any collider is near enough to matter.
    const box = this.bounds(), queries = physics._q, args = queries[0], cand = world.cand;
    const wx = box[3] - box[0], wy = box[4] - box[1], wz = box[5] - box[2];
    args[0] = box[0] + wx / 2; args[1] = box[1] + wy / 2; args[2] = box[2] + wz / 2;
    args[3] = Math.sqrt(wx * wx + wy * wy + wz * wz) / 2 + this.thickness + Math.sqrt(fastest) * H + 0.05;
    if (!queries[2](physics, cand, close, filter)) {
      planed.fill(0);
      this.fresh.fill(0);
      return;
    }
    // A door or a lift moves under points that stand still: beside one, every point asks every step.
    const still = !queries[2](physics, cand, close, world.movers);
    const asked = this.asked, fresh = this.fresh;
    for (let i = 0; i < this.held.length; i++) {
      if (this.held[i] === 1) continue;
      const o = i * 3, q = i * 4;
      const x = p[o], y = p[o + 1], z = p[o + 2], vx = v[o], vy = v[o + 1], vz = v[o + 2];
      if (fresh[i] > 0 && still) {
        const ax = x - asked[o], ay = y - asked[o + 1], az = z - asked[o + 2];
        if (ax * ax + ay * ay + az * az < KEPT_ANSWER * KEPT_ANSWER) {
          fresh[i]--;
          continue;
        }
      }
      asked[o] = x; asked[o + 1] = y; asked[o + 2] = z;
      // Spread over the steps, so the points of a resting cloth do not all ask again in one.
      fresh[i] = ASK_AGAIN - (i & 7);
      const travel = Math.sqrt(vx * vx + vy * vy + vz * vz) * H;
      let nx = 0, ny = 0, nz = 0, sx = 0, sy = 0, sz = 0;
      // The ray and the point search both start at the point.
      args[0] = x; args[1] = y; args[2] = z; args[3] = vx; args[4] = vy; args[5] = vz; args[6] = travel + this.thickness;
      if (travel > this.thickness && queries[1](physics, ray, filter) && ray.distance > 0) {
        nx = ray.normal[0]; ny = ray.normal[1]; nz = ray.normal[2];
        sx = ray.point[0]; sy = ray.point[1]; sz = ray.point[2];
      } else {
        args[3] = this.thickness + travel + 0.02;
        if (!queries[2](physics, cand, close, filter)) {
          planed[i] = 0;
          continue;
        }
        // Inside a solid the query has no direction: the plane of the step before still says which way is out.
        if (close.inside && close.distance === 0) continue;
        sx = close.point[0]; sy = close.point[1]; sz = close.point[2];
        nx = x - sx; ny = y - sy; nz = z - sz;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (!(l > 1e-9)) continue;
        nx /= l; ny /= l; nz /= l;
      }
      planes[q] = nx; planes[q + 1] = ny; planes[q + 2] = nz; planes[q + 3] = nx * sx + ny * sy + nz * sz + this.thickness;
      planed[i] = 1;
    }
  }

  private collidePlanes(): void {
    const p = this.positions, prev = this.previous, planes = this.planes, planed = this.planed, held = this.held;
    for (let i = 0; i < held.length; i++) {
      if (planed[i] === 0 || held[i] === 1) continue;
      const o = i * 3, q = i * 4, nx = planes[q], ny = planes[q + 1], nz = planes[q + 2];
      const depth = planes[q + 3] - (nx * p[o] + ny * p[o + 1] + nz * p[o + 2]);
      if (!(depth > 0)) continue;
      p[o] += nx * depth; p[o + 1] += ny * depth; p[o + 2] += nz * depth;
      let mx = p[o] - prev[o], my = p[o + 1] - prev[o + 1], mz = p[o + 2] - prev[o + 2];
      const mn = mx * nx + my * ny + mz * nz;
      mx -= mn * nx; my -= mn * ny; mz -= mn * nz;
      const slide = Math.sqrt(mx * mx + my * my + mz * mz);
      if (!(slide > 0)) continue;
      const stop = Math.min(1, this.friction * depth / slide);
      p[o] -= mx * stop; p[o + 1] -= my * stop; p[o + 2] -= mz * stop;
    }
  }

  /** The last word on thin walls: a point that would cross one during the step stops in front of it. */
  private stopAtWalls(world: ClothWorld): void {
    const physics = world.physics!, p = this.positions, from = this.stepStart, v = this.velocity, ray = world.ray;
    for (let i = 0; i < this.held.length; i++) {
      if (this.held[i] === 1) continue;
      const o = i * 3, dx = p[o] - from[o], dy = p[o + 1] - from[o + 1], dz = p[o + 2] - from[o + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      // A shorter way than the kept distance cannot cross a wall the point was that far from.
      if (d2 <= this.thickness * this.thickness * 0.25) continue;
      const queries = physics._q, args = queries[0];
      args[0] = from[o]; args[1] = from[o + 1]; args[2] = from[o + 2]; args[3] = dx; args[4] = dy; args[5] = dz; args[6] = Math.sqrt(d2);
      if (!queries[1](physics, ray, world.filter) || !(ray.distance > 0)) continue;
      const nx = ray.normal[0], ny = ray.normal[1], nz = ray.normal[2], t = this.thickness;
      p[o] = ray.point[0] + nx * t; p[o + 1] = ray.point[1] + ny * t; p[o + 2] = ray.point[2] + nz * t;
      const into = v[o] * nx + v[o + 1] * ny + v[o + 2] * nz;
      if (into < 0) { v[o] -= into * nx; v[o + 1] -= into * ny; v[o + 2] -= into * nz; }
    }
  }
}

function span(p: Float64Array, i: number, j: number): number {
  const dx = p[j * 3] - p[i * 3], dy = p[j * 3 + 1] - p[i * 3 + 1], dz = p[j * 3 + 2] - p[i * 3 + 2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** The cloths of a game, their colliders and the wind over them. */
export class ClothWorld {
  /** Length of a fixed step, s. */
  readonly timestep: number;
  /** Substeps of a fixed step. */
  readonly substeps: number;
  /** The cloths, in the order they were added. */
  readonly cloths: readonly Cloth[] = [];
  /** @internal */ readonly capsules: ClothCapsule[] = [];
  /** @internal The capsules that reach the cloth being stepped. */
  near = new Int32Array(8);
  /** @internal */ readonly gravity: Float64Array;
  /** @internal */ readonly wind = new Float64Array(3);
  /** @internal The wind's direction and one across it. */
  readonly windAxis = new Float64Array(6);
  /** @internal */ windSpeed = 0;
  /** @internal */ readonly gust: number;
  /** @internal Phases of the three gust waves. */
  readonly phase = new Float64Array(3);
  /** @internal */ readonly physics: World | null;
  /** @internal */ readonly filter: QueryFilterOptions;
  /** @internal The same colliders without the static ones: those that may move under a resting point. */
  readonly movers: QueryFilterOptions;
  /** @internal Records the queries fill; their shape is that of RayHit and PointHit. */
  readonly ray: RayHit = { hit: false, collider: 0, body: null, distance: 0, point: new Float64Array(3), normal: new Float64Array(3), triangle: -1 };
  /** @internal */ readonly close: PointHit = { hit: false, collider: 0, body: null, distance: 0, point: new Float64Array(3), normal: new Float64Array(3), inside: false };
  /** @internal The nodes a query of the physics world visits: its broad phase has at most twice this many colliders. */
  readonly cand: Int32Array;
  private readonly frequency: number;
  private readonly offset = new Float64Array(3);
  private readonly maxSteps: number;
  /** Time left over, time simulated, and how far between the last two steps the picture is. */
  private readonly clock = Float64Array.of(0, 0, 1);

  /** @internal Made by createClothWorld. */
  constructor(options: ClothWorldOptions = {}) {
    this.timestep = number(options.timestep, 1 / 60, 'createClothWorld: timestep', 1e-4, 0.1);
    this.substeps = number(options.substeps, 3, 'createClothWorld: substeps', 1, MOST_SUBSTEPS) | 0;
    this.maxSteps = number(options.maxStepsPerCall, 4, 'createClothWorld: maxStepsPerCall', 1, 1000) | 0;
    this.gravity = vector(options.gravity, 0, -9.81, 0, 'createClothWorld: gravity');
    this.gust = number(options.gust, 0.5, 'createClothWorld: gust', 0, 1);
    this.frequency = number(options.gustFrequency, 0.4, 'createClothWorld: gustFrequency', 0, 100);
    const seed = number(options.seed, 1, 'createClothWorld: seed', -0x80000000, 0xffffffff) | 0;
    for (let i = 0; i < 3; i++) {
      // A multiplicative hash (Knuth) spreads neighbouring seeds over the circle.
      this.offset[i] = (Math.imul(seed + i * 0x3c6ef35f, 0x9e3779b1) >>> 0) / 0x100000000;
    }
    this.physics = options.world ?? null;
    this.cand = new Int32Array(this.physics === null ? 0 : Math.max(1024, this.physics.config.maxColliders));
    this.filter = options.filter ?? DEFAULT_FILTER;
    // Field by field: a QueryFilter's mask is a getter, which a spread would drop.
    const { mask, excludeBody, excludeBody2, includeSensors, excludeDynamic } = this.filter;
    this.movers = { mask: mask ?? 0xffffffff, excludeBody, excludeBody2, includeSensors, excludeDynamic, excludeStatic: true };
    const wind = vector(options.wind, 0, 0, 0, 'createClothWorld: wind');
    this.setWind(wind[0], wind[1], wind[2]);
  }

  /** Adds a cloth. It starts at rest in the shape of its definition. */
  add(def: ClothDef): Cloth {
    const cloth = new Cloth(this, def);
    (this.cloths as Cloth[]).push(cloth);
    return cloth;
  }

  /** Adds a capsule every cloth gives way to; give one point twice for a sphere. */
  addCapsule(a: ArrayLike<number>, b: ArrayLike<number>, radius: number): ClothCapsule {
    const capsule = new ClothCapsule(this, a, b, radius);
    this.capsules.push(capsule);
    if (this.capsules.length > this.near.length) this.near = new Int32Array(this.near.length * 2);
    this.wake();
    return capsule;
  }

  /** Changes the wind, m/s. Above 0.5 m/s no cloth sleeps. */
  setWind(x: number, y: number, z: number): void {
    if (!Number.isFinite(x + y + z)) fail('setWind: the velocity is not finite');
    const w = this.wind, axis = this.windAxis;
    if (w[0] === x && w[1] === y && w[2] === z) return;
    w[0] = x; w[1] = y; w[2] = z;
    const speed = Math.sqrt(x * x + y * y + z * z);
    this.windSpeed = speed;
    if (speed > 0) {
      axis[0] = x / speed; axis[1] = y / speed; axis[2] = z / speed;
      // Across the wind: to its side, or along x when it blows straight up or down.
      let sx = -axis[2], sz = axis[0];
      const l = Math.sqrt(sx * sx + sz * sz);
      if (l > 1e-6) { sx /= l; sz /= l; } else { sx = 1; sz = 0; }
      axis[3] = sx; axis[4] = 0; axis[5] = sz;
    }
    for (let i = 0; i < this.cloths.length; i++) this.cloths[i].rouse();
  }

  /** Wakes every cloth. */
  wake(): void {
    for (let i = 0; i < this.cloths.length; i++) this.cloths[i].wake();
  }

  /** Advances by `dt` seconds of real time in fixed steps; time past `maxStepsPerCall` steps is dropped. */
  step(dt: number): void {
    if (!(dt >= 0 && dt < Infinity)) return;
    const c = this.clock, h = this.timestep;
    c[0] += dt;
    for (let n = 0; c[0] >= h && n < this.maxSteps; n++) {
      this.fixedStep();
      c[0] -= h;
    }
    if (c[0] >= h) c[0] %= h;
    c[2] = c[0] / h;
  }

  /** One fixed step, for a game that keeps the time itself; `write` then shows where it ended. */
  fixedStep(): void {
    const c = this.clock, t = c[1] += this.timestep, turn = t * this.frequency, phase = this.phase;
    phase[0] = turn + this.offset[0];
    phase[1] = turn * 2.17 + this.offset[1];
    phase[2] = turn * 1.43 + this.offset[2];
    c[2] = 1;
    for (let i = 0; i < this.cloths.length; i++) this.cloths[i].fixedStep(this);
    for (let i = 0; i < this.capsules.length; i++) this.capsules[i].before.set(this.capsules[i].now);
  }

  /**
   * Gives the drawn cloths their shape: call it once a frame, after `step`. A cloth is shown between its last two
   * steps by the time left over. A resting or inactive cloth is written once and uploads nothing more.
   */
  write(): void {
    const alpha = this.clock[2];
    for (let i = 0; i < this.cloths.length; i++) {
      const cloth = this.cloths[i], drawing = cloth.drawing;
      if (drawing === null || !drawing.object.alive || ((cloth.sleeping || !cloth.active) && !drawing.stale)) continue;
      drawing.alpha[0] = cloth.sleeping ? 1 : alpha;
      drawing.writeBetween(cloth.stepStart, cloth.positions);
    }
  }

  /** @internal */
  _remove(cloth: Cloth): void {
    const list = this.cloths as Cloth[], i = list.indexOf(cloth);
    if (i >= 0) list.splice(i, 1);
  }

  /** @internal */
  _removeCapsule(capsule: ClothCapsule): void {
    const i = this.capsules.indexOf(capsule);
    if (i >= 0) this.capsules.splice(i, 1);
    this.wake();
  }
}

/** A world of cloths. */
export function createClothWorld(options?: ClothWorldOptions): ClothWorld {
  return new ClothWorld(options);
}
