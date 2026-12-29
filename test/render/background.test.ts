// The CPU part of scene backgrounds (src/render/background-common.ts): the fit maths, the checks of a description, the
// hook's subset check, the live record's uniform block, and the reprojection a screen image locks (BackgroundState.lock).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as mat4 from '../../src/core/math/mat4.ts';
import { createBackground } from '../../src/render/background.ts';
import { BackgroundState, backgroundFitScale, backgroundHookOf, checkBackground, checkBackgroundHook } from '../../src/render/background-common.ts';
import { backgroundHookWgsl } from '../../shaders/background.wgsl.ts';
import { backgroundFragmentGlsl } from '../../shaders/gl/background.glsl.ts';

const image = (width: number, height: number) => ({ width, height, data: new Uint8Array(width * height * 4) });

test('fit: the scale from the view to the image', () => {
  const s = [0, 0];
  // A 2:1 image in a square view. Cover crops to the middle half in x; contain uses the middle half in y, so the view's
  // uv spans twice the image there.
  backgroundFitScale(s, 2, 1, 'cover');
  assert.deepEqual(s, [0.5, 1]);
  backgroundFitScale(s, 2, 1, 'contain');
  assert.deepEqual(s, [1, 2]);
  backgroundFitScale(s, 2, 1, 'stretch');
  assert.deepEqual(s, [1, 1]);
  // The other way round: a square image in a 4:1 view.
  backgroundFitScale(s, 1, 4, 'cover');
  assert.deepEqual(s, [1, 0.25]);
  backgroundFitScale(s, 1, 4, 'contain');
  assert.deepEqual(s, [4, 1]);
});

test('the description is checked, and the errors name the background', () => {
  const limit = 4096;
  assert.throws(() => checkBackground({} as never, limit), /exactly one of image, sky and hook, not none/);
  assert.throws(() => checkBackground({ image: image(2, 2), sky: image(2, 2) } as never, limit), /not image and sky/);
  assert.throws(() => checkBackground({ image: { width: 2, height: 2, data: new Uint8Array(3) } }, limit), /^EngineError: background: pixel data length/);
  assert.throws(() => checkBackground({ image: image(8192, 1) }, limit), /background: source dimensions/);
  assert.throws(() => checkBackground({ image: image(2, 2), intensity: -1 }, limit), /intensity/);
  assert.throws(() => checkBackground({ image: image(2, 2), rotation: NaN }, limit), /rotation/);
  assert.throws(() => checkBackground({ image: image(2, 2), fit: 'fill' as never }, limit), /fit/);
  assert.throws(() => checkBackground({ image: image(2, 2), params: {} }, limit), /params belong to a hook/);
  const faces = { faces: Array.from({ length: 6 }, () => image(2, 2)) } as never;
  assert.throws(() => checkBackground({ image: faces }, limit), /one image/);
  assert.equal(checkBackground({ sky: faces }, limit).pixels!.mode, 2);
  assert.equal(checkBackground({ sky: image(8, 4) }, limit).pixels!.mode, 1);
  assert.equal(checkBackground({ image: image(8, 4) }, limit).pixels!.mode, 0);
});

test('the live record writes the uniform block', () => {
  const { state } = checkBackground({ image: image(8, 4), intensity: 0.5, rotation: Math.PI / 2, fit: 'contain' }, 4096);
  assert.equal(state.data[0], 0.5);
  assert.ok(Math.abs(state.data[1]) < 1e-7 && state.data[2] === 1, 'cos and sin of a quarter turn');
  assert.deepEqual([state.data[3], state.data[4], state.data[5]], [0, 2, 1]);
  const m = new Float32Array(16);
  state.lock(m);
  assert.equal(m[0], 1);
  state.dirty = false;
  assert.throws(() => state.set({ image: image(2, 2) }), /destroyed/);
  let uploads = 0;
  state.upload = () => { uploads++; };
  state.set({ sky: image(4, 2) });
  assert.equal(uploads, 1);
  m.fill(0);
  state.lock(m);
  assert.deepEqual([...m], new Array(16).fill(0), 'a sky leaves the reprojection');
  assert.equal(state.dirty, true);
  assert.throws(() => state.setParam('a', 1), /not a parameter/);
});

const WGSL = 'fn background(c: BackgroundHookIn) -> vec3f { return c.dir * c.params.gain + c.params.tint; }';

test('a hook is checked, packs its parameters and composes for both backends', () => {
  const def = checkBackgroundHook({ name: 'a', wgsl: WGSL, params: { gain: 'f32', tint: 'vec3f' } });
  assert.deepEqual(def.params.map((p) => [p.name, p.offset]), [['gain', 0], ['tint', 1]]);
  const wgsl = backgroundHookWgsl(def.wgsl, '', def.params);
  assert.match(wgsl, /BackgroundHookParams\(bg\.p\[0\]\.x, bg\.p\[0\]\.yzw\)/);
  assert.match(backgroundFragmentGlsl(def.params, 'x', 'background'), /bg\.p\[0\]\.yzw/);
  const state = new BackgroundState(null, def, 4096, false);
  state.setParam('tint', [1, 2, 3]);
  assert.deepEqual([...state.data.slice(9, 12)], [1, 2, 3]);
  assert.throws(() => state.set({ image: image(2, 2) }), /takes no image/);

  assert.throws(() => checkBackgroundHook({ name: 'b', wgsl: 'fn other() {}' }), /declares no fn background/);
  assert.throws(() => checkBackgroundHook({ name: 'b', wgsl: 'fn background(d: vec3f) -> vec3f { return d; }' }), /must be fn background/);
  assert.throws(() => checkBackgroundHook({ name: 'b', wgsl: 'fn background(c: BackgroundHookIn) -> vec3f { return c.dir; }\nfn worldDir() {}' }), /2:1: 'worldDir'/);
  assert.throws(() => checkBackgroundHook({ name: '1b', wgsl: WGSL }), /name/);
  const registry = new Map<string, { def: typeof def }>();
  const first = backgroundHookOf(registry, def, (d) => ({ def: d }));
  assert.equal(backgroundHookOf(registry, def, (d) => ({ def: d })), first);
  assert.throws(() => backgroundHookOf(registry, { ...def, wgsl: `${WGSL} ` }, (d) => ({ def: d })), /other source/);
});

test('a screen image reprojects onto itself whatever the camera did', () => {
  const projection = mat4.create(), turned = mat4.create(), m = mat4.create(), inverse = mat4.create();
  mat4.perspectiveReverseZ(projection, 1, 1.5, 0.1);
  mat4.lookAt(turned, [0, 0, 0], [0.3, 0.1, -1], [0, 1, 0]);
  mat4.mul(m, projection, turned);
  mat4.invert(inverse, projection);
  mat4.mul(m, m, inverse);
  const pixel = { width: 4, height: 2, data: new Uint8Array(32) };
  const image0 = checkBackground({ image: pixel }, 4096).state;
  const out = Float32Array.from(m), view = Float32Array.from(m);
  image0.lock(out);
  image0.lock(view, 1);
  assert.deepEqual([...view], [...m], 'a camera view keeps its reprojection');
  const turned6 = Float32Array.from(m);
  checkBackground({ sky: { faces: [1, 2, 3, 4, 5, 6].map(() => ({ width: 2, height: 2, data: new Uint8Array(16) })) as never } }, 4096).state.lock(turned6);
  assert.deepEqual([...turned6], [...m]);
  for (const [x, y] of [[-0.9, 0.7], [0.2, -0.4]]) {
    // The point at infinity (depth 0) under the locked matrix: its own NDC.
    const cx = out[0] * x + out[4] * y + out[12], cy = out[1] * x + out[5] * y + out[13], w = out[3] * x + out[7] * y + out[15];
    assert.ok(Math.abs(cx / w - x) < 1e-6 && Math.abs(cy / w - y) < 1e-6, `${cx / w}, ${cy / w}`);
    // The unlocked matrix moves it, or this test would pass on the identity.
    assert.ok(Math.abs((m[0] * x + m[4] * y + m[12]) / (m[3] * x + m[7] * y + m[15]) - x) > 0.05);
  }
  // The z row, which a view's depth test reads, is untouched.
  for (let column = 0; column < 4; column++) assert.equal(out[column * 4 + 2], Math.fround(m[column * 4 + 2]));
});

test('createBackground refuses what it cannot draw on, by name, before it loads anything', async () => {
  const host = [{ backend: 'webgpu' }, { time: 0, dt: 0, frame: 0 }];
  const scene = (internal: object, destroyed = false) => ({ destroyed, internal }) as never;
  const desc = { image: image(2, 2) };
  await assert.rejects(createBackground(null as never, desc), /give the scene createScene returned/);
  await assert.rejects(createBackground(scene({ host }, true), desc), /the scene was destroyed/);
  await assert.rejects(createBackground(scene({}), desc), /give the scene createScene returned/);
  await assert.rejects(createBackground(scene({ host, fog: { space: 'srgb' }, dynamic: {} }), desc), /display-space fog keeps.*use fog space 'hdr'/);
  await assert.rejects(createBackground(scene({ host, fog: null, dynamic: { sky: {} } }), desc), /has a background/);
});
