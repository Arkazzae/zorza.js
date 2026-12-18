// Kinematic character controller: a capsule moved by shape casts with
// collide-and-slide. It walks up slopes up to maxSlope, slides along walls,
// steps onto ledges up to stepHeight, snaps down to the ground on gentle
// descents, and pushes dynamic bodies through its kinematic body (whose
// velocity is set from each move). Call move() once per frame, before
// world.step(). Allocation-free after construction. Arithmetic only (math.ts's
// cos for the slope limit), so a replay moves the character identically in
// every JavaScript engine (ARCHITECTURE §12).

import { cos } from './math.ts';
import { QueryFilter, RayHit, ShapeHit, rayArgs, rayCastArgs } from './queries.ts';
import * as S from './shapes.ts';
import type { Shape } from './shapes.ts';
import type { Body, BodyVector, ContactVector, World } from './world.ts';

/** What `new CharacterController(world, options)` takes. Lengths in metres, angles in radians. */
export interface CharacterOptions {
  /** Capsule radius, m, above 0. */
  radius: number;
  /** Half the height of the capsule's straight part along +Y, m, 0 or more; the capsule is 2 · (halfHeight + radius) tall. */
  halfHeight: number;
  /** World position of the capsule centre, m. */
  position: ArrayLike<number>;
  /** Steepest walkable slope, rad, 0 to π/2; a steeper surface is a wall. @default 0.8 (about 46°) */
  maxSlope?: number;
  /** Highest ledge climbed without a jump, m, 0 or more. @default 0.3 */
  stepHeight?: number;
  /** Gap kept to surfaces, m, above 0. @default 0.01 */
  skin?: number;
  /** Category bits of the colliders the character collides with. @default 0xffffffff (all) */
  mask?: number;
}

const ROT = [0, 0, 0, 1];

export class CharacterController {
  readonly world: World;
  /** The kinematic body carrying the capsule (other bodies collide with it); once the game removes it, moves only update `position`. */
  readonly body: Body;
  readonly shape: Shape;
  /** Capsule centre; a write (`set` or one axis) teleports the controller. */
  readonly position: BodyVector;
  /** Velocity of the last move (m/s). */
  readonly velocity: Readonly<ContactVector>;
  grounded = false;
  /** Normal of the ground under the capsule, (0, 1, 0) until it first stands on something. */
  readonly groundNormal: Readonly<ContactVector>;
  // The three vectors' numbers: the collide-and-slide works on arrays.
  readonly #position = new Float64Array(3);
  readonly #velocity = new Float64Array(3);
  readonly #ground = new Float64Array([0, 1, 0]);
  maxSlope: number;
  stepHeight: number;
  skin: number;
  private readonly filter = new QueryFilter();
  private readonly hit = new ShapeHit();
  private readonly surface = new RayHit();
  private readonly p = new Float64Array(3);
  private readonly rem = new Float64Array(3);
  private readonly target = [0, 0, 0];
  private readonly cosSlope: number;

  constructor(world: World, o: CharacterOptions) {
    this.world = world;
    this.shape = S.capsuleFromHalfHeight(o.radius, o.halfHeight);
    this.maxSlope = o.maxSlope ?? 0.8;
    this.cosSlope = cos(this.maxSlope);
    this.stepHeight = o.stepHeight ?? 0.3;
    this.skin = o.skin ?? 0.01;
    const at = this.#position, v = this.#velocity, n = this.#ground, self = this;
    at[0] = o.position[0]; at[1] = o.position[1]; at[2] = o.position[2];
    this.position = {
      get x() { return at[0]; }, get y() { return at[1]; }, get z() { return at[2]; },
      set x(x: number) { self.setPosition(x, at[1], at[2]); }, set y(y: number) { self.setPosition(at[0], y, at[2]); }, set z(z: number) { self.setPosition(at[0], at[1], z); },
      set(x: number, y: number, z: number): void { self.setPosition(x, y, z); },
      toArray<T extends { [i: number]: number }>(out: T, offset = 0): T { out[offset] = at[0]; out[offset + 1] = at[1]; out[offset + 2] = at[2]; return out; },
    };
    this.velocity = { get x() { return v[0]; }, get y() { return v[1]; }, get z() { return v[2]; } };
    this.groundNormal = { get x() { return n[0]; }, get y() { return n[1]; }, get z() { return n[2]; } };
    this.body = world.createBody({ type: 'kinematic', shape: this.shape, position: o.position, allowSleep: false });
    this.filter.excludeBody = this.body;
    this.filter.excludeDynamic = true;
    if (o.mask !== undefined) this.filter.mask = o.mask;
  }

  /** Slides the capsule by (dx, dy, dz); dt sets the kinematic body's velocity. Returns the moved distance. */
  move(dx: number, dy: number, dz: number, dt: number): number {
    const p = this.p, rem = this.rem;
    p[0] = this.#position[0]; p[1] = this.#position[1]; p[2] = this.#position[2];
    const wasGrounded = this.grounded;
    this.grounded = false;
    // Horizontal part first (with a step-up attempt), then vertical.
    rem[0] = dx; rem[1] = 0; rem[2] = dz;
    if (dx !== 0 || dz !== 0) {
      const before0 = p[0], before2 = p[2];
      this.slide(p, rem, 4, 'walk');
      const gx = p[0] - before0, gz = p[2] - before2;
      const want = Math.sqrt(dx * dx + dz * dz), got = Math.sqrt(gx * gx + gz * gz);
      if (got < 0.99 * want && this.stepHeight > 0) this.tryStep(before0, before2, dx, dz, got);
    }
    rem[0] = 0; rem[1] = dy; rem[2] = 0;
    if (dy !== 0) this.slide(p, rem, 2, 'vertical');
    // Snap down onto the ground when walking down gentle slopes.
    if (wasGrounded && dy <= 0 && !this.grounded) {
      const w = this.world, h = this.hit;
      if (w.shapeCast(this.shape, p, ROT, 0, -1, 0, this.stepHeight + this.skin, h, this.filter) && h.normal[1] >= this.cosSlope) {
        p[1] -= Math.max(0, h.distance - this.skin);
        this.setGround(h.normal);
      }
    }
    if (!this.grounded) this.probeGround(p);
    const mx = p[0] - this.#position[0], my = p[1] - this.#position[1], mz = p[2] - this.#position[2];
    const moved = Math.sqrt(mx * mx + my * my + mz * mz);
    if (dt > 0) {
      this.#velocity[0] = (p[0] - this.#position[0]) / dt; this.#velocity[1] = (p[1] - this.#position[1]) / dt; this.#velocity[2] = (p[2] - this.#position[2]) / dt;
    }
    this.#position[0] = p[0]; this.#position[1] = p[1]; this.#position[2] = p[2];
    this.target[0] = p[0]; this.target[1] = p[1]; this.target[2] = p[2];
    if (dt > 0) this.body.moveKinematic(this.target, null, dt);
    else this.body.position.set(p[0], p[1], p[2]);
    return moved;
  }

  private setPosition(x: number, y: number, z: number): void {
    this.#position[0] = x; this.#position[1] = y; this.#position[2] = z;
    this.target[0] = x; this.target[1] = y; this.target[2] = z;
    this.body.position.set(x, y, z);
    this.body.velocity.set(0, 0, 0);
  }

  private setGround(n: Float64Array): void {
    this.grounded = true;
    this.#ground[0] = n[0]; this.#ground[1] = n[1]; this.#ground[2] = n[2];
  }

  private probeGround(p: Float64Array): void {
    const h = this.hit;
    if (this.world.shapeCast(this.shape, p, ROT, 0, -1, 0, 2 * this.skin, h, this.filter) && h.normal[1] >= this.cosSlope) this.setGround(h.normal);
  }

  /** A ray reads the surface normal at the witness, without smoothing a sharp edge by the capsule radius. */
  private onSlope(): boolean {
    const h = this.hit, r = this.surface, p = h.point, n = h.normal;
    const inset = 1e-4 * this.shape.radius;
    rayArgs[0] = p[0] + n[0] * inset; rayArgs[1] = p[1] + n[1] * inset; rayArgs[2] = p[2] + n[2] * inset;
    rayArgs[3] = -n[0]; rayArgs[4] = -n[1]; rayArgs[5] = -n[2]; rayArgs[6] = 2 * inset;
    return rayCastArgs(this.world, r, this.filter) && r.collider === h.collider
      && n[0] * r.normal[0] + n[1] * r.normal[1] + n[2] * r.normal[2] >= 1 - 1e-6;
  }

  /** Collide-and-slide of p by rem (consumed), up to `iterations` contacts. */
  private slide(p: Float64Array, rem: Float64Array, iterations: number, mode: 'walk' | 'vertical' | 'step'): void {
    const w = this.world, h = this.hit, skin = this.skin;
    for (let it = 0; it < iterations; it++) {
      const len = Math.sqrt(rem[0] * rem[0] + rem[1] * rem[1] + rem[2] * rem[2]);
      if (len < 1e-9) return;
      const ux = rem[0] / len, uy = rem[1] / len, uz = rem[2] / len;
      if (!w.shapeCast(this.shape, p, ROT, ux, uy, uz, len + skin, h, this.filter)) {
        p[0] += rem[0]; p[1] += rem[1]; p[2] += rem[2];
        return;
      }
      const go = Math.max(0, h.distance - skin);
      p[0] += ux * go; p[1] += uy * go; p[2] += uz * go;
      const left = len - go;
      rem[0] = ux * left; rem[1] = uy * left; rem[2] = uz * left;
      let nx = h.normal[0], ny = h.normal[1], nz = h.normal[2];
      const walkable = ny >= this.cosSlope;
      if (mode !== 'vertical' && ny > 0 && (mode === 'step' || !walkable || !this.onSlope())) {
        // Horizontal input cannot climb steep slopes or ride up the rounded contact at a sharp edge.
        const l = Math.sqrt(nx * nx + nz * nz) || 1;
        nx /= l; ny = 0; nz /= l;
      } else if (walkable) this.setGround(h.normal);
      // Remove the component into the surface.
      const into = rem[0] * nx + rem[1] * ny + rem[2] * nz;
      if (into < 0) { rem[0] -= into * nx; rem[1] -= into * ny; rem[2] -= into * nz; }
      if (h.startsOverlapping) {
        // Push out along the normal by the skin to recover.
        p[0] += nx * skin; p[1] += ny * skin; p[2] += nz * skin;
      }
    }
  }

  /** Blocked horizontally: lift by stepHeight, move, then drop back down. */
  private tryStep(x0: number, z0: number, dx: number, dz: number, got: number): void {
    const w = this.world, h = this.hit, p = this.p, rem = this.rem;
    const sx = p[0], sy = p[1], sz = p[2];
    // Up.
    let up = this.stepHeight;
    if (w.shapeCast(this.shape, p, ROT, 0, 1, 0, up + this.skin, h, this.filter)) up = Math.max(0, h.distance - this.skin);
    p[1] += up;
    // Forward the remaining distance.
    rem[0] = x0 + dx - sx; rem[1] = 0; rem[2] = z0 + dz - sz;
    this.slide(p, rem, 2, 'step');
    // Down.
    let down = up + this.skin;
    if (w.shapeCast(this.shape, p, ROT, 0, -1, 0, down + this.skin, h, this.filter)) {
      // An edge may support the rounded bottom while its normal is slanted.
      // A matching face normal instead means we would be stepping up a steep slope.
      const feet = sy - this.shape.boundingRadius - this.skin;
      if (h.normal[1] < 0.1 || h.point[1] > feet + this.stepHeight + 1e-6 || (h.normal[1] < this.cosSlope && this.onSlope())) {
        p[0] = sx; p[1] = sy; p[2] = sz; return;
      }
      down = Math.max(0, h.distance - this.skin);
      if (h.normal[1] >= this.cosSlope) this.setGround(h.normal); else this.grounded = true;
    } else { p[0] = sx; p[1] = sy; p[2] = sz; return; }
    p[1] -= down;
    // Keep the step only if it got further.
    const ex = p[0] - x0, ez = p[2] - z0;
    if (Math.sqrt(ex * ex + ez * ez) <= got + 1e-6) { p[0] = sx; p[1] = sy; p[2] = sz; }
  }
}
