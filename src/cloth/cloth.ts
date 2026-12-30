// One cloth: a fine net for near by and one of every second point for further away, and the pose that is drawn. The
// drawn points are always those of the fine net, so a change of net changes no mesh: what the two nets disagree about at
// that moment is kept and fades out.
import { fail } from '../core/assert.ts';
import type { Backdrop } from './contact.ts';
import { ClothDrawing, type ClothInstanceOptions, type ClothScene } from './draw.ts';
import { type Fabric, checkFabric, fabrics } from './fabric.ts';
import { PatchDrawing, type DrawPatch } from './patch-draw.ts';
import { Frame } from './frame.ts';
import type { ClothShape } from './rest.ts';
import { Net } from './solve.ts';
import { netFrames, Surface } from './surface.ts';

/** A cloth: its shape and fabric, where it hangs, what holds it and what is around it. */
export interface ClothDef extends ClothShape {
  /** Physical properties of the weave. @default fabrics.cotton */
  readonly fabric?: Fabric;
  /** World position of the local origin in metres. @default [0, 0, 0] */
  readonly position?: ArrayLike<number>;
  /** Owner orientation as a unit quaternion. @default [0, 0, 0, 1] */
  readonly quaternion?: ArrayLike<number>;
  /** A longer move of the owner carries the cloth along instead of pulling it by its pins. Metres. @default 0.5 */
  readonly teleportDistance?: number;
  /** Points that are held: the top row, its two corners, or a list of indices (row × columns + column). @default 'top' */
  readonly pins?: 'top' | 'corners' | ArrayLike<number>;
  /**
   * How strongly points are drawn to where they were made, 1/s²: one number for all or one for each. A curtain that is tied
   * back has some 200 around its waist. 0, or left out: it hangs from its pins alone.
   * @default 0
   */
  readonly drive?: number | ArrayLike<number>;
  /** A point gets no further from its nearest pin than this times its way along the net. @default 1.01 */
  readonly maxStretch?: number;
  /** Distance kept from bodies and walls, m. @default 0.012 */
  readonly thickness?: number;
  /**
   * Distance kept from cloth, itself included, m. Defaults to 1.2 times the longest thread at each point.
   * A distance of 0 lets layers pass through each other.
   * @default automatic
   */
  readonly clearance?: number;
  /** The walls around it. */
  readonly backdrop?: Backdrop;
  /** The net that moves it. 'auto', which is also what it has if this is left out, starts fine and leaves the choice to `look`. @default 'auto' */
  readonly detail?: Detail | 'auto';
}

/** Which net moves a cloth: the fine one, every second point of it, or none, and then it goes back to how it was made. */
export type Detail = 'fine' | 'coarse' | 'still';

function checkDetail(detail: Detail | 'auto'): void {
  if (detail !== 'auto' && detail !== 'fine' && detail !== 'coarse' && detail !== 'still') {
    fail(`cloth: detail must be auto, fine, coarse or still, got ${String(detail)}`);
  }
}

/** Seconds that the difference between two nets takes to fade, and the way back to the shape it was made in. */
const fadeNet = 0.5, fadeHome = 1.2;
/** Sweeps that even out the threads of a net that has just got its shape from the other one. */
const evenings = 8;
/** Seconds between two pictures of a cloth that is out of view, but `watched`. */
const watchEvery = 0.05;

function heldPoints(pins: ClothDef['pins'], columns: number, rows: number): Uint8Array {
  const held = new Uint8Array(columns * rows);
  if (pins === undefined || pins === 'top') held.fill(1, 0, columns);
  else if (pins === 'corners') held[0] = held[columns - 1] = 1;
  else for (let k = 0; k < pins.length; k++) {
    const i = pins[k];
    if (!(Number.isInteger(i) && i >= 0 && i < held.length)) fail(`cloth: pin ${i} is no point of a net of ${held.length}`);
    held[i] = 1;
  }
  return held;
}

/** Hangs the points of the fine net on the smooth surface of the coarse one: on one, two or four points of it. */
class Refining {
  readonly from: Net;
  readonly to: Net;
  /** What each of 4 parents sees of the point: the shares along its threads and the height. */
  private readonly offsets: Float64Array;
  private readonly frames: Float64Array;

  constructor(from: Net, to: Net) {
    this.from = from;
    this.to = to;
    this.offsets = new Float64Array(to.count * 12);
    const surface = new Surface(from.rest, from.columns, from.rows), { shares } = surface, even = [0.25, 0.25, 0.25, 0.25];
    this.frames = surface.frames;
    for (let i = 0; i < to.count; i++) {
      const parents = [0, 1, 2, 3].map((k) => this.parent(i, k)), place = [to.rest[i * 3], to.rest[i * 3 + 1], to.rest[i * 3 + 2]];
      surface.hang(place, [0, 0, 1], parents, even, 0);
      parents.forEach((q, k) => {
        for (let a = 0; a < 3; a++) for (let x = 0; x < 3; x++) this.offsets[i * 12 + k * 3 + a] += (place[x] - from.rest[q * 3 + x]) * shares[q * 9 + a * 3 + x];
      });
    }
  }

  private parent(i: number, k: number): number {
    const c = i % this.to.columns, r = (i - c) / this.to.columns;
    return ((r + (k >> 1)) >> 1) * this.from.columns + ((c + (k & 1)) >> 1);
  }

  /** The points of the fine net for those of the coarse one in `p`. */
  points(p: Float64Array, out: Float64Array): void {
    const { offsets, frames, from: { columns: wide, rows: high }, to: { columns, rows } } = this;
    netFrames(p, wide, high, frames);
    for (let r = 0, o = 0, w = 0; r < rows; r++) {
      const top = (r >> 1) * wide, under = ((r + 1) >> 1) * wide;
      for (let c = 0; c < columns; c++, o += 3) {
        const left = c >> 1, right = (c + 1) >> 1;
        let x = 0, y = 0, z = 0;
        for (let k = 0; k < 4; k++, w += 3) {
          const q = (k < 2 ? top : under) + (k & 1 ? right : left), f = q * 9, a = offsets[w], b = offsets[w + 1], d = offsets[w + 2];
          x += p[q * 3] + frames[f] * a + frames[f + 3] * b + frames[f + 6] * d;
          y += p[q * 3 + 1] + frames[f + 1] * a + frames[f + 4] * b + frames[f + 7] * d;
          z += p[q * 3 + 2] + frames[f + 2] * a + frames[f + 5] * b + frames[f + 8] * d;
        }
        out[o] = x * 0.25; out[o + 1] = y * 0.25; out[o + 2] = z * 0.25;
      }
    }
  }

  /** Hands the motion of the coarse net to the fine one. */
  refine(): void {
    const { from, to } = this;
    this.points(from.stepStart, to.stepStart);
    this.points(from.positions, to.positions);
    for (let i = 0; i < to.count; i++) for (let x = 0; x < 3; x++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += from.velocity[this.parent(i, k) * 3 + x];
      to.velocity[i * 3 + x] = v / 4;
    }
  }

  /** Hands the motion of the fine net to the coarse one. */
  coarsen(): void {
    const { from, to } = this;
    for (let i = 0; i < from.count; i++) {
      const c = i % from.columns, j = (i - c) * 2 / from.columns * to.columns + c * 2;
      for (let x = 0; x < 3; x++) {
        from.stepStart[i * 3 + x] = to.stepStart[j * 3 + x];
        from.positions[i * 3 + x] = to.positions[j * 3 + x];
        from.velocity[i * 3 + x] = to.velocity[j * 3 + x];
      }
    }
  }
}

/** A sheet with one drawn surface and up to two simulation nets. */
export class Cloth {
  /** @internal */ owner: { remove(cloth: Cloth): void } | null = null;
  private drawing: PatchDrawing | ClothDrawing | null = null;
  private needsWrite = false;
  /** The mean velocity of the air here, m/s, how far it swings around it as a share, and the speed of its eddies. */
  readonly wind = new Float64Array(3);
  gust = 1;
  eddies = 0;
  private on = true;
  private readonly frame = new Frame();
  private readonly applied = new Frame();
  private readonly teleportDistance: number;
  private readonly maxStretch: number;
  /** Local rest points except where a pin was moved. Their world targets are the two nets' home points. */
  private readonly local: Float64Array;
  /** 0 for a free point, 1 for an original pin, 2 for an edited pin. */
  private readonly held: Uint8Array;
  private readonly coarseHeld: Uint8Array | null;
  private fineOnly = false;
  /** The pins have new targets to reach over the next fixed step. @internal */
  moving = false;
  /** Pairs of points that can push each other must be found afresh. @internal */
  rewired = false;
  /** Whether `look` chooses the net. @internal */
  auto = true;
  /** Whether the last call of `step` changed what is drawn. @internal */
  posed = true;
  /** A reset or teleport supplied a pose even if the next step skips interpolation. @internal */
  pendingPose = false;
  /** Whether a camera sees it: `look` says so. Out of view nothing is worked out to be drawn. @internal */
  seen = true;
  /** Set this for one whose shadow falls into the picture. It is then drawn out of view too, some twenty times a second. */
  watched = false;
  /** It was made through a heavier cloth of its world. Nothing keeps the two apart, so a wind that swings it shows. @internal */
  stuck = false;
  readonly fabric: Fabric;
  readonly position: Float64Array;
  /** The fine net, and the coarse one where the counts of points are odd. @internal */
  readonly fine: Net;
  /** @internal */
  readonly coarse: Net | null;
  /** Lists of one net each: of the fine one, and of the coarse one. */
  private readonly ones: readonly (readonly Net[])[];
  readonly thickness: number;
  /** Mean distance between two points of the fine net, m. */
  readonly spacing: number;
  readonly backdrop: Backdrop | null;
  /** Lower and upper corner of the moving net. */
  readonly bounds = new Float64Array(6);
  /** How far the wind has carried the eddies. @internal */
  readonly drift = new Float64Array(3);
  /** Seconds since a body last touched it, and since it last moved. @internal */
  sinceTouch = Infinity;
  /** @internal */
  quiet = 0;
  /** The speed of its quickest point, m/s. @internal */
  speed = 0;
  /** Nothing moves it by itself in this step. @internal */
  idle = false;
  /** It takes every step: a body is at it or was a moment ago, or it flies about. @internal */
  busy = false;
  /** How many fixed steps its last step does for, 1 or 2, and how many of them have passed before this one. @internal */
  span = 1;
  /** @internal */
  gone = 0;
  /** In which of two steps in a row it takes the one that does for both. Cloths that hang together have the same. @internal */
  turn = 0;
  private readonly refining: Refining | null;
  private readonly surface: Surface;
  /** The points that are drawn, and what fades out of them. @internal */
  readonly shown: Float64Array;
  private readonly rest: Float64Array;
  private fade = 0;
  private fadeTime = fadeNet;
  private caught = false;
  /** Seconds since it was drawn, and whether it moved unseen in them. */
  private waited = 0;
  private missed = false;
  private now: Detail = 'fine';
  private asleep = false;
  /** A cloth that falls asleep is drawn once more where it came to rest. */
  private lastPose = false;

  /** `id` tells it from the other cloths of its world, `h` is the length of a small step, `folds` how many of them pass between two sweeps over the folds. @internal */
  constructor(def: ClothDef, id: number, h: number, folds: number) {
    const { columns, rows, fabric = fabrics.cotton, quaternion, position = [0, 0, 0], teleportDistance = 0.5, maxStretch = 1.01, thickness = 0.012 } = def;
    checkFabric(fabric);
    if (def.detail !== undefined) checkDetail(def.detail);
    this.frame.set(position, quaternion);
    this.applied.copy(this.frame);
    if (!(teleportDistance >= 0 && teleportDistance <= 1e6)) fail(`cloth: teleportDistance must lie between 0 and 1000000, got ${teleportDistance}`);
    this.teleportDistance = teleportDistance;
    this.maxStretch = maxStretch;
    if (!(maxStretch >= 1 && maxStretch < Infinity)) fail(`cloth: maxStretch must be finite and at least 1, got ${maxStretch}`);
    if (!(thickness >= 0 && thickness < Infinity)) fail(`cloth: thickness must be finite and non-negative, got ${thickness}`);
    this.fabric = fabric;
    this.position = this.applied.position;
    const fine = this.fine = new Net(def, fabric, id * 2), held = this.held = heldPoints(def.pins, columns, rows);
    this.local = fine.rest.slice();
    const { drive } = def;
    if (drive !== undefined && typeof drive !== 'number' && drive.length !== fine.count) fail(`cloth: expected ${fine.count} drive values, got ${drive.length}`);
    const driven = drive === undefined || drive === 0 ? null : typeof drive === 'number' ? new Float64Array(fine.count).fill(drive) : Float64Array.from(drive);
    if (driven && !driven.every((k) => k >= 0 && k < Infinity)) fail(`cloth: drive is a number of 0 or more, or ${fine.count} of them`);
    fine.drive = driven;
    this.coarse = this.coarseHeld = null;
    if (!fine.wrap && columns % 2 === 1 && rows % 2 === 1 && columns > 4 && rows > 4) {
      const wide = (columns + 1) / 2, high = (rows + 1) / 2, points = new Float64Array(wide * high * 3), pins = this.coarseHeld = new Uint8Array(wide * high), drawn = driven && new Float64Array(wide * high);
      for (let i = 0; i < wide * high; i++) {
        const c = i % wide, j = (i - c) / wide * 2 * columns + c * 2;
        for (let x = 0; x < 3; x++) points[i * 3 + x] = fine.rest[j * 3 + x];
        pins[i] = held[j];
        if (drawn) drawn[i] = driven![j];
      }
      this.coarse = new Net({ columns: wide, rows: high, points }, fabric, id * 2 + 1);
      this.coarse.setHeld(pins, maxStretch);
      this.checkPins();
      this.coarse.drive = drawn;
    }
    this.ones = [[fine], this.coarse ? [this.coarse] : []];
    fine.setHeld(held, maxStretch);
    const { spacingAcross, spacingDown } = fine.made;
    this.thickness = thickness;
    this.spacing = Math.max(spacingAcross, spacingDown);
    if (def.clearance !== undefined && !(def.clearance >= 0 && def.clearance < Infinity)) fail(`cloth: clearance is a distance of 0 or more, got ${def.clearance}`);
    fine.keepOff(def.clearance);
    this.coarse?.keepOff(def.clearance);
    this.backdrop = def.backdrop ?? null;
    this.auto = def.detail === undefined || def.detail === 'auto';
    if (def.detail === 'still' || (def.detail === 'coarse' && this.least !== fine)) this.now = def.detail;
    for (const net of [fine, this.coarse]) {
      if (!net) continue;
      for (let o = 0; o < net.home.length; o += 3) this.frame.world(net.rest, o, net.home);
      net.reset();
      net.setStep(h, folds);
    }
    this.refining = this.coarse && new Refining(this.coarse, fine);
    this.surface = new Surface(fine.rest, columns, rows, 'cloth', fine.wrap);
    this.shown = fine.home.slice();
    this.rest = new Float64Array(fine.count * 3);
    this.measure();
  }

  /** Columns of the fine net. */
  get columns(): number { return this.fine.columns; }
  /** Rows of the fine net. */
  get rows(): number { return this.fine.rows; }
  /** Number of points in the drawn pose. */
  get count(): number { return this.fine.count; }
  /** Interpolated world positions in row order, three numbers per point. Read only. */
  get positions(): Float64Array { return this.shown; }
  /** Whether the last step prepared a new pose for a manual joint upload. */
  get poseChanged(): boolean { return this.posed; }
  /** Whether this sheet started through a heavier sheet still in the world. */
  get initialOverlap(): boolean { return this.stuck; }
  /** The first object of the drawing, or null before drawing or after removal. */
  get object(): ClothDrawing['object'] | null {
    const d = this.drawing;
    return d instanceof ClothDrawing ? d.object : d?.objects[0] ?? null;
  }

  /** Whether the world moves it. A paused cloth keeps its shape and follows its owner on resuming. */
  get running(): boolean { return this.on; }
  set running(on: boolean) {
    if (this.on === on) return;
    this.on = on;
    if (on) {
      this.fine.velocity.fill(0);
      this.coarse?.velocity.fill(0);
      this.speed = 0;
      // The picture can be a step behind either net or midway through a change of detail. Carry it
      // separately and let the usual transition absorb the difference when the solver resumes.
      const { shown, rest, applied, frame } = this;
      const keep = this.now !== 'still' || this.caught || this.fade > 0;
      if (keep && this.moving) {
        for (let o = 0; o < shown.length; o += 3) {
          applied.local(shown[o], shown[o + 1], shown[o + 2], shown, o);
          frame.world(shown, o, rest);
        }
      } else if (keep) rest.set(shown);
      this.carry();
      if (keep) {
        shown.set(rest);
        this.caught = true;
        this.fadeTime = this.now === 'still' ? fadeHome : fadeNet;
      }
    }
  }

  /** Whether the cloth rests until a body or an edit stirs it. */
  get sleeping(): boolean { return this.asleep; }
  /** The cheapest net that can represent the pins. @internal */
  get least(): Net { return this.fineOnly ? this.fine : this.coarse ?? this.fine; }
  /** Whether the last column joins the first. */
  get wrap(): boolean { return this.fine.wrap; }
  get detail(): Detail { return this.now; }
  /** The net that moves it now. @internal */
  get net(): Net | null { return this.now === 'fine' ? this.fine : this.now === 'coarse' ? this.coarse : null; }
  /** The net that moves it now, in a list. @internal */
  get alone(): readonly Net[] { return this.ones[this.now === 'fine' ? 0 : 1]; }
  /** Whether it has come to rest in the shape it was made in, so that a plain mesh can stand for it. */
  get settled(): boolean { return this.now === 'still' && this.fade === 0 && !this.caught && !this.moving && !this.held.includes(2); }

  /** Chooses the net that moves the cloth. It stays until 'auto' hands the choice back to `look`. */
  setDetail(detail: Detail | 'auto'): void {
    checkDetail(detail);
    this.auto = detail === 'auto';
    if (detail !== 'auto') this.level(detail);
  }

  /** Changes the net. Nothing jumps: the drawn shape goes over into the new one. @internal */
  level(detail: Detail): void {
    const next = detail === 'coarse' && this.least === this.fine ? 'fine' : detail, was = this.now;
    if (next === was) return;
    // Both nets will restart at their home points when leaving still. They already include any new frame.
    if (was === 'still' && this.moving) this.arrive();
    if (next === 'fine' && was === 'coarse') {
      this.refining!.refine();
      // Interpolating a folded edge can put an omitted pin away from its place on the rail.
      for (let i = 1; i < this.fine.columns; i += 2) {
        if (this.fine.weight[i] === 0) this.applied.world(this.fine.rest, i * 3, this.fine.positions);
      }
      this.fine.even(evenings);
    } else if (next === 'coarse' && was === 'fine') {
      // An opened pleat can span much more than the coarse thread across its fold. Give it its
      // length back before the next step turns that correction into speed.
      this.refining!.coarsen();
      this.coarse!.even(evenings);
    } else if (next !== 'still') { this.fine.reset(); this.coarse?.reset(); this.span = 1; this.gone = 0; }
    // The next `pose` finds out how far the new shape is from the one that was drawn last.
    this.rest.set(this.shown);
    this.caught = true;
    this.fadeTime = next === 'still' ? fadeHome : fadeNet;
    this.now = next;
    this.wake();
  }

  /** Ends a step that does for two in its middle, which is where the cloth is drawn when the second one begins. @internal */
  halve(): void {
    const { net } = this;
    this.span = 1;
    if (!net) return;
    const { stepStart: a, positions: b, weight } = net;
    for (let o = 0; o < b.length; o++) if (weight[(o - o % 3) / 3] > 0) b[o] = (a[o] + b[o]) / 2;
  }

  /** Starts solving a cloth that has come to rest. */
  wake(): void { this.quiet = 0; this.asleep = false; }

  /** Lets it rest: the world stops moving it, and it is drawn where it is. @internal */
  sleep(): void {
    const { net } = this;
    if (this.asleep || !net) return;
    net.stepStart.set(net.positions);
    net.velocity.fill(0);
    this.span = 1; this.gone = 0;
    this.asleep = true;
    this.lastPose = true;
  }

  /** A coarse net can stand for an unedited top edge, but must never omit a single attachment. */
  private checkPins(): void {
    const { held, fine: { columns } } = this;
    this.fineOnly = false;
    for (let i = 0; i < held.length; i++) {
      if (!held[i]) continue;
      const c = i % columns;
      if (c % 2 === 0 && (i - c) / columns % 2 === 0) continue;
      if (i < columns && held[i] === 1 && held[i - 1] === 1 && held[i + 1] === 1) continue;
      this.fineOnly = true;
      if (this.now === 'coarse') this.level('fine');
      return;
    }
  }

  private point(i: number): number {
    const { fine, coarse } = this;
    if (!(Number.isInteger(i) && i >= 0 && i < fine.count)) fail(`cloth: pin ${i} is no point of a net of ${fine.count}`);
    const c = i % fine.columns, r = (i - c) / fine.columns;
    return coarse && c % 2 === 0 && r % 2 === 0 ? r / 2 * coarse.columns + c / 2 : -1;
  }

  /** Updates the target on both nets. Rebuild the paths to the nearest pin only when a point changes hands. */
  private attach(i: number, j: number, state: number): void {
    const { fine, coarse, held, coarseHeld, maxStretch } = this;
    if (j >= 0) for (let k = 0; k < 3; k++) coarse!.home[j * 3 + k] = fine.home[i * 3 + k];
    if (held[i] !== state) {
      const changed = !held[i] || !state;
      held[i] = state;
      if (coarse) this.checkPins();
      if (changed) {
        this.rewired = true;
        fine.setHeld(held, maxStretch);
        if (j >= 0) { coarseHeld![j] = state; coarse!.setHeld(coarseHeld!, maxStretch); }
      }
    }
    this.moving = true;
    this.wake();
  }

  /** Holds a point where it is now, relative to the owner. */
  pin(i: number): void {
    const j = this.point(i);
    if (this.now === 'coarse' && j < 0) this.level('fine');
    const p = this.net?.positions ?? this.fine.home, o = (this.now === 'coarse' ? j : i) * 3;
    this.movePin(i, p[o], p[o + 1], p[o + 2]);
  }

  /** Lets a point go. Any drive on it draws it towards its original rest point again. */
  unpin(i: number): void {
    const j = this.point(i), { fine, local } = this;
    if (!this.held[i]) return;
    for (let k = i * 3; k < i * 3 + 3; k++) local[k] = fine.rest[k];
    this.frame.world(local, i * 3, fine.home);
    this.attach(i, j, 0);
  }

  /** Holds a point and moves it to a world position in metres over the next step. */
  movePin(i: number, x: number, y: number, z: number): void {
    const j = this.point(i), { home } = this.fine, o = i * 3;
    if (!Number.isFinite(x + y + z)) fail(`cloth: expected a finite position for pin ${i}, got ${x}, ${y}, ${z}`);
    this.frame.local(x, y, z, this.local, o);
    home[o] = x; home[o + 1] = y; home[o + 2] = z;
    this.attach(i, j, 2);
  }

  /** Moves the owner and its pins over the next step. Past teleportDistance or a quarter turn the whole cloth goes along. */
  setFrame(position: ArrayLike<number>, quaternion?: ArrayLike<number>): void {
    const { frame, local, fine, coarse } = this;
    if (!frame.set(position, quaternion)) return;
    for (let o = 0; o < local.length; o += 3) frame.world(local, o, fine.home);
    if (coarse) for (let i = 0; i < coarse.count; i++) {
      const c = i % coarse.columns, j = (i - c) * 2 / coarse.columns * fine.columns + c * 2;
      for (let k = 0; k < 3; k++) coarse.home[i * 3 + k] = fine.home[j * 3 + k];
    }
    this.moving = true;
    this.wake();
  }

  /** Moves the entire cloth rigidly, with no speed from the jump. */
  teleport(position: ArrayLike<number>, quaternion?: ArrayLike<number>): void {
    this.setFrame(position, quaternion);
    this.carry();
  }

  private carry(): void {
    this.frame.carry(this.applied, this.fine);
    if (this.coarse) this.frame.carry(this.applied, this.coarse);
    this.arrive();
  }

  /** Puts both nets back at rest in the current frame, keeping the pins. */
  reset(): void {
    this.fine.reset();
    this.coarse?.reset();
    this.speed = 0;
    this.arrive();
  }

  /** Nothing from before a jump may still be drawn, even part way through a change of net. */
  private arrive(): void {
    this.applied.copy(this.frame);
    this.span = 1; this.gone = 0;
    this.moving = this.caught = false;
    this.fade = 0;
    if (this.now === 'coarse') this.refining!.points(this.coarse!.positions, this.shown);
    else this.shown.set(this.net?.positions ?? this.fine.home);
    this.pendingPose = this.posed = this.lastPose = true;
    this.needsWrite = true;
    this.measure();
    this.wake();
  }

  /** Begins a step with new targets for the pins. @internal */
  beginMotion(): void {
    if (!this.net || this.frame.jumped(this.applied, this.teleportDistance)) this.carry();
    else this.applied.copy(this.frame);
  }

  /** Takes the pins along a straight path, arriving exactly at the targets on the last small step. @internal */
  sweep(net: Net, step: number, count: number): void {
    const { positions, weight, stepStart, home } = net, share = step / count;
    for (let i = 0; i < weight.length; i++) if (weight[i] === 0) {
      for (let o = i * 3; o < i * 3 + 3; o++) positions[o] = step === count ? home[o] : stepStart[o] + share * (home[o] - stepStart[o]);
    }
    if (step === count) this.moving = false;
  }

  /** Pushes the cloth around a place: `x`, `y`, `z` in m, a speed in m/s for its middle that is gone at `radius`. */
  push(x: number, y: number, z: number, vx: number, vy: number, vz: number, radius: number): boolean {
    if (!Number.isFinite(x + y + z + vx + vy + vz + radius) || radius < 0) {
      fail(`cloth: push needs finite coordinates, velocity and non-negative radius, got [${x}, ${y}, ${z}], [${vx}, ${vy}, ${vz}], ${radius}`);
    }
    const net = this.net;
    if (!net || !this.running || !(radius * radius > 0)) return false;
    const { positions: p, velocity: v, weight } = net, inverse = 1 / (radius * radius);
    let hit = false;
    for (let i = 0, o = 0; i < net.count; i++, o += 3) {
      const dx = p[o] - x, dy = p[o + 1] - y, dz = p[o + 2] - z, near = 1 - (dx * dx + dy * dy + dz * dz) * inverse;
      if (near <= 0 || weight[i] === 0) continue;
      const s = near * near;
      v[o] += vx * s; v[o + 1] += vy * s; v[o + 2] += vz * s;
      hit = true;
    }
    if (hit) { this.wake(); this.sinceTouch = 0; }
    return hit;
  }

  /** Finds the corners of the moving net. @internal */
  measure(): void {
    const p = this.net?.positions ?? this.fine.home, b = this.bounds;
    for (let k = 0; k < 3; k++) { b[k] = Infinity; b[k + 3] = -Infinity; }
    for (let o = 0; o < p.length; o += 3) for (let k = 0; k < 3; k++) { const x = p[o + k]; if (x < b[k]) b[k] = x; if (x > b[k + 3]) b[k + 3] = x; }
  }

  /**
   * Works out the points to draw, `alpha` of the way through the last step, `dt` seconds after the last call. `stepped`
   * says that a step was taken since then: the coarse net is for far cloth, which is not drawn between two steps.
   * @internal
   */
  pose(alpha: number, dt: number, stepped: boolean): void {
    const { shown, rest, net, fine } = this, passed = this.waited += dt;
    const kept = this.seen || this.watched, due = this.seen ? stepped || net !== this.coarse || this.missed || this.lastPose : this.watched && passed >= watchEvery;
    this.missed ||= !kept;
    this.posed = due && (this.lastPose || this.caught || this.fade > 0 || (net !== null && !this.asleep));
    if (!this.posed) return;
    this.needsWrite = true;
    this.waited = 0;
    // One that comes into view shows where it is by now: nobody has seen what it was.
    if (this.missed) { this.missed = this.caught = false; this.fade = 0; }
    this.lastPose = false;
    if (!net) shown.set(fine.home);
    else {
      const { stepStart: a, positions: b } = net, at = net === fine ? shown : net.previous, share = (this.gone + alpha) / this.span;
      for (let o = 0; o < a.length; o++) at[o] = a[o] + (b[o] - a[o]) * share;
      if (net !== fine) this.refining!.points(at, shown);
    }
    if (this.caught) {
      for (let o = 0; o < shown.length; o++) rest[o] -= shown[o];
      this.caught = false;
      this.fade = 1;
    } else if (this.fade > 0) this.fade = Math.max(0, this.fade - passed / this.fadeTime);
    if (this.fade > 0) {
      const s = this.fade * this.fade * (3 - 2 * this.fade);
      for (let o = 0; o < shown.length; o++) shown[o] += rest[o] * s;
    }
  }

  /** Adds a single mesh made with clothMesh or clothSkin. */
  draw(scene: ClothScene, mesh: string | number, options?: ClothInstanceOptions): ClothDrawing['object'];
  /** Adds one or more patch meshes and writes their initial pose in a shared joint range. */
  draw(scene: ClothScene, patches: DrawPatch | readonly DrawPatch[], options?: ClothInstanceOptions): PatchDrawing['objects'];
  draw(scene: ClothScene, patches: string | number | DrawPatch | readonly DrawPatch[], options?: ClothInstanceOptions): ClothDrawing['object'] | PatchDrawing['objects'] {
    if (!this.owner) fail('cloth: cannot draw a sheet after removal');
    if (this.drawing?.alive) fail('cloth: this sheet is drawn already');
    this.undraw();
    const drawing = typeof patches === 'string' || typeof patches === 'number'
      ? new ClothDrawing(this, scene, patches, options)
      : new PatchDrawing(scene, this.surface, 'mesh' in patches ? [patches] : patches, options);
    try {
      drawing.write(this.shown);
    } catch (error) {
      drawing.release();
      throw error;
    }
    this.drawing = drawing;
    this.needsWrite = false;
    return drawing instanceof ClothDrawing ? drawing.object : drawing.objects;
  }

  /** Removes the sheet and returns its joint range to the scene. */
  remove(): void { this.owner?.remove(this); }

  /** @internal */
  undraw(): void {
    this.drawing?.release();
    this.drawing = null;
  }

  /** @internal */
  updateDrawing(): void {
    if (!this.drawing) return;
    if (!this.drawing.alive) { this.undraw(); return; }
    if (!this.needsWrite) return;
    this.drawing.write(this.shown);
    this.needsWrite = false;
  }

  /**
   * Writes 12 numbers for each point of the fine net, column by column and down each of them: the matrix, three rows of
   * four, that takes a mesh cut by `clothPatches` to where it hangs now, as seen from `position`.
   */
  write(out: Float32Array, at: number): void {
    this.surface.write(this.shown, this.position, out, at);
  }
}
