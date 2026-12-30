// What a cloth runs into: bodies made of capsules, and the walls around it. What may touch is looked up once a step; the small steps then only push apart what is on the list ("Small steps in physics simulation", 2019, section 4).
// Friction acts on positions (Macklin, Müller, Chentanez, Kim, "Unified particle physics", 2014).
import { assertFiniteArray, fail } from '../core/assert.ts';
import { Wake } from './air.ts';
import type { Cloth } from './cloth.ts';
import { Numbers } from './numbers.ts';
import { ClearPoints, type PhysicsContacts } from './physics-contact.ts';
import type { Net } from './solve.ts';

/** How fast a point may be pushed out of something it got into, m/s, on top of the speed of that something. */
const easeOut = 1.5;

/** Cloth that is pulled further than it is long by this share slides off a body, and lets go of it at the second. */
const taut = 1.01, torn = 1.6;

/**
 * A capsule that cloth gives way to; both ends at one place make a sphere. It may be thinner at its second end, like an
 * arm. Several of them make a body: without narrow gaps between them, for cloth that gets into one is torn about.
 */
export class ClothCapsule {
  /** Where the ends are (ax, ay, az, bx, by, bz), and where they were when the world was last stepped. @internal */
  readonly aim = new Float64Array(6);
  /** @internal */
  readonly last = new Float64Array(6);
  /** The way that the next steps take them, which runs ahead by the delay of the picture: see `plan`. @internal */
  readonly from = new Float64Array(6);
  /** @internal */
  readonly to = new Float64Array(6);
  /** The ends at the start and the end of a step, at this small step, and how far they go in one. @internal */
  readonly before = new Float64Array(6);
  /** @internal */
  readonly now = new Float64Array(6);
  /** @internal */
  readonly here = new Float64Array(6);
  /** @internal */
  readonly move = new Float64Array(6);
  /** Of its thicker, first end and of the second, m. */
  readonly radius: number;
  readonly tip: number;
  readonly friction: number;
  /** The wake it leaves in the air, for a body that is large enough for one. @internal */
  readonly wake: Wake | null;
  /** m/s of the faster end. @internal */
  speed = 0;
  /** By which share of the axis the sphere that a point touches is behind it, for each metre that the point is off the axis. @internal */
  lean = 0;
  private jumped = false;

  /** @internal */
  constructor(a: ArrayLike<number>, b: ArrayLike<number>, radius: number, tip: number, friction: number, wake: boolean) {
    if (!(tip >= 0 && tip <= radius && radius < Infinity)) fail(`cloth: a capsule has a radius of 0 or more and none larger at its second end, got ${radius} and ${tip}`);
    if (!(friction >= 0 && friction < Infinity)) fail(`cloth: capsule friction must be finite and non-negative, got ${friction}`);
    assertFiniteArray(a, 3, 'cloth: first capsule end');
    assertFiniteArray(b, 3, 'cloth: second capsule end');
    this.radius = radius;
    this.tip = tip;
    this.friction = friction;
    this.wake = wake ? new Wake() : null;
    this.teleport(a[0], a[1], a[2], b[0], b[1], b[2]);
  }

  /** Moves the ends. Cloth meets the whole way there over the next step. */
  set(ax: number, ay: number, az: number, bx: number = ax, by: number = ay, bz: number = az): void {
    if (!Number.isFinite(ax + ay + az + bx + by + bz)) fail('cloth: an end of a capsule is not finite');
    const n = this.aim;
    n[0] = ax; n[1] = ay; n[2] = az; n[3] = bx; n[4] = by; n[5] = bz;
  }

  /** Moves the capsule without the way there. */
  teleport(ax: number, ay: number, az: number, bx: number = ax, by: number = ay, bz: number = az): void {
    this.set(ax, ay, az, bx, by, bz);
    this.last.set(this.aim); this.from.set(this.aim); this.to.set(this.aim); this.before.set(this.aim); this.now.set(this.aim); this.here.set(this.aim);
    this.move.fill(0);
    this.speed = 0;
    this.wake?.clear();
    this.jumped = true;
  }

  /** Plans the next motion and reports a change of place without a sweep. @internal */
  plan(timing: Float64Array): boolean {
    const { aim, last, from, to } = this;
    if (!sweepEnds(aim, last, from, to, timing)) this.teleport(aim[0], aim[1], aim[2], aim[3], aim[4], aim[5]);
    const jumped = this.jumped;
    this.jumped = false;
    return jumped;
  }

  /** Sets out on the part of the way from `a` to `b` (0 to 1) that a step of `dt` seconds covers. @internal */
  setOut(a: number, b: number, dt: number): void {
    const { from, to, before, now, here } = this;
    this.speed = segment(from, to, before, now, here, a, b, dt);
    if (this.tip < this.radius) {
      // The spheres that fill a cone touch its surface not beside their middles but turned to its tip.
      const x = now[3] - now[0], y = now[4] - now[1], z = now[5] - now[2], long = x * x + y * y + z * z, narrows = this.radius - this.tip, side = long - narrows * narrows;
      this.lean = side > 1e-9 ? narrows / Math.sqrt(side * long) : 1e9;
    }
    this.wake?.leave(dt, now, before, this.radius);
  }

  /** Goes on to the end of small step `k` of `steps`. @internal */
  go(k: number, steps: number): void {
    const { before, now, here, move } = this, t = (k + 1) / steps;
    for (let e = 0; e < 6; e++) { const to = before[e] + (now[e] - before[e]) * t; move[e] = to - here[e]; here[e] = to; }
  }
}

// Keep the arithmetic on typed arrays independent of the capsule object. V8 can reuse the same
// optimized loops after disposing of a world, also for a new capsule that carries a wake.
function sweepEnds(aim: Float64Array, last: Float64Array, from: Float64Array, to: Float64Array, timing: Float64Array): boolean {
  const x = aim[0] - last[0], y = aim[1] - last[1], z = aim[2] - last[2];
  const u = aim[3] - last[3], v = aim[4] - last[4], w = aim[5] - last[5];
  if (Math.max(x * x + y * y + z * z, u * u + v * v + w * w) > timing[2] * timing[2]) return false;
  // Lead by the delay of the picture so the body and the drawn cloth meet.
  const ahead = timing[1] / timing[0];
  from.set(to);
  for (let k = 0; k < 6; k++) to[k] = aim[k] + (aim[k] - last[k]) * ahead;
  last.set(aim);
  return true;
}

/** Place the ends for one fixed step and return the speed of the faster one. */
function segment(from: Float64Array, to: Float64Array, before: Float64Array, now: Float64Array, here: Float64Array, a: number, b: number, dt: number): number {
  for (let k = 0; k < 6; k++) { const way = to[k] - from[k]; before[k] = from[k] + way * a; now[k] = from[k] + way * b; here[k] = before[k]; }
  const ax = now[0] - before[0], ay = now[1] - before[1], az = now[2] - before[2], bx = now[3] - before[3], by = now[4] - before[4], bz = now[5] - before[5];
  return Math.sqrt(Math.max(ax * ax + ay * ay + az * az, bx * bx + by * by + bz * bz)) / dt;
}

/** The walls around one cloth: how far each side of its plane is free, on a grid, as two fields that face each other. */
export class Backdrop {
  readonly columns: number;
  readonly rows: number;
  /** A corner of the grid and three unit axes: along the columns, along the rows, and out of the plane. */
  readonly frame: Float64Array;
  /** Metres between two columns and two rows of the grid. */
  readonly stepAcross: number;
  readonly stepDown: number;
  /** Free way against and along the normal, m, both above 0. */
  readonly behind: Float64Array;
  readonly ahead: Float64Array;

  constructor(frame: ArrayLike<number>, columns: number, rows: number, stepAcross: number, stepDown: number) {
    if (frame.length !== 12 || !Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || rows < 2 || !(stepAcross > 0 && stepDown > 0 && stepAcross + stepDown < Infinity)) fail('cloth: a backdrop has a corner, three axes and 2 × 2 places or more');
    assertFiniteArray(frame, 12, 'cloth: backdrop frame');
    this.frame = Float64Array.from(frame);
    this.columns = columns; this.rows = rows; this.stepAcross = stepAcross; this.stepDown = stepDown;
    this.behind = new Float64Array(columns * rows).fill(Infinity);
    this.ahead = new Float64Array(columns * rows).fill(Infinity);
  }
}

function wall(walls: Numbers, p: Float64Array, thickness: number, i: number, nx: number, ny: number, nz: number, gap: number): void {
  walls.room(5);
  const d = walls.data, w = walls.length, o = 3 * i;
  d[w] = i; d[w + 1] = nx; d[w + 2] = ny; d[w + 3] = nz;
  d[w + 4] = p[o] * nx + p[o + 1] * ny + p[o + 2] * nz - gap + thickness;
  walls.length += 5;
}

/** The contacts of one net for one step. */
export class Contacts {
  /** Points near a capsule: capsule, point. */
  private readonly near = new Numbers();
  /** Points near a wall: point, normal, distance of the plane from the origin. */
  private readonly walls = new Numbers();
  private physical = 0;
  readonly clear: ClearPoints | null;
  /** Whether a capsule was near in the last step. */
  touched = false;

  constructor(physicsPoints: number) { this.clear = physicsPoints > 0 ? new ClearPoints(physicsPoints) : null; }

  find(net: Net, capsules: readonly ClothCapsule[], cloth: Cloth, floor: number, dt: number, physics: PhysicsContacts | null): void {
    const { backdrop, thickness, bounds } = cloth;
    const { near, walls } = this, { positions: p, weight, count } = net;
    near.length = walls.length = 0;
    const slack = thickness + 0.05;
    for (let c = 0; c < capsules.length; c++) {
      const { now, before, radius, speed } = capsules[c], wide = radius + slack + speed * dt;
      let out = false;
      for (let k = 0; k < 3; k++) if (Math.max(now[k], now[k + 3], before[k], before[k + 3]) + wide < bounds[k] || Math.min(now[k], now[k + 3], before[k], before[k + 3]) - wide > bounds[k + 3]) out = true;
      if (out) continue;
      near.room(count * 2);
      const n = now, dx = n[3] - n[0], dy = n[4] - n[1], dz = n[5] - n[2], long = dx * dx + dy * dy + dz * dz;
      for (let i = 0, o = 0; i < count; i++, o += 3) {
        if (weight[i] === 0) continue;
        const x = p[o] - n[0], y = p[o + 1] - n[1], z = p[o + 2] - n[2];
        let t = long > 0 ? (x * dx + y * dy + z * dz) / long : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = x - dx * t, ey = y - dy * t, ez = z - dz * t;
        if (ex * ex + ey * ey + ez * ez < wide * wide) { near.data[near.length++] = c; near.data[near.length++] = i; }
      }
    }
    this.touched = near.length > 0;
    if (physics && this.clear) physics.planes(net, cloth, dt, walls, this.clear);
    this.physical = walls.length;
    if (bounds[1] < floor + slack) for (let i = 0, o = 0; i < count; i++, o += 3) if (weight[i] !== 0 && p[o + 1] < floor + slack) wall(walls, p, thickness, i, 0, 1, 0, p[o + 1] - floor);
    if (!backdrop) return;
    const { frame: f, columns, rows, stepAcross, stepDown, behind, ahead } = backdrop;
    for (let i = 0, o = 0; i < count; i++, o += 3) {
      if (weight[i] === 0) continue;
      const x = p[o] - f[0], y = p[o + 1] - f[1], z = p[o + 2] - f[2], w = x * f[9] + y * f[10] + z * f[11];
      let u = (x * f[3] + y * f[4] + z * f[5]) / stepAcross, v = (x * f[6] + y * f[7] + z * f[8]) / stepDown;
      u = u < 0 ? 0 : u > columns - 1.001 ? columns - 1.001 : u;
      v = v < 0 ? 0 : v > rows - 1.001 ? rows - 1.001 : v;
      const c = Math.floor(u), r = Math.floor(v), s = u - c, t = v - r, k = r * columns + c;
      for (let side = -1; side <= 1; side += 2) {
        const field = side < 0 ? behind : ahead, a = field[k], b = field[k + 1], d = field[k + columns], e = field[k + columns + 1];
        // A missing corner leaves the interpolation infinite, or NaN even at zero weight.
        if (a === Infinity) continue;
        const free = (a * (1 - s) + b * s) * (1 - t) + (d * (1 - s) + e * s) * t;
        // Far from everything, or no wall at all on this side.
        if (!(free - side * w < slack + 0.25)) continue;
        // The wall leans where the field changes: its normal is that of the surface through the four places.
        const su = ((b - a) * (1 - t) + (e - d) * t) / stepAcross, sv = ((d - a) * (1 - s) + (e - b) * s) / stepDown, long = 1 / Math.sqrt(1 + su * su + sv * sv);
        const gap = (free - side * w) * long;
        if (!(gap < slack)) continue;
        const nu = su * long, nv = sv * long, nw = -side * long;
        wall(walls, p, thickness, i, nu * f[3] + nv * f[6] + nw * f[9], nu * f[4] + nv * f[7] + nw * f[10], nu * f[5] + nv * f[8] + nw * f[11], gap);
      }
    }
  }

  /** Pushes the points out of the capsules and the walls after a small step of `h` seconds. */
  push(net: Net, capsules: readonly ClothCapsule[], { thickness, fabric: { friction } }: Cloth, h: number): void {
    const { positions: p, previous: q, hold, reach } = net, near = this.near.data, walls = this.walls.data;
    for (let k = 0; k < this.near.length; k += 2) {
      const c = capsules[near[k] | 0], i = near[k + 1] | 0, o = i * 3, { here, move } = c, x = p[o] - here[0], y = p[o + 1] - here[1], z = p[o + 2] - here[2];
      const dx = here[3] - here[0], dy = here[4] - here[1], dz = here[5] - here[2], long = dx * dx + dy * dy + dz * dz;
      let t = long > 0 ? (x * dx + y * dy + z * dz) / long : 0;
      if (c.lean > 0) { const ex = x - dx * t, ey = y - dy * t, ez = z - dz * t; t -= c.lean * Math.sqrt(ex * ex + ey * ey + ez * ez); }
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = x - dx * t, ey = y - dy * t, ez = z - dz * t, d2 = ex * ex + ey * ey + ez * ez, wide = c.radius + (c.tip - c.radius) * t + thickness;
      if (d2 >= wide * wide || d2 < 1e-12) continue;
      const d = Math.sqrt(d2), nx = ex / d, ny = ey / d, nz = ez / d, deep = Math.min(wide - d, (c.speed + easeOut) * h);
      const held = hold[i] * 3;
      if (held >= 0) {
        // A body that has gone further than the cloth reaches: friction gives in, and the cloth slides over it, by the
        // shortest way along its surface to what holds it.
        const hx = p[held] - p[o], hy = p[held + 1] - p[o + 1], hz = p[held + 2] - p[o + 2], far = Math.sqrt(hx * hx + hy * hy + hz * hz), over = far - reach[i] * taut;
        if (far > reach[i] * torn) continue;
        if (over > 0) {
          const into = hx * nx + hy * ny + hz * nz, sx = hx - into * nx, sy = hy - into * ny, sz = hz - into * nz, slide = Math.sqrt(sx * sx + sy * sy + sz * sz);
          const s = slide > 1e-6 ? Math.min(over * far / slide, (2 * c.speed + easeOut) * h) / slide : 0;
          p[o] += nx * deep + sx * s; p[o + 1] += ny * deep + sy * s; p[o + 2] += nz * deep + sz * s;
          // The slide is no speed: a cloth that comes free falls, and is not thrown.
          q[o] += sx * s; q[o + 1] += sy * s; q[o + 2] += sz * s;
          continue;
        }
      }
      p[o] += nx * deep; p[o + 1] += ny * deep; p[o + 2] += nz * deep;
      rub(p, q, o, nx, ny, nz, deep * friction * c.friction, move[0] + (move[3] - move[0]) * t, move[1] + (move[4] - move[1]) * t, move[2] + (move[5] - move[2]) * t);
    }
    for (let k = 0; k < this.walls.length; k += 5) {
      const o = (walls[k] | 0) * 3, nx = walls[k + 1], ny = walls[k + 2], nz = walls[k + 3], gap = p[o] * nx + p[o + 1] * ny + p[o + 2] * nz - walls[k + 4];
      if (gap >= 0) continue;
      // Physics contacts hold even at high speed. The backdrop eases points out of an initial overlap.
      const deep = k < this.physical ? -gap : Math.min(-gap, easeOut * h);
      p[o] += nx * deep; p[o + 1] += ny * deep; p[o + 2] += nz * deep;
      // Stationary walls have no motion to subtract. Keep the arithmetic here to avoid
      // boxing a normal and a grip at every point along a wall when V8 won't inline rub.
      const grip = deep * friction;
      let sx = p[o] - q[o], sy = p[o + 1] - q[o + 1], sz = p[o + 2] - q[o + 2];
      const out = sx * nx + sy * ny + sz * nz;
      sx -= out * nx; sy -= out * ny; sz -= out * nz;
      const slid = sx * sx + sy * sy + sz * sz;
      if (slid < 1e-16) continue;
      const s = slid <= grip * grip ? 1 : grip / Math.sqrt(slid);
      p[o] -= sx * s; p[o + 1] -= sy * s; p[o + 2] -= sz * s;
    }
  }
}

/** Takes back up to `grip` metres of the way that point `o` slid along a surface which itself moved by m. */
function rub(p: Float64Array, q: Float64Array, o: number, nx: number, ny: number, nz: number, grip: number, mx: number, my: number, mz: number): void {
  let sx = p[o] - q[o] - mx, sy = p[o + 1] - q[o + 1] - my, sz = p[o + 2] - q[o + 2] - mz;
  const out = sx * nx + sy * ny + sz * nz;
  sx -= out * nx; sy -= out * ny; sz -= out * nz;
  const slid = sx * sx + sy * sy + sz * sz;
  if (slid < 1e-16) return;
  const s = slid <= grip * grip ? 1 : grip / Math.sqrt(slid);
  p[o] -= sx * s; p[o + 1] -= sy * s; p[o + 2] -= sz * s;
}
