import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addRenderGroup, createEngine2D, type Sprite2D } from '../../src/2d/index.ts';
import { type DrawScene, QUAD_BYTES, QUAD_FLOATS } from '../../src/2d/scene.ts';
import { listen } from '../../src/2d/pointer-events.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' keeps the pivot in world units across zoom, DPR and fallback', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      const scene = engine.createScene({ spriteCapacity: 3, picking: true }) as DrawScene;
      const root = addRenderGroup(scene), camera = engine.createCamera({ x: 32, y: -16 });
      root.x = 32.25; root.y = -16.25;
      const texture = engine.createTexture({ width: 4, height: 4 });
      const sprite = root.addSprite({ texture, x: -8, y: 2 });
      const other = root.addSprite({ texture, x: 12 });
      await scene.ready;
      const draw = () => engine.render(scene, camera);
      for (const [dpr, zoom] of [[1, 1], [2, 1.5], [1.5, 0.75]]) {
        engine.resize(128, 96, dpr);
        camera.setView(32, -16, zoom);
        draw();
        assert.ok(scene.packed);
        assert.deepEqual([...scene.upload.slice(0, 2)], [-7.75, 1.75]);
        assert.equal(scene.records[sprite.slot * QUAD_FLOATS], root.x - 8);
        if (gl) {
          const pose = gl.named('uniform4fv').findLast(call => (call[1] as { uniform: string }).uniform === 'pose');
          assert.deepEqual([...(pose![2] as Float32Array)], [Math.round(root.x), -16, 1, 0]);
        }
        root.x += 1;
        draw();
        assert.equal(engine.stats.instanceUploadBytes, 0);
        assert.equal(scene.pick(root.x - 7, -13), sprite);
      }
      // An origin close to zero would disappear on subtraction in float32.
      other.x = -root.x + 2 ** -24;
      draw();
      assert.equal(scene.upload[0], root.x - 8);
      assert.equal(scene.upload[QUAD_FLOATS], 2 ** -24);
      assert.equal(scene.upload[1], 1.75);
      scene.addSprite({ texture, x: 45, y: -12 });
      draw();
      assert.equal(scene.packed, undefined);
      assert.deepEqual([...scene.upload.slice(0, 2)], [root.x - 8, -14.25]);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });

  test(backend + ' render group falls back when nested transforms lose root motion', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      engine.resize(128, 96);
      const scene = engine.createScene({ spriteCapacity: 1 }) as DrawScene;
      const root = addRenderGroup(scene), child = root.addGroup();
      const sprite = child.addSprite({ texture: engine.createTexture({ width: 4, height: 4 }) });
      const camera = engine.createCamera(), render = () => engine.render(scene, camera);
      await scene.ready;
      render();
      assert.ok(scene.packed);
      for (const item of [child, sprite]) {
        item.rotation = 2 ** 55;
        render();
        assert.equal(scene.packed, undefined);
        const before = scene.upload.slice(0, 6);
        root.rotation = 1;
        render();
        assert.equal(engine.stats.instanceUploadBytes, QUAD_BYTES);
        assert.deepEqual(scene.upload.slice(0, 6), before);
        root.rotation = item.rotation = 0;
      }
      child.x = 2 ** 55;
      sprite.x = -child.x;
      render();
      assert.equal(scene.packed, undefined);
      root.x = 3;
      render();
      assert.equal(engine.stats.instanceUploadBytes, QUAD_BYTES);
      assert.equal(scene.upload[0], 0);
      child.x = sprite.x = 0;
      render();
      assert.ok(scene.packed);
      root.x = 4;
      render();
      assert.equal(engine.stats.instanceUploadBytes, 0);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });

  test(backend + ' a root removed before ready releases its scene for a replacement', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      engine.resize(128, 96);
      const camera = engine.createCamera(), texture = engine.createTexture({ width: 4, height: 4 });
      for (const wait of [false, true]) {
        const scene = engine.createScene({ spriteCapacity: 1 }) as DrawScene;
        addRenderGroup(scene).remove();
        if (wait) await scene.ready;
        const root = addRenderGroup(scene);
        root.addSprite({ texture });
        await scene.ready;
        engine.render(scene, camera);
        assert.ok(scene.packed);
        root.x = 1;
        engine.render(scene, camera);
        assert.equal(engine.stats.instanceUploadBytes, 0);
      }
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });

  test(backend + ' render group reuses only a fully visible, unchanged subtree', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend });
    try {
      engine.resize(128, 96);
      const scene = engine.createScene({ spriteCapacity: 3, picking: true }) as DrawScene;
      const root = addRenderGroup(scene), child = root.addGroup();
      const texture = engine.createTexture({ width: 4, height: 4 });
      const second = engine.createTexture({ width: 2, height: 2 });
      const camera = engine.createCamera(), render = () => engine.render(scene, camera);
      child.x = 6;
      const a = child.addSprite({ texture }), b = root.addSprite({ texture, x: 6 });
      await scene.ready;
      render();
      assert.equal(engine.stats.instanceUploadBytes, 2 * QUAD_BYTES);
      assert.ok(scene.packed);
      root.x = 10; root.rotation = Math.PI / 2; root.scale = 2;
      render();
      assert.equal(engine.stats.instanceUploadBytes, 0);
      assert.equal(scene.pick(8, 14), b);
      assert.equal(scene.pick(7, 1), null);
      const out: (Sprite2D | null)[] = [null, null];
      assert.equal(scene.pickAll(8, 14, out), 2);
      assert.equal(out[0], b);
      assert.equal(scene.pickRect(4, 13, 9, 17, out), 2);
      render();
      root.x = 12;
      a.layer = 1;
      render();
      assert.equal(engine.stats.instanceUploadBytes, 2 * QUAD_BYTES);
      assert.equal(scene.pick(10, 14), a);
      a.texture = second;
      root.x = 14;
      assert.equal(scene.pick(12, 14), a);
      render();
      assert.equal(engine.stats.drawCalls, 2);
      scene.setHitMask(second, new Uint8Array(16));
      root.x = 16;
      render();
      assert.equal(engine.stats.instanceUploadBytes, 0);
      assert.equal(scene.pick(14, 14), b);
      child.x = 9;
      root.rotation = 0; root.scale = 1; root.x = 0;
      render();
      assert.equal(scene.upload[14], 9);
      camera.setView(100, 0);
      root.x = 2;
      render();
      assert.equal(engine.stats.visibleItems, 0);
      camera.setView(0, 0);
      render();
      assert.equal(engine.stats.visibleItems, 2);
      root.x = 56;
      render();
      assert.equal(scene.packed, undefined);
      assert.equal(engine.stats.visibleItems, 1);
      root.x = 0;
      render();
      root.x = 10;
      child.visible = false;
      render();
      assert.equal(engine.stats.visibleItems, 1);
      child.visible = true;
      render();
      const outsider = scene.addSprite({ texture, x: 16 });
      root.x = 12;
      render();
      assert.equal(scene.packed, undefined);
      assert.equal(scene.pick(19, 1), outsider);
      outsider.remove();
      render();
      root.x = 20;
      b.remove();
      root.addSprite({ texture, x: 2 });
      render();
      assert.ok(scene.packed);
      assert.equal(scene.upload[0], 2);
      assert.equal(scene.upload[0] + root.x, 22);
      assert.equal(scene.records[scene.tables().order[0] * QUAD_FLOATS], 22);
      root.clip = { x: 0, y: 0, width: 3, height: 3 };
      render();
      assert.equal(scene.packed, undefined);
      assert.equal(scene.upload[2], 1);
      root.remove();
      render();
      assert.equal(engine.stats.visibleItems, 0);
      engine.destroyTexture(texture);
      engine.destroyTexture(second);
      assert.equal(engine.stats.lateCompiles, 0);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
  });
}

test('WebGPU render groups keep strip vertices and instance ranges across root motion', async () => {
  const fake = installFakeWebGpu({ timestamps: false });
  const engine = await createEngine2D(fake.canvas, { backend: 'webgpu' });
  try {
    engine.resize(128, 96);
    const device = fake.device()!, camera = engine.createCamera();
    const compile = device.createRenderPipelineAsync.bind(device);
    let groupPipeline: GPURenderPipeline | undefined;
    device.createRenderPipelineAsync = async descriptor => {
      const pipeline = await compile(descriptor);
      if (descriptor.label === '2d render group') {
        assert.equal(descriptor.primitive?.topology, 'triangle-strip');
        groupPipeline = pipeline;
      }
      return pipeline;
    };
    const draws: number[][] = [], textures: GPUBindGroup[] = [], encode = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = descriptor => {
      const encoder = encode(descriptor), begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = descriptor => {
        const pass = begin(descriptor), setPipeline = pass.setPipeline.bind(pass);
        const bind = pass.setBindGroup.bind(pass);
        let bound: GPUBindGroup | null | undefined;
        pass.setBindGroup = (index, group) => {
          if (index === 1) bound = group;
          bind(index, group);
        };
        let current: GPURenderPipeline | undefined;
        pass.setPipeline = pipeline => {
          current = pipeline;
          setPipeline(pipeline);
        };
        pass.draw = (vertices, instances = 1, firstVertex = 0, firstInstance = 0) => {
          assert.equal(current, groupPipeline);
          assert.ok(bound);
          textures.push(bound);
          draws.push([vertices, instances, firstVertex, firstInstance]);
        };
        return pass;
      };
      return encoder;
    };
    const scene = engine.createScene({ spriteCapacity: 3 }) as DrawScene, root = addRenderGroup(scene);
    const texture = engine.createTexture({ width: 4, height: 4 }), atlas = engine.createTexture({ width: 8, height: 4 });
    const first = root.addSprite({ texture }), middle = root.addSprite({ texture, x: 4 });
    root.addSprite({ texture: atlas, x: 8, region: { x: 2, y: 1, width: 4, height: 1 } });
    const uv = (i: number) => Array.from(scene.upload.subarray(i * QUAD_FLOATS + 6, i * QUAD_FLOATS + 10));
    await scene.ready;
    assert.ok(groupPipeline);
    for (const angle of [0, Math.PI / 2]) {
      root.rotation = angle;
      engine.render(scene, camera);
      assert.deepEqual(draws.splice(0), [[4, 2, 0, 0], [4, 1, 0, 2]]);
      assert.deepEqual(uv(2), [0.25, 0.25, 0.5, 0.25]);
      assert.equal(engine.stats.instanceUploadBytes, angle ? 0 : 3 * QUAD_BYTES);
    }
    // AAB → ABB moves the second draw's first instance. Reusing the first slot then reverses the bindings.
    const [plain, sheet] = textures.splice(0);
    assert.notEqual(plain, sheet);
    middle.texture = atlas;
    engine.render(scene, camera);
    assert.deepEqual(draws.splice(0), [[4, 1, 0, 0], [4, 2, 0, 1]]);
    assert.equal(textures[0], plain);
    assert.equal(textures[1], sheet);
    assert.deepEqual(uv(1), [0, 0, 1, 1]);
    first.remove();
    root.addSprite({ texture });
    engine.render(scene, camera);
    assert.deepEqual(draws, [[4, 2, 0, 0], [4, 1, 0, 2]]);
    assert.deepEqual(uv(1), [0.25, 0.25, 0.5, 0.25]);
    assert.deepEqual(uv(2), [0, 0, 1, 1]);
    assert.equal(textures[2], sheet);
    assert.equal(textures[3], plain);
  } finally { engine.destroy(); fake.restore(); }
  assert.equal(fake.live.size, 0);
  assert.deepEqual(fake.misuse, []);
});

test('a pointer sees the moved child even before a second render', async () => {
  const { canvas } = new FakeCanvas(createFakeGl().gl, 128, 96);
  const target = new EventTarget();
  Object.assign(canvas, {
    addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 128, height: 96 }),
  });
  const engine = await createEngine2D(canvas, { backend: 'webgl2' });
  try {
    engine.resize(128, 96);
    const scene = engine.createScene({ picking: true }), root = addRenderGroup(scene), camera = engine.createCamera();
    const sprite = root.addGroup().addSprite({ texture: engine.createTexture({ width: 4, height: 4 }) });
    await scene.ready;
    engine.render(scene, camera);
    let hit = false;
    const events = await listen(canvas, engine, scene, camera, e => { if (e.type === 'down') hit = e.hit === sprite; }, { capture: false });
    root.x = 10;
    target.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerId: 1, pointerType: 'mouse', clientX: 75, clientY: 49 }));
    assert.ok(hit);
    events.destroy();
  } finally { engine.destroy(); }
});

test('failed optional compilation leaves ordinary movement and picking usable', async () => {
  const options = { compileError: undefined as string | undefined };
  const gl = createFakeGl(options);
  const engine = await createEngine2D(new FakeCanvas(gl.gl, 128, 96).canvas, { backend: 'webgl2' });
  try {
    engine.resize(128, 96);
    const scene = engine.createScene({ picking: true }), camera = engine.createCamera();
    options.compileError = 'optional group compile failure';
    const root = addRenderGroup(scene);
    const sprite = root.addSprite({ texture: engine.createTexture({ width: 4, height: 4 }) });
    await scene.ready;
    engine.render(scene, camera);
    root.x = 10;
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, QUAD_BYTES);
    assert.equal(scene.pick(11, 1), sprite);
  } finally { engine.destroy(); }
  assert.equal(gl.live.size, 0);
});

test('moving the root of 10,000 sprites allocates nothing during preparation', async () => {
  const outputs = await checkAllocationProbe(new URL('./render-group-alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.match(output, /"sampledBytes":0,/);
});

for (const mode of ['direct', 'fallback', 'transparent'] as const) {
  test('render group GL ' + mode + ' keeps the correct presentation path through resize', async () => {
    const fake = createFakeGl(), { gl } = fake;
    const ext = Object.assign(gl, {
      drawingBufferFormat: gl.RGBA8 as GLenum,
      getContextAttributes: () => ({ alpha: mode !== 'fallback', antialias: false, premultipliedAlpha: true }),
      drawingBufferStorage(format: GLenum) { ext.drawingBufferFormat = format; },
    });
    const transparent = mode === 'transparent', direct = mode === 'direct';
    const canvas = new FakeCanvas(gl, 128, 96).canvas;
    const engine = await createEngine2D(canvas, { backend: 'webgl2', transparent });
    try {
      const scene = engine.createScene({ spriteCapacity: 1, clearColor: [0, 0, 0, transparent ? 0 : 1] }) as DrawScene;
      const group = addRenderGroup(scene), camera = engine.createCamera();
      group.addSprite({ texture: engine.createTexture({ width: 4, height: 4 }), alpha: 0.5 });
      await scene.ready;
      for (const width of [128, 144]) {
        engine.resize(width, 96, 1);
        engine.render(scene, camera);
        group.x += 2;
        engine.render(scene, camera);
        assert.equal(Boolean(scene.packed), !transparent);
        assert.equal(engine.stats.instanceUploadBytes, transparent ? QUAD_BYTES : 0);
        assert.equal(engine.stats.passCount, direct ? 1 : 2);
        assert.equal(engine.stats.targetBytes, direct ? 0 : width * 96 * 4);
        assert.equal(ext.drawingBufferFormat, direct ? gl.SRGB8_ALPHA8 : gl.RGBA8);
      }
    } finally { engine.destroy(); }
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  });
}
