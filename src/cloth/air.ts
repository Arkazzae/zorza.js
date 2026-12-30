// The air that a cloth hangs in: a wind that swells and dies away, eddies that drift with it, and the wake of whatever
// walks by. Gusts and eddies are waves that travel through space, so one runs over a cloth and then over the next.
//
// The eddies are a sum of plane waves whose velocity stands across their direction, which keeps the air free of sources
// (Fung, Hunt, Malik, Perkins, "Kinematic simulation of homogeneous turbulence", 1992). Large ones are strong and slow,
// small ones weak and quick, after Kolmogorov: speed grows with the cube root of size.

const modes = 9, wakeLength = 20;
/** Seconds between two marks of a wake, and how long the air goes on after a body has passed. */
const markEvery = 0.06, wakeLasts = 0.9;

/** A sine of period 1 out of two parabolas, a tenth softer at the top: smooth enough for air, and the same everywhere. */
export function wave(turns: number): number {
  const t = turns - Math.floor(turns + 0.5), s = 8 * t - 16 * t * Math.abs(t);
  return s * (0.775 + 0.225 * Math.abs(s));
}

/** Evenly spread numbers from 0 to 1 (Knuth's multiplicative hash). */
const spread = (n: number): number => (Math.imul(n + 1, 0x9e3779b1) >>> 0) / 0x100000000;

/** Writes a direction in the plane, chosen by `n`: the first of a row of places in a square that lies in its circle. */
function direction(out: Float64Array, n: number): void {
  for (let k = 0; ; k += 97) {
    const x = 2 * spread(n + k) - 1, y = 2 * spread(n + k + 1) - 1, d = x * x + y * y;
    if (d > 1 || d < 0.01) continue;
    const s = 1 / Math.sqrt(d);
    out[0] = x * s; out[1] = y * s;
    return;
  }
}

/** The wake of one body: where it went, and how fast it was there. */
export class Wake {
  /** x, y, z of the lower end, height, and the velocity over the floor, for each mark. */
  readonly marks = new Float64Array(wakeLength * 7);
  readonly ages = new Float64Array(wakeLength).fill(Infinity);
  private next = 0;
  private since = markEvery;
  /** The fastest air of the wake, m/s. */
  strength = 0;

  /** Read the capsule endpoints directly so the caller need not box each coordinate and velocity. */
  leave(dt: number, now: Float64Array, before: Float64Array, radius: number): void {
    const vx = (now[0] - before[0]) / dt, vy = (now[1] - before[1]) / dt, vz = (now[2] - before[2]) / dt;
    const { ages, marks } = this;
    let strength = 0;
    for (let i = 0; i < wakeLength; i++) {
      ages[i] += dt;
      const o = i * 7, s = Math.sqrt(marks[o + 4] * marks[o + 4] + marks[o + 6] * marks[o + 6]) * (1 - ages[i] / wakeLasts);
      if (s > strength) strength = s;
    }
    this.strength = strength;
    this.since += dt;
    if (this.since < markEvery || vx * vx + vy * vy + vz * vz < 0.04) return;
    this.since = 0;
    const o = this.next * 7;
    marks[o] = now[0]; marks[o + 1] = Math.min(now[1], now[4]) - radius; marks[o + 2] = now[2]; marks[o + 3] = Math.abs(now[4] - now[1]) + 2 * radius;
    marks[o + 4] = vx; marks[o + 5] = vy; marks[o + 6] = vz;
    ages[this.next] = 0;
    this.next = (this.next + 1) % wakeLength;
  }

  clear(): void { this.ages.fill(Infinity); this.strength = 0; this.since = markEvery; this.next = 0; }
}

export class Air {
  /** Direction and size of the waves: k in turns a metre, the velocity they carry, turns a second. */
  private readonly k = new Float64Array(modes * 3);
  private readonly u = new Float64Array(modes * 3);
  private readonly turn = new Float64Array(modes);
  private readonly start = new Float64Array(modes);
  private readonly phase = new Float64Array(modes);
  private time = 0;
  /** Mean wind shared by the world, in addition to the wind of each cloth. */
  readonly wind = new Float64Array(3);
  private readonly gust: number;
  private readonly frequency: number;
  private readonly offset: number;
  private turnOfWind = 0;
  // Start with a double even in still air. Changing an integer field to a double when the
  // wind starts invalidates V8's optimized samples and boxes the arguments and results of wave.
  private speed = -0;
  readonly wakes: Wake[] = [];

  constructor(seed: number, gust = 0.5, frequency = 0.4) {
    this.gust = gust;
    this.frequency = frequency;
    this.offset = spread(seed);
    let sum = 0;
    const cosine = new Float64Array(2), mix = new Float64Array(2);
    // Each wave is 0.76 as long as the one before. The cube root of that is what its speed goes down by.
    for (let n = 0, length = 2.6, strength = 1.3751; n < modes; n++, length *= 0.76, strength *= 0.912581) {
      const at = seed * 64 + n * 6;
      // Mostly level waves: rooms are wide and low.
      direction(cosine, at); direction(mix, at + 2);
      const rise = (spread(at + 4) - 0.5) * 1.1, flat = Math.sqrt(1 - rise * rise), ex = cosine[0], ez = cosine[1], kx = ex * flat, ky = rise, kz = ez * flat;
      // Two directions across the wave, mixed by chance.
      const sx = -ez, sz = ex, tx = -ky * ex, ty = flat, tz = -ky * ez, a = mix[0] * strength, b = mix[1] * strength;
      this.k.set([kx / length, ky / length, kz / length], n * 3);
      this.u.set([sx * a + tx * b, ty * b, sz * a + tz * b], n * 3);
      this.turn[n] = 0.33 * strength / length;
      this.start[n] = spread(at + 5);
      sum += strength * strength / 2;
    }
    for (let i = 0; i < this.u.length; i++) this.u[i] /= Math.sqrt(sum / 1.5);
  }

  /** Changes the mean wind, in m/s. */
  setWind(x: number, y: number, z: number): void {
    const w = this.wind;
    w[0] = x; w[1] = y; w[2] = z;
    this.speed = Math.sqrt(x * x + y * y + z * z);
  }

  advance(dt: number): void {
    this.time += dt;
    this.turnOfWind = this.time * this.frequency + this.offset;
    for (let n = 0; n < modes; n++) this.phase[n] = this.start[n] + this.time * this.turn[n];
  }

  /** How the wind swells: a slow swing with a quicker one in it, from about −1 to 1. */
  swell(late: number): number {
    const t = this.time - late;
    return 0.5 * wave(t * 0.19 + 0.13) + 0.33 * wave(t * 0.43 + 0.71) + 0.22 * wave(t * 0.97 + 0.4);
  }

  /** Writes the velocity of the air at a point to `out`. `drift` is the way that the wind has carried the eddies. */
  sample(out: Float64Array, at: number, p: Float64Array, point: number, wind: Float64Array, gust: number, eddies: number, drift: Float64Array): void {
    const x = p[point], y = p[point + 1], z = p[point + 2];
    const speed = Math.sqrt(wind[0] * wind[0] + wind[1] * wind[1] + wind[2] * wind[2]);
    // A gust travels with the wind, at the least like a slow walk.
    const late = speed > 0 ? (x * wind[0] + y * wind[1] + z * wind[2]) / speed / Math.max(0.8, speed) + (x * 0.31 + z * 0.23 - y * 0.12) : 0;
    const swing = speed > 0 ? 1 + gust * 1.25 * this.swell(late) : 0;
    let ux = wind[0] * swing, uy = wind[1] * swing, uz = wind[2] * swing;
    // Two waves along the shared wind. A gust passes a point at the same time whichever net samples it.
    if (this.speed > 0) {
      const w = this.wind, along = 0.27 * (x * w[0] + y * w[1] + z * w[2]) / this.speed;
      const scale = 1 + this.gust * (0.65 * wave(this.turnOfWind - along) + 0.35 * wave(this.turnOfWind * 2.17 - 2.3 * along + y * 0.21));
      ux += w[0] * scale; uy += w[1] * scale; uz += w[2] * scale;
    }
    if (eddies > 0) {
      const { k, u, phase } = this, dx = x - drift[0], dy = y - drift[1], dz = z - drift[2];
      // Eddies are strongest while a gust passes.
      const strong = eddies * (speed > 0 ? 0.6 + 0.4 * Math.abs(swing) : 1);
      for (let n = 0; n < modes; n++) {
        const s = strong * wave(k[n * 3] * dx + k[n * 3 + 1] * dy + k[n * 3 + 2] * dz - phase[n]);
        ux += u[n * 3] * s; uy += u[n * 3 + 1] * s; uz += u[n * 3 + 2] * s;
      }
    }
    for (let i = 0; i < this.wakes.length; i++) {
      const { marks, ages, strength } = this.wakes[i];
      if (strength < 0.05) continue;
      let sum = 0, wx = 0, wy = 0, wz = 0, most = 0;
      for (let m = 0; m < wakeLength; m++) {
        const age = ages[m];
        if (age > wakeLasts) continue;
        // The air behind a body widens and slows down. Beside its path it is drawn along, ahead of it pushed.
        const o = m * 7, wide = 0.32 + 0.35 * age, px = x - marks[o] - marks[o + 4] * age * 0.35, pz = z - marks[o + 2] - marks[o + 6] * age * 0.35;
        const above = y - marks[o + 1] - marks[o + 3], below = marks[o + 1] - y, py = above > 0 ? above : below > 0 ? below : 0;
        const near = 1 - (px * px + py * py + pz * pz) / (4 * wide * wide);
        if (near <= 0) continue;
        const s = near * near * (1 - age / wakeLasts);
        sum += s; wx += marks[o + 4] * s; wy += marks[o + 5] * s; wz += marks[o + 6] * s;
        if (s > most) most = s;
      }
      // Marks lie close together: the wake is as strong as the nearest one, not as their sum.
      if (sum > 0) { const s = 0.75 * most / sum; ux += wx * s; uy += wy * s; uz += wz * s; }
    }
    out[at] = ux; out[at + 1] = uy; out[at + 2] = uz;
  }
}
