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

test('WebGL 2 retries a failed array or program without retaining extra objects', async () => {
  const options = { compileError: undefined as string | undefined };
  const gl = createFakeGl(options);
  const engine = await createEngine2D(new FakeCanvas(gl.gl, 128, 96).canvas, { backend: 'webgl2' });
  const create = gl.gl.createVertexArray;
  try {
    const texture = engine.createTexture({ width: 2, height: 2 });
    const baseline = gl.live.size;
    for (const fail of ['array', 'compile']) {
      const scene = engine.createScene({ spriteCapacity: n });
      if (fail === 'array') gl.gl.createVertexArray = () => null!; // Simulate allocation failure.
      else options.compileError = 'optional block compile failure';
      addMany2D(scene, texture, n);
      await scene.ready;
      scene.destroy();
      assert.equal(gl.live.size, baseline);
      gl.gl.createVertexArray = create;
      options.compileError = undefined;
    }
    const scene = engine.createScene({ spriteCapacity: n });
    const block = addMany2D(scene, texture, n);
    await scene.ready;
    block.changed();
    engine.render(scene, engine.createCamera());
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
  } finally { engine.destroy(); }
  assert.equal(gl.live.size, 0);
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
    assert.equal(scene.packed?.plain, false);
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
    assert.equal(engine.stats.instanceUploadBytes, 2 * n * 12 + 128);
    assert.equal(engine.stats.drawCalls, 1);
    assert.equal(scene.upload[n * 3], 15);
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
    assert.equal(engine.stats.instanceUploadBytes, 2 * n * 12 + 128);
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

  test(backend + ' rounds each packed angle independently of its neighbours', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera();
    const block = addMany2D(scene, engine.createTexture({ width: 4, height: 4 }), n);
    await scene.ready;
    block.poses[2] = 4.5;
    block.poses[5] = -2 * Math.PI;
    for (const angle of [0, 4 * Math.PI + 0.125, 0]) {
      block.poses[8] = angle;
      block.changed();
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
      assert.equal(scene.upload[2], 4.5);
      assert.equal(scene.upload[5], 0);
      assert.equal(scene.upload[8], angle ? 0.125 : 0);
    }
  }));

  test(backend + ' retains committed bounds and poses after buffer transfer', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera();
    const block = addMany2D(scene, engine.createTexture({ width: 4, height: 4 }), n);
    await scene.ready;
    block.poses[0] = 24;
    block.changed();
    structuredClone(undefined, { transfer: [block.poses.buffer] });
    assert.throws(() => block.changed(), /detached/);
    assert.throws(() => block.changed(0, 1), /detached/);
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
    assert.equal(scene.upload[0], 24);
    camera.setView(80, 0);
    engine.render(scene, camera);
    assert.equal(engine.stats.visibleItems, 1);
    assert.equal(scene.upload[0], 24);
  }));

  test(backend + ' keeps narrow quads at large coordinates identical across full and sparse writes', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera();
    const block = addMany2D(scene, engine.createTexture({ width: 1, height: 2 }), n, { anchor: 0.5 });
    await scene.ready;
    for (const [x, y] of [[8388610.25, 0], [0, 16777217], [-8388610.25, -16777217]]) {
      camera.setView(Math.fround(x), Math.fround(y));
      for (let i = 0; i < n; i++) {
        block.poses[i * 3] = x;
        block.poses[i * 3 + 1] = y;
      }
      block.changed();
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
      const quad = scene.upload.slice(0, 6);
      assert.equal(quad[0], Math.fround(x - 0.5));
      assert.equal(quad[1], Math.fround(y - 1));
      assert.equal(quad[2], 1);
      assert.equal(quad[5], 2);
      block.changed(0, 1);
      engine.render(scene, camera);
      assert.deepEqual(scene.upload.slice(0, 6), quad);
    }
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

  test(backend + ' culls a rounded origin at the edge exactly as in a sparse write', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera({ x: 36.3 });
    const block = addMany2D(scene, engine.createTexture({ width: 2, height: 2 }), n);
    await scene.ready;
    block.poses[0] = 100.3;
    block.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.visibleItems, n - 1);
    block.changed(0, 1);
    engine.render(scene, camera);
    assert.equal(engine.stats.visibleItems, n - 1);
  }));

  test(backend + ' rechecks an unchanged packed block when only device pixel ratio changes', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera({ x: 40000 });
    const block = addMany2D(scene, engine.createTexture({ width: 1, height: 1 }), n,
      { x: 40000.005, anchorX: 0.0025 });
    await scene.ready;
    block.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
    engine.resize(128, 96, 2);
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
    assert.equal(scene.upload[0], Math.fround(40000.005 - 0.0025));
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, 0);
  }));

  test(backend + ' rechecks position precision on zoom and backing scale changes', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera({ x: 32768 });
    const block = addMany2D(scene, engine.createTexture({ width: 1, height: 1 }), n,
      { x: 32768.005, anchorX: 0.0025 });
    await scene.ready;
    block.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
    for (const [zoom, dpr] of [[256, 1], [1, 2]]) {
      camera.setView(32768, 0, zoom);
      engine.resize(128, 96, dpr);
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
      assert.equal(scene.upload[0], Math.fround(32768.005 - 0.0025));
      block.changed();
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
      assert.equal(scene.upload[0], Math.fround(32768.005 - 0.0025));
    }
  }));

  test(backend + ' rechecks tint and opacity when a block reuses the tail slots', () => run(async engine => {
    const a = engine.createTexture({ width: 4, height: 4 }), b = engine.createTexture({ width: 4, height: 4 });
    const camera = engine.createCamera();
    for (const style of [{ alpha: 0.5 }, { tint: 0xff0000 }]) {
      const scene = engine.createScene({ spriteCapacity: n * 2 }) as DrawScene;
      const lead = addMany2D(scene, a, n), white = addMany2D(scene, b, n);
      await scene.ready;
      lead.changed();
      white.changed();
      engine.render(scene, camera);
      assert.equal(scene.packed?.plain, true);
      white.remove();
      const replacement = addMany2D(scene, b, n, style);
      replacement.changed();
      engine.render(scene, camera);
      assert.equal(scene.packed?.plain, false);
      assert.equal(engine.stats.instanceUploadBytes, bytes);
      assert.deepEqual([...scene.upload.slice(n * 6 + 36, n * 6 + 40)],
        style.alpha ? [1, 1, 1, 0.5] : [1, 0, 0, 1]);
      scene.destroy();
    }
  }));

  test(backend + ' keeps adjacent blocks on one texture in one draw', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n * 2 });
    const camera = engine.createCamera();
    const texture = engine.createTexture({ width: 2, height: 2 });
    const a = addMany2D(scene, texture, n);
    const b = addMany2D(scene, texture, n, { flipX: true });
    await scene.ready;
    a.changed(); b.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 1);
    assert.equal(engine.stats.instanceUploadBytes, 2 * n * QUAD_BYTES);
    b.remove();
    const small = Array.from({ length: 100 }, () => addMany2D(scene, texture, 1));
    for (const block of small) block.changed();
    a.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 1);
    assert.equal(engine.stats.visibleItems, n + 100);
    for (const block of small.reverse()) block.remove();
    a.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
  }));

  test(backend + ' counts passes when another scene prepared variants before the first block draw', () => run(async engine => {
    const other = engine.createScene({ emission: true });
    await other.ready;
    const scene = engine.createScene({ spriteCapacity: n });
    const block = addMany2D(scene, engine.createTexture({ width: 2, height: 2 }), n);
    await scene.ready;
    block.changed();
    engine.render(scene, engine.createCamera());
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
    assert.equal(engine.stats.passCount, backend === 'webgpu' ? 1 : 2);
  }));

  function rejectBlockPipeline(scene: DrawScene) {
    const base = scene.link!.base;
    let attempts = 0;
    const reject = () => { attempts++; return Promise.reject(new Error('optional pipeline failed')); };
    if ('gpu' in base) {
      const device = base.gpu.device, original = device.createRenderPipelineAsync;
      device.createRenderPipelineAsync = reject;
      return () => { device.createRenderPipelineAsync = original; return attempts; };
    }
    const original = base.compile;
    base.compile = reject;
    return () => { base.compile = original; return attempts; };
  }

  test(backend + ' skips a deferred compile when another scene already drew', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera(), restore = rejectBlockPipeline(scene);
    const block = addMany2D(scene, engine.createTexture({ width: 2, height: 2 }), n);
    engine.render(engine.createScene(), camera);
    await scene.ready;
    assert.equal(restore(), 0);
    block.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
  }));

  test(backend + ' an optional compile failure preserves readiness and the next scene can retry', () => run(async engine => {
    const scene = engine.createScene({ spriteCapacity: n }) as DrawScene;
    const camera = engine.createCamera(), restore = rejectBlockPipeline(scene);
    const texture = engine.createTexture({ width: 2, height: 2 });
    const a = addMany2D(scene, texture, n);
    await scene.ready;
    assert.equal(restore(), backend === 'webgpu' ? 2 : 1);
    const next = engine.createScene({ spriteCapacity: n });
    const b = addMany2D(next, texture, n);
    await next.ready;
    a.changed(); b.changed();
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, n * QUAD_BYTES);
    engine.render(next, camera);
    assert.equal(engine.stats.instanceUploadBytes, bytes / 2);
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
    assert.equal(first.packed?.plain, true);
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
