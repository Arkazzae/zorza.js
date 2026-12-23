// WebGL 2 with temporal antialiasing on the frame the dynamic set grows: what the movers' shader reads of last frame's
// copy. The fake context's float tables are emulated (uploads and the copy's blit), so the texels are the ones a
// shader would fetch: a slot's transform at 2 · slot, the stretch region's first texel at counts.w of the movers' view.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/index.ts';
import { MV_COUNTS, TAA_MOVERS_VIEW } from '../../src/render/taa-math.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

interface Table { readonly width: number; readonly data: Float32Array }

/** Keeps every RGBA32F texture's texels, and the movers' view's counts and previous transforms of the last frame. */
function emulate(gl: WebGL2RenderingContext) {
  const g = gl as unknown as Record<string, any>;
  const tables = new Map<unknown, Table>(), attached = new Map<unknown, unknown>(), units: unknown[] = [];
  const seen: { counts: number[]; previous: Table | null } = { counts: [], previous: null };
  let unit = 0, read: unknown = null, draw: unknown = null;
  const wrap = (name: string, f: (...a: any[]) => void): void => {
    const call = g[name].bind(g);
    g[name] = (...a: unknown[]) => { f(...a); return call(...a); };
  };
  wrap('activeTexture', (u) => { unit = u - g.TEXTURE0; });
  wrap('bindTexture', (target, o) => {
    if (target !== g.TEXTURE_2D) return;
    units[unit] = o;
    // The movers' previous transforms (gl/taa.ts UNIT_PREV_TRANSFORMS).
    if (unit === 5 && tables.has(o)) seen.previous = tables.get(o)!;
  });
  wrap('texStorage2D', (_t, _l, format, width, height) => {
    if (format === g.RGBA32F) tables.set(units[unit], { width, data: new Float32Array(width * height * 4) });
  });
  wrap('texSubImage2D', (_t, _l, x, y, w, h, _f, type, view, from = 0) => {
    const t = tables.get(units[unit]);
    if (t === undefined || type !== g.FLOAT) return;
    for (let r = 0; r < h; r++) t.data.set(view.subarray(from + r * w * 4, from + (r + 1) * w * 4), ((y + r) * t.width + x) * 4);
  });
  wrap('bindFramebuffer', (target, o) => {
    if (target !== g.DRAW_FRAMEBUFFER) read = o;
    if (target !== g.READ_FRAMEBUFFER) draw = o;
  });
  wrap('framebufferTexture2D', (target, attachment, _t, o) => {
    if (attachment === g.COLOR_ATTACHMENT0) attached.set(target === g.READ_FRAMEBUFFER ? read : draw, o);
  });
  wrap('blitFramebuffer', () => {
    const a = tables.get(attached.get(read)), b = tables.get(attached.get(draw));
    if (a !== undefined && b !== undefined && a.data.length === b.data.length) b.data.set(a.data);
  });
  wrap('bufferSubData', (_t, _o, data) => {
    if (data instanceof Float32Array && data.length === TAA_MOVERS_VIEW.size / 4) seen.counts = [...data.subarray(MV_COUNTS, MV_COUNTS + 4)];
  });
  return seen;
}

const texel = (t: Table, at: number): number[] => [...t.data.subarray(at * 4, at * 4 + 3)];
/** A slot whose rotation the copy holds as all zeros has no previous transform (the shader's mark). */
const forgotten = (t: Table, slot: number): boolean => t.data.subarray((slot * 2 + 1) * 4, (slot * 2 + 1) * 4 + 4).every((v) => v === 0);

test('WebGL 2: on the frame the set grows, previous ratios are read where they are and moved or new slots have no previous pose', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const seen = emulate(fake.gl);
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    engine.post.taa = true;
    const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
    const scene = await engine.createScene({ meshes: [{ ...mesh, stretch: true }], textures: [], materials: [{ name: 'stone' }], statics: [] }, { dynamicCapacity: 4 });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    // Slots 1 to 3: a stretched instance that never moves, one that moves, one that stands still.
    scene.add(0, { position: [1, 2, 3], scale: [1, 3, 1] });
    const mover = scene.add(0, { position: [5, 0, 0] });
    scene.add(0, { position: [9, 0, 0] });
    let now = 0;
    const frame = (): Table => {
      engine.frame(scene, camera, (now += 16));
      assert.ok(seen.previous !== null, 'the movers read a previous copy');
      return seen.previous;
    };
    frame(); frame();
    mover.position.x = 6;
    let previous = frame();
    assert.deepEqual(texel(previous, 2 * 2), [5, 0, 0], 'no growth: the pose of the last frame');

    mover.position.x = 7;
    for (let i = 0; i < 4; i++) scene.add(0, { position: [20 + i, 0, 0] });
    previous = frame();
    const capacity = seen.counts[2] / 2;
    assert.ok(capacity >= 8, `the set grew: ${capacity}`);
    // Scale (1, 3, 1): word 3 holds 3, the ratios are (1/3, 1, 1/3).
    const third = Math.fround(1 / 3);
    assert.equal(seen.counts[3], capacity * 2, 'where the stretch region of the copy starts');
    assert.deepEqual(texel(previous, seen.counts[3] + 1), [third, 1, third]);
    // The growth uploaded the mover's new pose over its old one: it must not be read as unmoved.
    assert.ok(forgotten(previous, 2), 'the moved slot');
    for (let slot = 4; slot < 8; slot++) assert.ok(forgotten(previous, slot), `new slot ${slot}`);
    assert.ok(!forgotten(previous, 1) && !forgotten(previous, 3), 'still instances keep theirs');

    previous = frame();
    for (let slot = 1; slot < 8; slot++) assert.ok(!forgotten(previous, slot), `slot ${slot} the frame after`);
  } finally {
    engine.destroy();
  }
});

test('WebGL 2: a view list drawn between two frames of a camera leaves it the poses of its own last frame', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const seen = emulate(fake.gl);
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    engine.post.taa = true;
    const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
    const scene = await engine.createScene({ meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    const views = await engine.prepareViews(scene, [{ camera }]);
    const mover = scene.add(0, { position: [0.5, 0, 0] });
    let now = 0;
    const own = (): number[] => {
      seen.previous = null;
      engine.frame(scene, camera, (now += 16));
      assert.ok(seen.previous !== null, 'the movers read a previous copy');
      return texel(seen.previous, 2);
    };
    own(); own();
    mover.position.x = 0.625;
    engine.frameViews(scene, views, (now += 16));
    mover.position.x = 0.75;
    engine.frameViews(scene, views, (now += 16));
    // The camera's history shows the instance at 0.5: two list frames uploaded 0.625 and 0.75 since.
    assert.deepEqual(own(), [0.5, 0, 0]);
    mover.position.x = 0.875;
    assert.deepEqual(own(), [0.75, 0, 0], 'and the frame after, its own last again');
  } finally {
    engine.destroy();
  }
});

test('WebGL 2: an instance spawned while temporal antialiasing was off keeps its previous pose at its first move after', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const seen = emulate(fake.gl);
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low' });
  try {
    engine.post.taa = true;
    const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
    const scene = await engine.createScene({ meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 3, 5, 0, 0, 0);
    scene.add(0, { position: [0, 0, 0] });
    let now = 0;
    const frame = (): void => { engine.frame(scene, camera, (now += 16)); };
    frame(); frame();
    engine.post.taa = false;
    const late = scene.add(0, { position: [0.5, 0, 0] });
    frame(); frame();
    engine.post.taa = true;
    frame(); frame();
    late.position.x = 0.75;
    frame();
    assert.ok(seen.previous !== null, 'the movers read a previous copy');
    assert.deepEqual(texel(seen.previous, 2 * 2), [0.5, 0, 0]);
    assert.ok(!forgotten(seen.previous, 2), 'not taken for new');
  } finally {
    engine.destroy();
  }
});
