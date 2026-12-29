// The forces on particles (ARCHITECTURE §18): a push from a point and a swirl round an axis through it, for the kinds
// that ask (ParticleKindDesc.forces). A particle's motion stays closed-form: the forces move the position it has at
// its age, in the vertex stage (shaders/particles-forces.wgsl.ts), and nothing is stored, so the same force values
// give the same picture. This module is their CPU side, loaded with the first scene that has such a kind: what the
// game set, as the shader reads it, and how far it can move an emitter's particles, for culling.

import { fail } from '../core/assert.ts';

/** Forces a scene has at once. */
export const MAX_PARTICLE_FORCES = 4;
/** Floats of one force: centre and reach, then the swirl's unit axis (zero for a push) and strength. */
const FORCE_FLOATS = 8;

interface ForceAt {
  /** The centre, in world space. */
  readonly position: readonly [number, number, number];
  /** Metres from the centre the force acts within (0: nowhere). Its strength falls as (1 − (d/reach)²)². */
  readonly reach: number;
}

/** A force on the particles of the kinds with `forces: true`. From 0.9.0. */
export type ParticleForce =
  | (ForceAt & {
    readonly kind: 'push';
    /** Metres a particle at the centre moves away from it; a negative number draws particles in. */
    readonly strength: number;
  })
  | (ForceAt & {
    readonly kind: 'swirl';
    /** Radians a second of a particle's age at the centre; the turn follows the right hand round `axis`. */
    readonly strength: number;
    /** The axis through the centre (default up), of any length but 0. */
    readonly axis?: readonly [number, number, number];
  });

/** A scene's forces (Particles.forces). From 0.9.0. */
export interface ParticleForces {
  /**
   * Sets force `index` (0 to 3), or clears it with null. Takes effect from the next frame and copies the numbers, so
   * one object may be changed and set again every frame.
   */
  set(index: number, force: ParticleForce | null): void;
}

export interface ForceState extends ParticleForces {
  /** What the shaders read: FORCE_FLOATS floats a force. */
  readonly data: Float32Array;
  /** Set since the last upload. */
  dirty: boolean;
  /**
   * Grows `box` (min x, y, z, max x, y, z) by where the forces can take what is inside it, in the order they act;
   * `half` is how far a particle's billboard reaches from its centre.
   */
  grow(box: Float64Array, half: number): void;
}

const three = (v: unknown): v is readonly [number, number, number] =>
  Array.isArray(v) && v.length === 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

export function createParticleForces(): ForceState {
  const data = new Float32Array(MAX_PARTICLE_FORCES * FORCE_FLOATS);
  const state: ForceState = {
    data,
    dirty: false,
    set(index, force) {
      if (!Number.isInteger(index) || index < 0 || index >= MAX_PARTICLE_FORCES) fail(`particles.forces.set: index must be an integer from 0 to ${MAX_PARTICLE_FORCES - 1}`);
      const at = index * FORCE_FLOATS;
      if (force !== null) {
        const { kind, position, reach, strength } = force;
        if (kind !== 'push' && kind !== 'swirl') fail("particles.forces.set: kind must be 'push' or 'swirl'");
        if (!three(position)) fail('particles.forces.set: position must be three finite numbers');
        if (!(Number.isFinite(reach) && reach >= 0)) fail('particles.forces.set: reach must be a finite number ≥ 0');
        if (!Number.isFinite(strength)) fail('particles.forces.set: strength must be a finite number');
        let x = 0, y = 0, z = 0;
        if (force.kind === 'swirl') {
          const axis = force.axis;
          if (axis !== undefined && !three(axis)) fail('particles.forces.set: axis must be three finite numbers');
          x = axis?.[0] ?? 0; y = axis?.[1] ?? 1; z = axis?.[2] ?? 0;
          const length = Math.hypot(x, y, z);
          if (!(length > 0)) fail('particles.forces.set: axis must not be zero');
          x /= length; y /= length; z /= length;
        }
        data[at] = position[0]; data[at + 1] = position[1]; data[at + 2] = position[2]; data[at + 3] = reach;
        data[at + 4] = x; data[at + 5] = y; data[at + 6] = z; data[at + 7] = strength;
      } else {
        data.fill(0, at, at + FORCE_FLOATS);
      }
      state.dirty = true;
    },
    grow(box, half) {
      for (let at = 0; at < data.length; at += FORCE_FLOATS) {
        const reach = data[at + 3], strength = data[at + 7];
        if (reach === 0 || strength === 0) continue;
        let d2 = 0;
        for (let a = 0; a < 3; a++) {
          const d = Math.max(box[a] - data[at + a], 0, data[at + a] - box[a + 3]);
          d2 += d * d;
        }
        if (d2 >= reach * reach) continue;
        const swirl = data[at + 4] !== 0 || data[at + 5] !== 0 || data[at + 6] !== 0;
        for (let a = 0; a < 3; a++) {
          if (swirl) {
            // A turn keeps a particle's distance from the centre: it stays in the ball of the reach.
            box[a] = Math.min(box[a], data[at + a] - reach - half);
            box[a + 3] = Math.max(box[a + 3], data[at + a] + reach + half);
          } else {
            box[a] -= Math.abs(strength);
            box[a + 3] += Math.abs(strength);
          }
        }
      }
    },
  };
  return state;
}
