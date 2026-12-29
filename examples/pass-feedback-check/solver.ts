// A small smoke solver in screen passes that feed each other ('<pass>@last'), and its twin on the CPU. Pure: the page
// (main.ts) runs the passes and test/examples/pass-feedback.test.ts runs the twin.
//
// The grid has SIDE³ cells, laid out in a flat rgba16float atlas of SIDE slices, COLUMNS to a row. Velocity sits on the
// cells' positive faces (the staggered grid of F. H. Harlow and J. E. Welch, 1965), in cells per step, so the divergence
// is a backward difference, the pressure gradient a forward one, and their product the six-point Laplacian that the
// Jacobi rounds solve. Advection is semi-Lagrangian (J. Stam, "Stable Fluids", 1999), the walls are closed and hot
// smoke rises. Every texel is read at its centre, so the filter the passes read through changes nothing.

export const SIDE = 16;
export const COLUMNS = 4;
/** The atlas's width and height in texels. */
export const ATLAS = SIDE * COLUMNS;
/** Jacobi rounds of one frame. */
export const ROUNDS = 20;
const RISE = 0.08, ADDED = 0.35, KEPT = 0.98;

const WGSL_GRID = `const SIDE = ${SIDE};
const COLUMNS = ${COLUMNS};
fn cellOf(uv: vec2f) -> vec3i {
  let t = vec2i(uv * f32(SIDE * COLUMNS));
  return vec3i(t.x % SIDE, t.y % SIDE, t.x / SIDE + COLUMNS * (t.y / SIDE));
}
fn atlasUv(c: vec3i) -> vec2f {
  return (vec2f(vec2i(c.x + SIDE * (c.z % COLUMNS), c.y + SIDE * (c.z / COLUMNS))) + 0.5) / f32(SIDE * COLUMNS);
}
fn inside(c: vec3i) -> bool { return all(c >= vec3i(0)) && all(c < vec3i(SIDE)); }
`;

/** state: velocity in xyz, smoke in w. Carries the last frame's field along itself, feeds the source and lifts. */
export const MOVE_WGSL = `${WGSL_GRID}
fn state(c: vec3i) -> vec4f {
  let at = clamp(c, vec3i(0), vec3i(SIDE - 1));
  return stateAt(atlasUv(at));
}
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f {
  let cell = cellOf(c.uv);
  let back = clamp(vec3f(cell) - state(cell).xyz, vec3f(0.0), vec3f(f32(SIDE - 1)));
  let low = vec3i(floor(back));
  let t = back - floor(back);
  let x00 = mix(state(low), state(low + vec3i(1, 0, 0)), t.x);
  let x10 = mix(state(low + vec3i(0, 1, 0)), state(low + vec3i(1, 1, 0)), t.x);
  let x01 = mix(state(low + vec3i(0, 0, 1)), state(low + vec3i(1, 0, 1)), t.x);
  let x11 = mix(state(low + vec3i(0, 1, 1)), state(low + vec3i(1, 1, 1)), t.x);
  var moved = mix(mix(x00, x10, t.y), mix(x01, x11, t.y), t.z);
  moved.w = moved.w * ${KEPT};
  if (all(cell >= vec3i(6, 1, 6)) && all(cell < vec3i(10, 3, 10))) { moved.w = moved.w + ${ADDED}; }
  moved.y = moved.y + ${RISE} * moved.w;
  // Nothing passes the walls: the outer faces of the last cells.
  if (cell.x == SIDE - 1) { moved.x = 0.0; }
  if (cell.y == SIDE - 1) { moved.y = 0.0; }
  if (cell.z == SIDE - 1) { moved.z = 0.0; }
  return moved;
}`;

/** field: a velocity on the faces; the divergence of each cell, in x. */
export const DIVERGENCE_WGSL = `${WGSL_GRID}
fn face(c: vec3i) -> vec3f {
  if (!inside(c)) { return vec3f(0.0); }
  return fieldAt(atlasUv(c)).xyz;
}
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f {
  let cell = cellOf(c.uv);
  let v = face(cell);
  let d = v.x - face(cell - vec3i(1, 0, 0)).x + v.y - face(cell - vec3i(0, 1, 0)).y + v.z - face(cell - vec3i(0, 0, 1)).z;
  return vec4f(d, 0.0, 0.0, 1.0);
}`;

/** One Jacobi round: p the pressure so far, d the divergence. A neighbour outside the walls has the cell's own. */
export const PRESSURE_WGSL = `${WGSL_GRID}
fn pressure(c: vec3i, own: f32) -> f32 {
  if (!inside(c)) { return own; }
  return pAt(atlasUv(c)).x;
}
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f {
  let cell = cellOf(c.uv);
  let own = pAt(atlasUv(cell)).x;
  let around = pressure(cell + vec3i(1, 0, 0), own) + pressure(cell - vec3i(1, 0, 0), own) + pressure(cell + vec3i(0, 1, 0), own)
    + pressure(cell - vec3i(0, 1, 0), own) + pressure(cell + vec3i(0, 0, 1), own) + pressure(cell - vec3i(0, 0, 1), own);
  return vec4f((around - dAt(atlasUv(cell)).x) / 6.0, 0.0, 0.0, 1.0);
}`;

/** Takes the pressure's gradient out of the moved velocity; the smoke goes on as it is. */
export const CORRECT_WGSL = `${WGSL_GRID}
fn pressure(c: vec3i, own: f32) -> f32 {
  if (!inside(c)) { return own; }
  return pAt(atlasUv(c)).x;
}
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec4f {
  let cell = cellOf(c.uv);
  var v = movedAt(atlasUv(cell));
  let own = pAt(atlasUv(cell)).x;
  if (cell.x < SIDE - 1) { v.x = v.x - (pressure(cell + vec3i(1, 0, 0), own) - own); }
  if (cell.y < SIDE - 1) { v.y = v.y - (pressure(cell + vec3i(0, 1, 0), own) - own); }
  if (cell.z < SIDE - 1) { v.z = v.z - (pressure(cell + vec3i(0, 0, 1), own) - own); }
  return v;
}`;

/** A value as an rgba16float texel keeps it, to the nearest (IEEE 754 binary16). */
export function half(x: number): number {
  const a = Math.abs(x);
  if (a === 0) return 0;
  const step = 2 ** (Math.max(-14, Math.floor(Math.log2(a))) - 10), q = a / step, n = Math.floor(q), rest = q - n;
  return Math.sign(x) * Math.min(65504, (rest > 0.5 || (rest === 0.5 && (n & 1) === 1) ? n + 1 : n) * step);
}

export interface Twin {
  /** velocity and smoke, 4 numbers a cell, cell (x, y, z) at 4 (x + SIDE (y + SIDE z)). */
  state: Float64Array;
  pressure: Float64Array;
  /** The divergence before and after the pressure rounds of the last step. */
  readonly before: Float64Array;
  readonly after: Float64Array;
  step(): void;
}

/**
 * The passes' twin: the same operations in the same order, every stored value rounded as the texture rounds it.
 * `SIDE`: cells a side. `stored`: the moved field is kept in a texture before the source and the lift are applied to
 * it (examples/compute-volume-check, whose `move` and `push` are two passes).
 */
export function createTwin(SIDE = 16, stored = false): Twin {
  const cells = SIDE ** 3, f = Math.fround, low = SIDE * 3 / 8, high = SIDE * 5 / 8;
  const at = (x: number, y: number, z: number): number => x + SIDE * (y + SIDE * z);
  const within = (x: number, y: number, z: number): boolean => x >= 0 && y >= 0 && z >= 0 && x < SIDE && y < SIDE && z < SIDE;
  const clamp = (v: number): number => Math.min(SIDE - 1, Math.max(0, v));
  const mix = (a: number, b: number, t: number): number => f(a + f(f(b - a) * t));
  const moved = new Float64Array(cells * 4);
  const divergence = (field: Float64Array, out: Float64Array): void => {
    for (let z = 0; z < SIDE; z++) for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
      const i = at(x, y, z);
      let d = field[4 * i] - (x > 0 ? field[4 * (i - 1)] : 0);
      d += field[4 * i + 1] - (y > 0 ? field[4 * (i - SIDE) + 1] : 0);
      d += field[4 * i + 2] - (z > 0 ? field[4 * (i - SIDE * SIDE) + 2] : 0);
      out[i] = half(f(d));
    }
  };
  const twin: Twin = {
    state: new Float64Array(cells * 4), pressure: new Float64Array(cells), before: new Float64Array(cells), after: new Float64Array(cells),
    step() {
      const state = twin.state;
      for (let z = 0; z < SIDE; z++) for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
        const i = at(x, y, z), from = [clamp(f(x - state[4 * i])), clamp(f(y - state[4 * i + 1])), clamp(f(z - state[4 * i + 2]))];
        const [lx, ly, lz] = from.map(Math.floor), [tx, ty, tz] = from.map((v) => f(v - Math.floor(v)));
        const read = (dx: number, dy: number, dz: number, c: number): number => state[4 * at(clamp(lx + dx), clamp(ly + dy), clamp(lz + dz)) + c];
        const value = [0, 1, 2, 3].map((c) => {
          const row = (dy: number, dz: number): number => mix(read(0, dy, dz, c), read(1, dy, dz, c), tx);
          return mix(mix(row(0, 0), row(1, 0), ty), mix(row(0, 1), row(1, 1), ty), tz);
        });
        if (stored) for (let c = 0; c < 4; c++) value[c] = half(value[c]);
        value[3] = f(value[3] * KEPT);
        if (x >= low && x < high && y >= SIDE / 16 && y < SIDE * 3 / 16 && z >= low && z < high) value[3] = f(value[3] + ADDED);
        value[1] = f(value[1] + f(RISE * value[3]));
        if (x === SIDE - 1) value[0] = 0;
        if (y === SIDE - 1) value[1] = 0;
        if (z === SIDE - 1) value[2] = 0;
        for (let c = 0; c < 4; c++) moved[4 * i + c] = half(value[c]);
      }
      divergence(moved, twin.before);
      let p: Float64Array = twin.pressure, next: Float64Array = new Float64Array(cells);
      for (let round = 0; round < ROUNDS; round++) {
        for (let z = 0; z < SIDE; z++) for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
          const i = at(x, y, z), own = p[i];
          const get = (a: number, b: number, c: number): number => (within(a, b, c) ? p[at(a, b, c)] : own);
          const around = f(f(f(f(f(get(x + 1, y, z) + get(x - 1, y, z)) + get(x, y + 1, z)) + get(x, y - 1, z)) + get(x, y, z + 1)) + get(x, y, z - 1));
          next[i] = half(f(f(around - twin.before[i]) / 6));
        }
        [p, next] = [next, p];
      }
      twin.pressure = p;
      for (let z = 0; z < SIDE; z++) for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
        const i = at(x, y, z), own = p[i];
        state[4 * i] = x < SIDE - 1 ? half(f(moved[4 * i] - f(p[i + 1] - own))) : moved[4 * i];
        state[4 * i + 1] = y < SIDE - 1 ? half(f(moved[4 * i + 1] - f(p[i + SIDE] - own))) : moved[4 * i + 1];
        state[4 * i + 2] = z < SIDE - 1 ? half(f(moved[4 * i + 2] - f(p[i + SIDE * SIDE] - own))) : moved[4 * i + 2];
        state[4 * i + 3] = moved[4 * i + 3];
      }
      divergence(state, twin.after);
    },
  };
  return twin;
}

/** The root mean square of a field. */
export function rms(field: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < field.length; i++) sum += field[i] * field[i];
  return Math.sqrt(sum / field.length);
}
