import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/index.ts';
import { type DrawScene, QUAD_BYTES, QUAD_FLOATS } from '../../src/2d/scene.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' keeps the first visible frame in world coordinates when a group draws before ready', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      engine.resize(128, 96);
      const scene = engine.createScene({ spriteCapacity: 1 }) as DrawScene;
      const root = scene.addGroup(), camera = engine.createCamera();
      root.x = 16;
      root.addSprite({ texture: engine.createTexture({ width: 4, height: 4 }), x: 4 });
      engine.render(scene, camera);
      assert.equal(scene.upload[0], 20);
      await scene.ready;
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, 0);
      root.x += 8;
      engine.render(scene, camera);
      assert.equal(scene.upload[0], 28);
      assert.equal(engine.stats.instanceUploadBytes, QUAD_BYTES);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });

  test(backend + ' never mixes sprite bases after a one-slot edit or a hidden middle slot', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      engine.resize(128, 96);
      const scene = engine.createScene({ spriteCapacity: 3 }) as DrawScene;
      const root = scene.addGroup(), camera = engine.createCamera();
      root.x = 16;
      const texture = engine.createTexture({ width: 4, height: 4 });
      root.addSprite({ texture, x: -8 });
      const middle = root.addSprite({ texture, x: 4 });
      root.addSprite({ texture, x: 12 });
      await scene.ready;
      const draw = () => engine.render(scene, camera);
      draw();
      const prepare = scene.prepareView.bind(scene);
      let partial = false;
      scene.prepareView = () => {
        if (!partial) return prepare();
        partial = false;
        // Emulate a gatherer that updates just the middle slot, retaining
        // the previous representation everywhere outside the dirty range.
        const old = scene.upload.slice();
        assert.equal(prepare(), true);
        scene.upload.set(old.subarray(0, QUAD_FLOATS));
        scene.upload.set(old.subarray(2 * QUAD_FLOATS), 2 * QUAD_FLOATS);
        scene.firstUpload = 1;
        scene.uploadCount = 1;
        return true;
      };
      function check(xs: number[]) {
        partial = true;
        draw();
        assert.equal(scene.firstUpload, 0);
        assert.equal(scene.uploadCount, xs.length);
        assert.equal(engine.stats.instanceUploadBytes, xs.length * QUAD_BYTES);
        assert.deepEqual(xs.map((_, i) => scene.upload[i * QUAD_FLOATS]), xs);
        draw();
        assert.equal(engine.stats.instanceUploadBytes, 0);
      }
      middle.width = 3;
      check([8, 20, 28]);
      middle.width = 4;
      check([-2, 1, 3]);
      middle.visible = false;
      check([8, 28]);
      middle.visible = true;
      check([-2, 1, 3]);
      middle.x = 8;
      check([-2, 2, 3]);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });

  test(backend + ' rechecks the arithmetic range when only DPR changes', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      const scene = engine.createScene({ spriteCapacity: 1 }) as DrawScene;
      const root = scene.addGroup(), camera = engine.createCamera({ x: 40000 });
      root.x = 40000;
      root.addSprite({ texture: engine.createTexture({ width: 4, height: 4 }), x: 4 });
      await scene.ready;
      for (const [dpr, origin] of [[1, 1], [2, 40004], [1, 1]]) {
        engine.resize(128, 96, dpr);
        engine.render(scene, camera);
        assert.equal(scene.upload[0], origin);
        assert.equal(scene.records[0], 40004);
        assert.equal(engine.stats.instanceUploadBytes, QUAD_BYTES);
      }
    } finally { engine.destroy(); gpu?.restore(); }
  });

  test(backend + ' ordinary sprites keep independent world records and a complete per-sprite upload', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      const scene = engine.createScene({ spriteCapacity: 3, picking: true }) as DrawScene;
      const root = scene.addGroup(), row = root.addGroup(), camera = engine.createCamera({ x: 16, y: -8 });
      root.x = 16.25; root.y = -8.5; row.y = 4;
      const texture = engine.createTexture({ width: 4, height: 4 });
      const first = row.addSprite({ texture, x: -8, anchor: 0.5 });
      const second = root.addSprite({ texture, x: 8 });
      await scene.ready;
      const draw = () => engine.render(scene, camera);
      for (const [dpr, zoom] of [[1, 1], [1.5, 1.25], [2, 1.25], [2, 0.75]]) {
        engine.resize(128, 96, dpr);
        camera.setView(16, -8, zoom);
        draw();
        assert.equal(scene.packed, undefined);
        assert.deepEqual([...scene.upload.slice(0, 2)], [-2.5, 0.5]);
        assert.equal(scene.records[first.slot * QUAD_FLOATS], root.x - 10);
        if (gl) {
          const values = gl.named('uniform4fv').findLast(call => (call[1] as { uniform: string }).uniform === 'camera')![2] as Float32Array;
          assert.deepEqual([...values], [...new Float32Array([-2*zoom/128, -2*zoom/96, (root.x-16)*2*zoom/128, zoom/96])]);
        }
        draw();
        assert.equal(engine.stats.instanceUploadBytes, 0);
        root.x += 1;
        draw();
        assert.equal(engine.stats.instanceUploadBytes, 2 * QUAD_BYTES);
        assert.equal(scene.pick(root.x - 8, root.y + 4), first);
      }
      second.width = 3;
      draw();
      assert.equal(scene.upload[0], root.x - 10);
      assert.equal(scene.upload[QUAD_FLOATS], root.x + 8);
      second.width = 4;
      draw();
      assert.equal(scene.upload[0], -2.5);
      const outsider = scene.addSprite({ texture });
      draw();
      assert.equal(scene.upload[0], root.x - 10);
      outsider.remove();
      first.visible = false;
      draw();
      assert.equal(scene.upload[0], root.x + 8);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });
}

test('projecting ordinary sprites at fractional zoom and DPR allocates nothing', async () => {
  const outputs = await checkAllocationProbe(new URL('./ordinary-axes-alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.match(output, /"sampledBytes":0,/);
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' transparent capture and canvas share the sprite basis across visibility changes', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    if (gl) Object.assign(gl.gl, {
      getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }),
    });
    const engine = await createEngine2D(canvas, { backend, transparent: true });
    try {
      engine.resize(128, 96, 1.5);
      const scene = engine.createScene({ spriteCapacity: 2 }) as DrawScene;
      const group = scene.addGroup(), camera = engine.createCamera({ x: 16 });
      group.x = 16;
      const texture = engine.createTexture({ width: 4, height: 4 });
      group.addSprite({ texture, x: 4 });
      const second = group.addSprite({ texture, x: 8 });
      await scene.ready;
      for (const visible of [true, false, true]) {
        second.visible = visible;
        await engine.capture(scene, camera, { width: 128, height: 96 });
        assert.equal(scene.upload[0], visible ? 1 : 20);
        engine.render(scene, camera);
        assert.equal(scene.upload[0], visible ? 1 : 20);
        assert.equal(scene.records[0], 20);
        assert.equal(scene.visible, visible ? 2 : 1);
      }
    } finally { engine.destroy(); gpu?.restore(); }
  });
}
