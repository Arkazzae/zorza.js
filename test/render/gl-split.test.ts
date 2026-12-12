// The split main pass on WebGL 2 (gl/renderer.ts, ARCHITECTURE §20 Frame slots) under the fake context: on request
// (SceneCore.split) part A draws the solids before the glass and the opaque line sets, its colour is blitted into
// opaqueColor over the rendered rectangle (resolved under MSAA), and part B goes on in the same framebuffer with the
// translucent sets and the blended surfaces. opaqueColor is made by the first frame that splits and remade after a
// resize; `show` lets the output pass read it; `skipBlended` drops the blended items whether or not the frame splits.
// On a GPU (Apple M5, Chrome) a split frame matches an unsplit one to the pixel on every gate shot.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createFakeGl, FakeCanvas, type Call, type FakeGl } from '../gpu/fake-gl.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = {
  meshes: [panel],
  materials: [{ name: 'grey' }, { name: 'veil', alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.5] }],
  statics: [{ mesh: 0, position: [0, 0, -1], materials: [0] }, { mesh: 0, position: [0, 0, 1], materials: [1] }],
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: false }],
};

/**
 * The main pass of the last frame (from its colour clear to the resolve), one word a step: `solid` and `blended`
 * surfaces, `line` draws, `capture` (the blit into opaqueColor). `fbo` is the opaque framebuffer, once known.
 */
function mainPass(fake: FakeGl): string[] {
  const gl = fake.gl, calls = fake.calls;
  let i = calls.findIndex(c => c[0] === 'clearBufferfv' && c[1] === gl.COLOR);
  assert.ok(i >= 0, 'a colour clear');
  const ops: string[] = [];
  let blend = false, drawTarget: unknown = null;
  for (; i < calls.length; i++) {
    const c: Call = calls[i];
    if (c[0] === 'disable' && c[1] === gl.DEPTH_TEST) break;
    if (c[0] === 'enable' && c[1] === gl.BLEND) blend = true;
    if (c[0] === 'disable' && c[1] === gl.BLEND) blend = false;
    if (c[0] === 'bindFramebuffer' && c[1] === gl.DRAW_FRAMEBUFFER) drawTarget = c[2];
    if (c[0] === 'drawElementsInstanced') ops.push(blend ? 'blended' : 'solid');
    if (c[0] === 'drawArraysInstanced') ops.push('line');
    if (c[0] === 'blitFramebuffer') {
      assert.deepEqual(c.slice(1, 9), [0, 0, c[3], c[4], 0, 0, c[3], c[4]], 'the rendered rectangle, as it is');
      assert.ok(c[9] === gl.COLOR_BUFFER_BIT || c[9] === gl.DEPTH_BUFFER_BIT);
      assert.equal(c[10], gl.NEAREST);
      assert.notEqual(drawTarget, null);
      ops.push(c[9] === gl.COLOR_BUFFER_BIT ? 'capture' : 'depth');
    }
  }
  return ops;
}

/** The texture bound at unit 0 for the output pass (the last full-screen triangle). */
function outputScene(fake: FakeGl): unknown {
  const gl = fake.gl, calls = fake.calls;
  const out = calls.findLastIndex(c => c[0] === 'drawArrays');
  let unit = -1;
  let bound: unknown = null;
  for (let i = calls.findLastIndex((c, k) => k < out && c[0] === 'useProgram'); i < out; i++) {
    const c = calls[i];
    if (c[0] === 'activeTexture') unit = (c[1] as number) - gl.TEXTURE0;
    if (c[0] === 'bindTexture' && unit === 0) bound = c[2];
  }
  return bound;
}

async function start(extensions: string[], tier: 'low' | 'high') {
  const fake = createFakeGl({ extensions });
  const canvas = new FakeCanvas(fake.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', tier, fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content, { lines: true });
  scene.createLines({ kind: 'points', positions: [0, 0, 0, 0.5, 0, 0] });
  scene.createLines({ kind: 'segments', positions: [0, 0, 0, 0, 1, 0], color: [1, 1, 1, 0.5] });
  return { fake, canvas, engine, camera, scene };
}

for (const [label, extensions, tier, samples] of [
  ['float colour, MSAA', ['EXT_color_buffer_float'], 'high', 4],
  ['8-bit colour, one sample', [], 'low', 1],
] as const) {
  test(`webgl2 split (${label}): part A, the capture, part B; opaqueColor made once, read by show, dropped on resize`, async () => {
    const { fake, canvas, engine, camera, scene } = await start([...extensions], tier);
    assert.equal(engine.stats.msaa, samples);
    const split = scene.internal.split;
    const frame = (time: number) => { fake.calls.length = 0; engine.frame(scene, camera, time); };
    frame(16);
    const plain = mainPass(fake);
    assert.deepEqual(plain, ['solid', 'line', 'line', 'blended']);
    const draws = engine.stats.drawCalls, targetBytes = engine.stats.targetBytes;
    assert.deepEqual([engine.stats.opaqueColor, engine.stats.opaqueColorBytes], [0, 0]);
    assert.equal(fake.named('blitFramebuffer').length, samples > 1 ? 1 : 0, 'the resolve alone');

    // A split frame: the opaque sets end part A, the translucent one follows the capture, the blended surface last.
    split.force = true;
    frame(32);
    assert.deepEqual(mainPass(fake), ['solid', 'line', 'capture', 'line', 'blended']);
    // opaqueColor's level 0 on its framebuffer, and each smaller level on one of its own (the glass mip chain's).
    const attached = fake.named('framebufferTexture2D');
    assert.deepEqual(attached.map(c => c[5]), attached.map((_, level) => level), 'every level attached, in order');
    const opaque = attached[0][4];
    assert.ok(attached.every(c => c[4] === opaque));
    const bytes = engine.stats.opaqueColorBytes;
    assert.equal(engine.stats.opaqueColor, 1);
    assert.ok(bytes > 0);
    assert.equal(engine.stats.targetBytes, targetBytes + bytes, 'counted as a target');
    assert.equal(engine.stats.drawCalls, draws, 'the same draws');
    assert.notEqual(outputScene(fake), opaque, 'the output pass reads the scene colour');

    // A steady split frame allocates nothing; `show` reads opaqueColor.
    split.show = true;
    frame(48);
    assert.deepEqual(fake.named('createTexture'), []);
    assert.equal(outputScene(fake), opaque);
    split.show = false;

    // Without the blended items: part A alone, split or not.
    split.skipBlended = true;
    for (const force of [true, false]) {
      split.force = force;
      frame(64);
      assert.deepEqual(mainPass(fake), force ? ['solid', 'line', 'capture'] : ['solid', 'line'], `split ${force}`);
    }
    split.skipBlended = false;
    assert.equal(engine.stats.opaqueColorBytes, bytes, 'kept while the frames do not split');

    // A resize drops opaqueColor with the other targets; the next split frame remakes it at the new size.
    canvas.width = 128; canvas.height = 96;
    frame(80);
    const resized = engine.stats.targetBytes;
    assert.deepEqual(engine.stats.opaqueColorBytes, 0);
    split.force = true;
    frame(96);
    const remade = fake.named('framebufferTexture2D').filter(c => c[5] === 0).at(-1)!;
    assert.notEqual(remade[4], opaque);
    const larger = engine.stats.opaqueColorBytes;
    assert.ok(larger > 3 * bytes, `${larger} bytes at twice the size`);
    assert.equal(engine.stats.targetBytes, resized + larger);
    assert.deepEqual(mainPass(fake), ['solid', 'line', 'capture', 'line', 'blended']);

    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    assert.deepEqual([...fake.live].filter(o => o.kind === 'framebuffer'), [], 'every framebuffer deleted');
  });
}

test('webgl2 split: a depth request also copies part A\'s depth, single-sampled, where the tier keeps scene depth', async () => {
  const { fake, engine, camera, scene } = await start(['EXT_color_buffer_float'], 'high');
  scene.internal.split.depth = true;
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.deepEqual(mainPass(fake), ['solid', 'line', 'capture', 'depth', 'line', 'blended']);
  assert.deepEqual([engine.stats.opaqueColor, engine.stats.opaqueDepth], [1, 1]);
  // Its texture is attached as a depth attachment, at the targets' size, and filters NEAREST: DEPTH_COMPONENT32F does
  // not filter, so a mipmapped minification would leave it incomplete and texelFetch would read 0.
  assert.equal(fake.named('framebufferTexture2D').filter(c => c[2] === fake.gl.DEPTH_ATTACHMENT).length, 1);
  const filters = fake.named('texParameteri').filter(c => c[2] === fake.gl.TEXTURE_MIN_FILTER || c[2] === fake.gl.TEXTURE_MAG_FILTER);
  assert.deepEqual(filters.slice(-2).map(c => c[3]), [fake.gl.NEAREST, fake.gl.NEAREST]);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
