// Shared scene builders and measurements for the physics tests.
import { World, type Body } from '../../src/physics/world.ts';
import type { WorldOptions } from '../../src/physics/config.ts';
import * as S from '../../src/physics/shapes.ts';
import { BF_AWAKE } from '../../src/physics/store.ts';

export { World, S };

/** The body of a handle (or the body itself), for joint definitions in tests that keep handles. */
export function obj(w: World, b: number | Body): Body {
  if (typeof b !== 'number') return b;
  const o = w.body(b);
  if (o === null) throw new Error(`no live body ${b}`);
  return o;
}

/** Disc: radius 19.5 mm, height 3.3 mm, mass 11.5 g. */
export const DISC_R = 0.0195;
export const DISC_H = 0.00165;
export const DISC_MASS = 0.0115;

export function table(w: World, halfThickness = 0.02, friction = 0.5): number {
  return w._createBody({ type: 'static', shape: S.boxShape(2, 2 * halfThickness, 2), position: [0, -halfThickness, 0], friction });
}

export function ground(w: World): number {
  return w._createBody({ type: 'static', shape: S.boxShape(40, 1, 40), position: [0, -0.5, 0] });
}

export function run(w: World, steps: number, each?: (step: number) => void): void {
  for (let i = 0; i < steps; i++) { w.fixedStep(); if (each) each(i); }
}

export function pos(w: World, b: number | Body): number[] {
  const p = [0, 0, 0];
  H(w).getPosition(typeof b === 'number' ? b : b.id, p);
  return p;
}

export function rot(w: World, b: number | Body): number[] {
  const q = [0, 0, 0, 1];
  H(w).getRotation(typeof b === 'number' ? b : b.id, q);
  return q;
}

type Out = Float64Array | Float32Array | number[];

/**
 * The body reads and writes by handle that the tests written for handles use. The world's own methods take a slot
 * that a Body has checked; these look the handle up first, so a dead handle reads false or 0 and a write does nothing.
 */
class Handles {
  readonly #w: World;
  constructor(w: World) { this.#w = w; }
  #s(h: number): number { return this.#w.slotOf(h); }
  #copy(h: number, a: Float64Array, stride: number, at: number, out: Out): boolean {
    const s = this.#s(h);
    if (s < 0) return false;
    out[0] = a[stride * s + at]; out[1] = a[stride * s + at + 1]; out[2] = a[stride * s + at + 2];
    return true;
  }
  isValid(h: number): boolean { return this.#s(h) >= 0; }
  getPosition(h: number, out: Out): boolean { const s = this.#s(h); if (s < 0) return false; this.#w.originInto(s, out); return true; }
  getRotation(h: number, out: Out): boolean {
    const s = this.#s(h);
    if (s < 0) return false;
    const r = this.#w.bodies.rot;
    out[0] = r[4 * s]; out[1] = r[4 * s + 1]; out[2] = r[4 * s + 2]; out[3] = r[4 * s + 3];
    return true;
  }
  getCenterOfMass(h: number, out: Out): boolean { return this.#copy(h, this.#w.bodies.pos, 3, 0, out); }
  getLinearVelocity(h: number, out: Out): boolean { return this.#copy(h, this.#w.bodies.vel, 6, 0, out); }
  getAngularVelocity(h: number, out: Out): boolean { return this.#copy(h, this.#w.bodies.vel, 6, 3, out); }
  getMass(h: number): number { const s = this.#s(h); return s < 0 ? 0 : this.#w.bodies.mass[s]; }
  isAwake(h: number): boolean { const s = this.#s(h); return s >= 0 && (this.#w.bodies.flags[s] & BF_AWAKE) !== 0; }
  setTransform(h: number, p: ArrayLike<number>, q?: ArrayLike<number>): void {
    const s = this.#s(h);
    if (s < 0) return;
    if (q) this.#w._setPose(s, p[0], p[1], p[2], true, q[0], q[1], q[2], q[3]);
    else this.#w._setPose(s, p[0], p[1], p[2], false, 0, 0, 0, 1);
  }
  setLinearVelocity(h: number, x: number, y: number, z: number): void { const s = this.#s(h); if (s >= 0) this.#w._setLinearVelocity(s, x, y, z); }
  setAngularVelocity(h: number, x: number, y: number, z: number): void { const s = this.#s(h); if (s >= 0) this.#w._setAngularVelocity(s, x, y, z); }
  applyForce(h: number, x: number, y: number, z: number, at?: ArrayLike<number>): void { const s = this.#s(h); if (s >= 0) this.#w._applyForce(s, x, y, z, at); }
  applyTorque(h: number, x: number, y: number, z: number): void { const s = this.#s(h); if (s >= 0) this.#w._applyTorque(s, x, y, z); }
  applyImpulse(h: number, x: number, y: number, z: number, at?: ArrayLike<number>): void { const s = this.#s(h); if (s >= 0) this.#w._applyImpulse(s, x, y, z, at); }
  applyAngularImpulse(h: number, x: number, y: number, z: number): void { const s = this.#s(h); if (s >= 0) this.#w._applyAngularImpulse(s, x, y, z); }
  moveKinematic(h: number, p: ArrayLike<number>, q: ArrayLike<number> | null, dt: number): void { const s = this.#s(h); if (s >= 0) this.#w._moveKinematic(s, p, q, dt); }
  setGravityScale(h: number, g: number): void { const s = this.#s(h); if (s >= 0) this.#w._setGravityScale(s, g); }
  setDamping(h: number, linear: number, angular: number): void { const b = this.#w.body(h); if (b !== null) { b.linearDamping = linear; b.angularDamping = angular; } }
  setLocks(h: number, l: number): void { const s = this.#s(h); if (s >= 0) this.#w._setLocks(s, l); }
  setBullet(h: number, on: boolean): void { const s = this.#s(h); if (s >= 0) this.#w._setBullet(s, on); }
  wakeBody(h: number): void { const s = this.#s(h); if (s >= 0) this.#w.wake(s); }
  sleepBody(h: number): void { const s = this.#s(h); if (s >= 0) this.#w._sleepBody(s); }
  destroyBody(h: number): boolean { const s = this.#s(h); if (s < 0) return false; this.#w._destroyBody(s); return true; }
  addCollider(h: number, def: Parameters<World['_addCollider']>[1]): number {
    const s = this.#s(h);
    if (s < 0) throw new Error('physics: addCollider needs a live body');
    return this.#w._addCollider(s, def);
  }
}

const handles = new WeakMap<World, Handles>();
/** The handle form of the body methods for world `w`. */
export function H(w: World): Handles {
  let h = handles.get(w);
  if (h === undefined) handles.set(w, h = new Handles(w));
  return h;
}

/** Slot of a live body handle: the index of its entries in w.bodies. Throws for a dead handle. */
export function slot(w: World, b: number | Body): number {
  const s = w.slotOf(typeof b === 'number' ? b : b.id);
  if (s < 0) throw new Error(`dead body handle ${b}`);
  return s;
}

export function speed(w: World, b: number): number {
  const s = slot(w, b), v = w.bodies.vel, o = 6 * s;
  return Math.hypot(v[o], v[o + 1], v[o + 2]) + w.bodies.extent[s] * Math.hypot(v[o + 3], v[o + 4], v[o + 5]);
}

/** World +Y component of the body's local Y axis (1 = upright). */
export function upY(w: World, b: number): number {
  const q = rot(w, b);
  return 1 - 2 * (q[0] * q[0] + q[2] * q[2]);
}

export function world(opts: WorldOptions = {}): World {
  return new World(opts);
}

/** Deterministic pseudo-random numbers for test scenes (mulberry32). */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Quaternion for a rotation of `angle` about unit axis (x, y, z) — test setup only. */
export function axisAngle(x: number, y: number, z: number, angle: number): number[] {
  const s = Math.sin(angle / 2);
  return [x * s, y * s, z * s, Math.cos(angle / 2)];
}

export function discStack(w: World, n: number, x = 0, z = 0): number[] {
  const disc = S.cylinderShape(DISC_R, 2 * DISC_H);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(w._createBody({ shape: disc, mass: DISC_MASS, position: [x, DISC_H + i * 2 * DISC_H, z], friction: 0.5 }));
  return out;
}

/**
 * Where two byte arrays first differ, or -1 when they are equal. Compare snapshots with this, never with
 * assert.deepEqual: a failing deepEqual on megabytes of state builds a diff that exhausts the memory.
 */
export function firstDiff(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
}
