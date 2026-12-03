// Shared scene builders and measurements for the physics tests.
import { World } from '../../src/physics/world.ts';
import type { WorldOptions } from '../../src/physics/config.ts';
import * as S from '../../src/physics/shapes.ts';

export { World, S };

/** Disc: radius 19.5 mm, height 3.3 mm, mass 11.5 g. */
export const DISC_R = 0.0195;
export const DISC_H = 0.00165;
export const DISC_MASS = 0.0115;

export function table(w: World, halfThickness = 0.02, friction = 0.5): number {
  return w.createBody({ type: 'static', shape: S.boxShape(2, 2 * halfThickness, 2), position: [0, -halfThickness, 0], friction });
}

export function ground(w: World): number {
  return w.createBody({ type: 'static', shape: S.boxShape(40, 1, 40), position: [0, -0.5, 0] });
}

export function run(w: World, steps: number, each?: (step: number) => void): void {
  for (let i = 0; i < steps; i++) { w.fixedStep(); if (each) each(i); }
}

export function pos(w: World, b: number): number[] {
  const p = [0, 0, 0];
  w.getPosition(b, p);
  return p;
}

export function rot(w: World, b: number): number[] {
  const q = [0, 0, 0, 1];
  w.getRotation(b, q);
  return q;
}

/** Slot of a live body handle: the index of its entries in w.bodies. Throws for a dead handle. */
export function slot(w: World, b: number): number {
  const s = w.slotOf(b);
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
  for (let i = 0; i < n; i++) out.push(w.createBody({ shape: disc, mass: DISC_MASS, position: [x, DISC_H + i * 2 * DISC_H, z], friction: 0.5 }));
  return out;
}
