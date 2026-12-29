// The smoke solver of examples/pass-feedback-check on a 32³ grid, as compute passes over 3D storage textures: move,
// push, divergence, twenty Jacobi rounds as a repeat of two passes that swap `p` and `q`, correct. `u` holds velocity
// in xyz and smoke in w; a screen pass draws it from the same texture the passes write.
import type { ComputeDesc, ComputePassDesc } from '../../src/render/compute-types.ts';
import { storageTexture } from '../../src/compute/index.ts';
import type { ScreenPassDesc } from '../../src/index.ts';

export const SIDE = 32;
/** Slices of the atlas the check reads back, and the atlas's size. */
export const COLUMNS = 8;
export const WIDTH = SIDE * COLUMNS, HEIGHT = SIDE * SIDE / COLUMNS;
/** Rounds of the two passes: twenty Jacobi rounds in all, the last written into `p`. */
export const PAIRS = 10;

const GRID = `const SIDE = ${SIDE};
fn cellOk(c: vec3i) -> bool { return all(c >= vec3i(0)) && all(c < vec3i(SIDE)); }
`;

const MOVE = `${GRID}
fn state(c: vec3i) -> vec4f { return textureLoad(u, clamp(c, vec3i(0), vec3i(SIDE - 1)), 0); }
fn compute(c: ComputeIn) {
  let cell = vec3i(c.cell);
  let back = clamp(vec3f(cell) - state(cell).xyz, vec3f(0.0), vec3f(f32(SIDE - 1)));
  let low = vec3i(floor(back));
  let t = back - floor(back);
  let x00 = mix(state(low), state(low + vec3i(1, 0, 0)), t.x);
  let x10 = mix(state(low + vec3i(0, 1, 0)), state(low + vec3i(1, 1, 0)), t.x);
  let x01 = mix(state(low + vec3i(0, 0, 1)), state(low + vec3i(1, 0, 1)), t.x);
  let x11 = mix(state(low + vec3i(0, 1, 1)), state(low + vec3i(1, 1, 1)), t.x);
  textureStore(m, cell, mix(mix(x00, x10, t.y), mix(x01, x11, t.y), t.z));
}`;

const PUSH = `${GRID}
fn compute(c: ComputeIn) {
  let cell = vec3i(c.cell);
  var moved = textureLoad(m, cell, 0);
  moved.w = moved.w * 0.98;
  if (all(cell >= vec3i(12, 2, 12)) && all(cell < vec3i(20, 6, 20))) { moved.w = moved.w + 0.35; }
  moved.y = moved.y + 0.08 * moved.w;
  if (cell.x == SIDE - 1) { moved.x = 0.0; }
  if (cell.y == SIDE - 1) { moved.y = 0.0; }
  if (cell.z == SIDE - 1) { moved.z = 0.0; }
  textureStore(v, cell, moved);
}`;

const divergence = (from: string, to: string): string => `${GRID}
fn face(c: vec3i) -> vec3f {
  if (!cellOk(c)) { return vec3f(0.0); }
  return textureLoad(${from}, c, 0).xyz;
}
fn compute(c: ComputeIn) {
  let cell = vec3i(c.cell);
  let at = face(cell);
  let d = at.x - face(cell - vec3i(1, 0, 0)).x + at.y - face(cell - vec3i(0, 1, 0)).y + at.z - face(cell - vec3i(0, 0, 1)).z;
  textureStore(${to}, cell, vec4f(d, 0.0, 0.0, 1.0));
}`;

const pressure = (from: string, to: string): string => `${GRID}
fn around(c: vec3i, own: f32) -> f32 {
  if (!cellOk(c)) { return own; }
  return textureLoad(${from}, c, 0).x;
}
fn compute(c: ComputeIn) {
  let cell = vec3i(c.cell);
  let own = textureLoad(${from}, cell, 0).x;
  let sum = around(cell + vec3i(1, 0, 0), own) + around(cell - vec3i(1, 0, 0), own) + around(cell + vec3i(0, 1, 0), own)
    + around(cell - vec3i(0, 1, 0), own) + around(cell + vec3i(0, 0, 1), own) + around(cell - vec3i(0, 0, 1), own);
  textureStore(${to}, cell, vec4f((sum - textureLoad(before, cell, 0).x) / 6.0, 0.0, 0.0, 1.0));
}`;

const CORRECT = `${GRID}
fn around(c: vec3i, own: f32) -> f32 {
  if (!cellOk(c)) { return own; }
  return textureLoad(p, c, 0).x;
}
fn compute(c: ComputeIn) {
  let cell = vec3i(c.cell);
  var at = textureLoad(v, cell, 0);
  let own = textureLoad(p, cell, 0).x;
  if (cell.x < SIDE - 1) { at.x = at.x - (around(cell + vec3i(1, 0, 0), own) - own); }
  if (cell.y < SIDE - 1) { at.y = at.y - (around(cell + vec3i(0, 1, 0), own) - own); }
  if (cell.z < SIDE - 1) { at.z = at.z - (around(cell + vec3i(0, 0, 1), own) - own); }
  textureStore(u, cell, at);
}`;

/** The divergence before and after the rounds, a cell a pixel in two 8-bit channels, and the smoke seen along z below. */
const SHOW = `fn display(c: ScreenHookIn, color: vec3f) -> vec3f {
  let at = vec2i(c.uv * c.size);
  if (at.y < ${HEIGHT} && at.x < ${2 * WIDTH}) {
    let x = at.x % ${WIDTH};
    let cell = vec3i(x % ${SIDE}, at.y % ${SIDE}, x / ${SIDE} + ${COLUMNS} * (at.y / ${SIDE}));
    var d = textureLoad(left, cell, 0).x;
    if (at.x < ${WIDTH}) { d = textureLoad(before, cell, 0).x; }
    let value = clamp(0.5 + 0.5 * d, 0.0, 1.0) * 255.0;
    return vec3f(floor(value) / 255.0, fract(value), 0.0);
  }
  let view = (vec2f(c.uv * c.size) - vec2f(0.0, ${HEIGHT}.0)) / 256.0;
  if (view.x > 1.0 || view.y > 1.0) { return vec3f(0.02, 0.03, 0.05); }
  var through = 1.0;
  for (var k = 0; k < ${SIDE}; k++) {
    let smoke = textureSampleLevel(field, screenSampler, vec3f(view.x, 1.0 - view.y, (f32(k) + 0.5) / ${SIDE}.0), 0.0).w;
    through *= exp(-0.12 * max(smoke, 0.0));
  }
  return mix(vec3f(1.0, 0.75, 0.45), vec3f(0.02, 0.03, 0.05), through);
}`;

/** The compute description and the screen list that draws it: one set of textures between them. */
export function solver(compat: ComputePassDesc['compat'] = 'refuse'): { compute: ComputeDesc; screen: ScreenPassDesc[] } {
  const texture = (name: string) => storageTexture({ name, width: SIDE, height: SIDE, depth: SIDE });
  const u = texture('u'), m = texture('m'), v = texture('v'), before = texture('before'), p = texture('p'), q = texture('q'), left = texture('left');
  const pass = (name: string, textures: ComputePassDesc['textures'], wgsl: string): ComputePassDesc => ({ name, buffers: {}, textures, wgsl, compat });
  return {
    compute: {
      buffers: [],
      textures: { u, m, v, before, p, q, left },
      passes: [
        pass('move', { u: 'read', m: 'write' }, MOVE),
        pass('push', { m: 'read', v: 'write' }, PUSH),
        pass('divergence', { v: 'read', before: 'write' }, divergence('v', 'before')),
        pass('there', { p: 'read', before: 'read', q: 'write' }, pressure('p', 'q')),
        pass('back', { q: 'read', before: 'read', p: 'write' }, pressure('q', 'p')),
        pass('correct', { v: 'read', p: 'read', u: 'write' }, CORRECT),
        pass('after', { u: 'read', left: 'write' }, divergence('u', 'left')),
      ],
      repeats: [{ passes: ['there', 'back'], times: PAIRS }],
    },
    screen: [{ name: 'show', hook: { name: 'volumeShow', wgsl: SHOW }, stage: 'after-output', textures: { before, left, field: u } }],
  };
}
