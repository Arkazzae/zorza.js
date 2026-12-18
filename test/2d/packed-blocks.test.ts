import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addMany2D, createEngine2D, type Engine2D } from '../../src/2d/index.ts';
import { type DrawScene, QUAD_BYTES } from '../../src/2d/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

const n = 256, bytes = 2 * (n * 12 + 128);

test('packing 10,000 moving sprites allocates no steady frame data', async () => {
  const outputs = await checkAllocationProbe(new URL('./packed-blocks-alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.match(output, /"sampledBytes":0,/);
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  async function run(check: (engine: Engine2D) => Promise<void>): Promise<void> {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      engine.resize(128, 96);
      await check(engine);
      assert.equal(engine.stats.lateCompiles, 0);
    } finally {
      engine.destroy();
      gpu?.restore();
    }
    assert.equal((gpu ?? gl!).live.size, 0);
  }

  test(backend + ' packs each committed pose once and preserves the atlas, anchor, scale and tint', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n * 2 }) as DrawScene;
    const texture = engine.createTexture({ width: 8, height: 8 });
    const camera = engine.createCamera();
    const a = addMany2D(scene, texture, n, {
      region: { x: 2, y: 1, width: 4, height: 2 }, flipX: true, anchorX: 0.25, anchorY: 0.5,
      scale: 2, tint: 0xff0000, alpha: 0.5,
    });
    const b = addMany2D(scene, engine.createTexture({ width: 1, height: 1 }), n, { x: 10, y: 12, alpha: 0.25 });
    await scene.ready;
    for (let i = 0; i < n; i++) a.poses[i * 3 + 2] = i / n;
    a.changed();
    b.changed();
    a.poses[0] = 1000;
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 2);
    assert.equal(engine.stats.instanceUploadBytes, bytes);
    assert.equal(engine.stats.visibleItems, n * 2);
    assert.equal(scene.upload[0], 0);
    assert.equal(scene.upload[5], 1 / n);
    assert.equal(scene.upload[n * 3], 10);
    const corners = n * 6;
    assert.deepEqual([...scene.upload.slice(corners, corners + 8)], [-2, -2, 0.75, 0.125, 1, 0, 0, 0.5]);
    assert.deepEqual([...scene.upload.slice(corners + 24, corners + 28)], [6, 2, 0.25, 0.375]);
    assert.equal(scene.upload[corners + 39], 0.25);
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, 0);
    assert.equal(engine.stats.drawCalls, 2);
    a.poses[3] = 30;
    a.changed(1, 1);
    engine.render(scene, camera);
    assert.equal(engine.stats.visibleItems, n * 2);
    assert.equal(scene.records[0], -2, 'the uncommitted first pose must stay out of the sparse write');
    a.changed();
    b.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.visibleItems, n * 2 - 1);
    assert.equal(engine.stats.instanceUploadBytes, (n * 2 - 1) * QUAD_BYTES);
  }));

  test(backend + ' restores the last complete poses for clipping, hidden tails, errors and removal', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n * 2 + 1 }) as DrawScene;
    const texture = engine.createTexture({ width: 8, height: 4 });
    const camera = engine.createCamera();
    const a = addMany2D(scene, texture, n);
    const b = addMany2D(scene, texture, n);
    await scene.ready;
    const frame = () => engine.render(scene, camera);
    a.poses[0] = -60;
    b.poses[0] = 15;
    a.changed(); b.changed(); frame();
    assert.equal(engine.stats.instanceUploadBytes, bytes);
    camera.setView(12, 0);
    frame();
    assert.equal(engine.stats.visibleItems, n * 2, 'right edge touches the viewport');
    camera.setView(13, 0);
    frame();
    assert.equal(engine.stats.visibleItems, n * 2 - 1);
    camera.setView(0, 0);
    a.changed(); b.changed(); frame();
    a.count = 1;
    frame();
    assert.equal(engine.stats.visibleItems, n + 1);
    a.count = n;
    a.changed(); b.changed(); frame();
    const extra = scene.addSprite({ texture, visible: false });
    frame();
    assert.equal(scene.upload[n * 14], 15);
    extra.remove();
    a.changed(); b.changed(); frame();
    assert.equal(engine.stats.instanceUploadBytes, bytes);
    b.poses.set([17, 0, 0, 40, 0, NaN, 33]);
    assert.throws(() => b.changed(), /finite poses/);
    frame();
    assert.equal(scene.records[n * 14], 17);
    assert.equal(scene.records[(n + 1) * 14], 0);
    assert.equal(scene.records[(n + 2) * 14], 0);
    b.poses[5] = 0;
    a.changed(); b.changed(); frame();
    b.poses[0] = 58;
    a.remove();
    frame();
    assert.equal(engine.stats.visibleItems, n);
    assert.equal(scene.upload[0], 17, 'the second block survives the gap in the stream');
  }));

  test(backend + ' reduces accumulated angles before conversion and preserves double precision on fallback', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera();
    const block = addMany2D(scene, engine.createTexture({ width: 4, height: 4 }), n);
    await scene.ready;
    const rotation = -200000 * Math.PI + 0.125;
    block.poses[2] = rotation;
    block.changed();
    engine.render(scene, camera);
    assert.equal(scene.upload[2], 0.125);
    assert.equal(block.poses[2], rotation);
    block.poses[2] = 0;
    block.changed(1, 1);
    engine.render(scene, camera);
    assert.equal(scene.records[3], Math.fround(4 * Math.sin(rotation)));
    assert.equal(scene.records[14 + 2], 4, 'x equals rotation, yet the cache has been rebuilt');
    block.poses[2] = 1e30;
    block.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
    assert.equal(scene.records[3], Math.fround(4 * Math.sin(1e30)));
  }));

  test(backend + ' keeps the ordinary pipeline for blocks added after drawing starts', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n });
    const camera = engine.createCamera();
    engine.render(scene, camera);
    const block = addMany2D(scene, engine.createTexture({ width: 4, height: 4 }), n);
    await scene.ready;
    block.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
  }));

  test(backend + ' reuses the pipeline across scenes and skips linear and styled draws', () => run(async engine => {
    const texture = engine.createTexture({ width: 4, height: 4 });
    const linear = engine.createTexture({ width: 4, height: 4, filter: 'linear' });
    const camera = engine.createCamera();
    const first = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const initial = addMany2D(first, texture, n);
    await first.ready;
    initial.changed();
    engine.render(first, camera);
    const draw = first.packed!.draw;
    first.destroy();
    const next = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const block = addMany2D(next, texture, n);
    const filtered = engine.createScene({ spriteCapacity: n });
    const soft = addMany2D(filtered, linear, n);
    const styled = engine.createScene({ spriteCapacity: n, blendModes: ['add'] });
    const glow = addMany2D(styled, texture, n, { blend: 'add' });
    await Promise.all([next.ready, filtered.ready, styled.ready]);
    block.changed(); soft.changed(); glow.changed();
    for (const scene of [filtered, styled]) {
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
    }
    engine.render(next, camera);
    assert.equal(next.packed?.draw, draw);
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
  }));

  test(backend + ' rejects pending block setup if the engine is destroyed', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n });
    addMany2D(scene, engine.createTexture({ width: 4, height: 4 }), n);
    engine.destroy();
    await assert.rejects(scene.ready, /destroyed/);
  }));
}
