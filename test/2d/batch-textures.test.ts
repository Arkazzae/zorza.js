// Batching across textures (SceneOptions2D.batchTextures): adjacent sprites and lines on up to 16 textures share one
// draw on WebGPU and WebGL 2 alike, each quad reading its texture by the slot in its item word; blend modes, colour
// maps, hooks and shape batches still break batches as they do in a stock scene, a batch of one texture draws as a
// stock batch does, and steady frames make nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createColorMap, createEngine2D, createShapes, type Engine2D, type EngineOptions2D, type Sprite2D, type Texture2D } from '../../src/2d/index.ts';
import { QUAD_BYTES, type DrawScene } from '../../src/2d/scene.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from '../render/fakes.ts';
import { height, sprites, spriteHeight, spriteWidth, texturePixels, width } from '../../bench/render2d/pixi-compare/fixture.ts';

type Rig = { engine: Engine2D; gpu: FakeWebGpu | null; gl: FakeGl | null };

async function onBackend<T>(backend: 'webgpu' | 'webgl2', run: (rig: Rig) => Promise<T>, options: EngineOptions2D = {}): Promise<T> {
  const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
  const gl = gpu ? null : createFakeGl();
  const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas;
  const engine = await createEngine2D(canvas, { backend, ...options });
  try {
    return await run({ engine, gpu, gl });
  } finally {
    engine.destroy();
    gpu?.restore();
  }
}

const backends = ['webgpu', 'webgl2'] as const;

function textures(engine: Engine2D, count: number): Texture2D[] {
  return Array.from({ length: count }, (_, i) => engine.createTexture({ width: 1, height: 1, data: new Uint8Array([i, 0, 0, 255]) }));
}

/** The slot words of the quads the scene drew last. */
function slots(scene: object): number[] {
  const drawn = scene as DrawScene;
  return Array.from(drawn.features!.items.subarray(0, drawn.visible));
}

test('2D batchTextures: sprites cycling 16 textures draw in one call, and a 17th texture opens the next, on both backends', async () => {
  for (const backend of backends) {
    await onBackend(backend, async ({ engine, gpu }) => {
      const camera = engine.createCamera({ x: 32, y: 24 });
      const sixteen = textures(engine, 17);
      const stock = engine.createScene({ spriteCapacity: 64 });
      const batched = engine.createScene({ spriteCapacity: 64, batchTextures: true });
      for (let i = 0; i < 64; i++) {
        stock.addSprite({ texture: sixteen[i % 16], x: 8, y: 8, width: 4, height: 4 });
        batched.addSprite({ texture: sixteen[i % 16], x: 8, y: 8, width: 4, height: 4 });
      }
      await Promise.all([stock.ready, batched.ready]);
      engine.render(stock, camera);
      assert.equal(engine.stats.drawCalls, 64, `${backend}: a stock scene draws each change of texture`);
      engine.render(batched, camera);
      assert.equal(engine.stats.drawCalls, 1, `${backend}: 16 textures share one draw`);
      assert.equal(engine.stats.visibleItems, 64);
      assert.deepEqual(slots(batched), Array.from({ length: 64 }, (_, i) => i % 16));
      assert.equal(engine.stats.instanceUploadBytes, 64 * (QUAD_BYTES + 4), `${backend}: the slot words are the only extra upload`);

      const seventeen = engine.createScene({ spriteCapacity: 34, batchTextures: true });
      for (let i = 0; i < 34; i++) seventeen.addSprite({ texture: sixteen[i % 17], x: 8, y: 8, width: 4, height: 4 });
      engine.render(seventeen, camera);
      assert.equal(engine.stats.drawCalls, 3, `${backend}: the 17th texture opens the next batch`);
      assert.deepEqual(slots(seventeen), [...Array.from({ length: 16 }, (_, i) => i), 0, ...Array.from({ length: 15 }, (_, i) => i + 1), 0, 1]);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.deepEqual(gpu?.misuse ?? [], []);
    });
  }
});

test('2D batchTextures: pose updates reuse uploaded slots until culling changes the visible sequence', async () => {
  for (const backend of backends) {
    await onBackend(backend, async ({ engine, gpu, gl }) => {
      engine.resize(64, 48);
      const camera = engine.createCamera({ x: 32, y: 24 });
      const [a, b] = textures(engine, 2);
      const scene = engine.createScene({ spriteCapacity: 4, batchTextures: true });
      const sprites = [a, b, a, b].map((texture, i) =>
        scene.addSprite({ texture, x: 8 + i * 10, y: 8, width: 4, height: 4 }));
      await scene.ready;
      const features = (scene as unknown as DrawScene).features!;
      // Reconstruct the slot words retained by the GPU independently of the scene's CPU table.
      const resident = new Uint32Array(4);
      let bytes = 0;
      const queue = gpu?.device()!.queue;
      if (queue) {
        const write = queue.writeBuffer.bind(queue);
        queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer, source = 0, size?: number) => {
          if (buffer === features.itemBuffer) {
            resident.set(new Uint32Array(data, source, size! / 4), offset / 4);
            bytes += size!;
          }
          write(buffer, offset, data, source, size);
        }) as GPUQueue['writeBuffer'];
      }
      function draw(expected: number[], gather: boolean, shift = false): void {
        bytes = 0;
        if (gl) gl.calls.length = 0;
        engine.render(scene, camera);
        if (gl) for (const call of gl.named('bufferSubData')) {
          if (call[3] !== features.items) continue;
          const source = Number(call[4]), count = Number(call[5]);
          resident.set(features.items.subarray(source, source + count), Number(call[2]) / 4);
          bytes += count * 4;
        }
        assert.equal(engine.stats.drawCalls, 1, backend);
        assert.equal(engine.stats.visibleItems, expected.length, backend);
        assert.deepEqual(slots(scene), expected, backend);
        assert.deepEqual(Array.from(resident.subarray(0, expected.length)), expected, backend);
        assert.equal(bytes, gather ? expected.length * 4 : 0, backend);
        assert.equal(engine.stats.instanceUploadBytes, shift ? 0 : expected.length * QUAD_BYTES + bytes, backend);
        if (shift) {
          assert.equal(gl!.named('bufferSubData').length, 0);
          assert.deepEqual(gl!.named('uniform2f').map(call => call.slice(2)), [[1, 0]]);
        }
      }
      draw([0, 1, 0, 1], true);
      for (const sprite of sprites) sprite.x++;
      draw([0, 1, 0, 1], false, backend === 'webgl2');
      sprites[1].x = 100; // A B A B becomes A A B. The old prefix would sample the wrong textures.
      draw([0, 0, 1], true);
      sprites[1].x = 18;
      draw([0, 1, 0, 1], true);
      sprites[2].y++;
      draw([0, 1, 0, 1], false);
    });
  }
});

test('WebGL batch shifts use resident origins across scenes, sparse edits, rotations and view changes', async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const fake = gl!, camera = engine.createCamera({ x: 32, y: 24 });
    const [a, b] = textures(engine, 2);
    const make = () => {
      const scene = engine.createScene({ batchTextures: true, spriteCapacity: 3, picking: true });
      const sprites = [a, b, a].map((texture, i) => scene.addSprite({ texture, x: 8 + 8 * i, y: 8, width: 4, height: 4 }));
      return { scene, sprites };
    };
    const { scene, sprites } = make(), second = make();
    await Promise.all([scene.ready, second.scene.ready]);
    const place = (x: number, y: number) => sprites.forEach((s, i) => { s.x = 8 + 8 * i + x; s.y = 8 + y; });
    const render = (offset: number[], uploads: number, target = scene) => {
      fake.calls.length = 0;
      engine.render(target, camera);
      assert.deepEqual(fake.named('uniform2f').map(c => c.slice(2)), offset.length ? [offset] : []);
      assert.equal(engine.stats.instanceUploadBytes, uploads);
      assert.equal(fake.named('bufferSubData').reduce((n, c) => n + 4 * Number(c[5]), 0), uploads);
    };
    render([], 180);
    const uploaded = (scene as unknown as DrawScene).upload;
    place(1.5, -0.5);
    render([1.5, -0.5], 0);
    assert.equal(uploaded[0], 8);
    assert.equal(scene.pick(9.75, 7.75), sprites[0]);
    render([], 0);
    render([0, 0], 180, second.scene);
    render([1.5, -0.5], 0);
    place(-2, 3);
    render([-2, 3], 0);
    place(0, 0);
    render([0, 0], 0);
    place(1, 0);
    render([1, 0], 0);
    sprites[2].x++;
    render([0, 0], 168);
    assert.equal(uploaded[0], 9);
    assert.equal(uploaded[28], 26);
    for (const s of sprites) s.y++;
    render([0, 1], 0);
    sprites[2].rotation = 0.125;
    render([0, 0], 168);
    for (const s of sprites) s.x++;
    render([1, 0], 0);
    sprites[0].scale = 2;
    render([0, 0], 168);
    for (const s of sprites) s.x++;
    render([1, 0], 0);
    sprites[1].flipX = true;
    render([0, 0], 180);
    for (const s of sprites) s.x++;
    render([1, 0], 0);
    camera.setView(33, 24, 1);
    render([0, 0], 180);
    sprites[0].x = 100;
    render([], 120);
    assert.equal(engine.stats.visibleItems, 2);
  });
});

test('WebGL batchTextures allocates nothing for fractional shifts and single-sprite fallback', async () => {
  const outputs = await checkAllocationProbe(new URL('./batch-shift-alloc-probe.ts', import.meta.url));
  for (const output of outputs) assert.match(output, /"sampledBytes":0,/);
});

test('WebGL shifts keep subnormal origins only on an unchanged axis', async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const camera = engine.createCamera({ x: 32, y: 24 }), normal = 2 ** -126;
    const scene = engine.createScene({ batchTextures: true, spriteCapacity: 2 });
    const pair = textures(engine, 2).map((texture, i) => scene.addSprite({ texture, x: 8 + i, y: normal / 2 }));
    await scene.ready;
    engine.render(scene, camera);
    for (const s of pair) s.x++;
    gl!.calls.length = 0;
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, 0);
    assert.deepEqual(gl!.named('uniform2f').map(c => c.slice(2)), [[1, 0]]);
    // Respectively the old origin, displacement and new origin are subnormal.
    for (const y of [normal * 1.5, normal * 2, normal / 2]) {
      for (const s of pair) s.y = y;
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, 2 * QUAD_BYTES);
    }
  });
});

test('WebGL discards the failed upload timer sample before retrying the same frame', async () => {
  const fake = createFakeGl({ extensions: ['EXT_disjoint_timer_query_webgl2'] });
  const gl = fake.gl;
  gl.createQuery = () => ({} as WebGLQuery);
  gl.getQueryParameter = (_, key) => key === gl.QUERY_RESULT_AVAILABLE ? true : 2_000_000;
  const engine = await createEngine2D(new FakeCanvas(gl).canvas, { backend: 'webgl2', timestamps: true });
  try {
    const scene = engine.createScene({ batchTextures: true, spriteCapacity: 2 });
    for (const texture of textures(engine, 2)) scene.addSprite({ texture, x: 8, y: 8 });
    await scene.ready;
    const camera = engine.createCamera({ x: 32, y: 24 });
    const draw = () => engine.render(scene, camera);
    const write = gl.bufferSubData;
    gl.bufferSubData = () => { throw new Error('injected timer failure'); };
    try { assert.throws(draw, /injected timer failure/); }
    finally { gl.bufferSubData = write; }
    assert.equal(fake.named('endQuery').length, 1);
    assert.equal(engine.stats.frame, 0);
    draw();
    assert.equal(engine.stats.gpuSamples, 0);
    assert.equal(engine.stats.gpuPassMs, null);
    assert.equal(engine.stats.gpuSampleFrame, 0);
    draw();
    assert.equal(engine.stats.gpuSamples, 1);
    assert.equal(engine.stats.gpuSampleFrame, 1);
    assert.equal(engine.stats.gpuPassMs, 2);
    assert.equal(fake.named('beginQuery').length, 3);
    assert.equal(fake.named('endQuery').length, 3);
  } finally { engine.destroy(); }
});

for (const text of [false, true]) test('WebGL retries interrupted batch writes before a shift or idle draw, text=' + text, async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const fake = gl!, camera = engine.createCamera({ x: 32, y: 24 });
    const [a, b] = textures(engine, 2);
    const scene = engine.createScene({ batchTextures: true, spriteCapacity: 2 });
    const left = scene.addSprite({ texture: a, x: 8, y: 8 });
    const right = scene.addSprite({ texture: b, x: 16, y: 8 });
    await scene.ready;
    const write = fake.gl.bufferSubData;
    const resident = new Float32Array(28), items = new Uint32Array(2);
    let fail: 'poses' | 'slots' | undefined, bytes = 0;
    Reflect.set(fake.gl, 'bufferSubData', function (_target: number, offset: number, data: Uint32Array | Float32Array,
      first: number, count: number) {
      if (fail === (data instanceof Uint32Array ? 'slots' : 'poses')) {
        fail = undefined;
        throw new Error('injected before write');
      }
      const target = data instanceof Uint32Array ? items : resident;
      target.set(data.subarray(first, first + count), offset / 4);
      bytes += 4 * count;
      Reflect.apply(write, fake.gl, arguments);
    });
    const render = () => engine.render(scene, camera);
    const retry = (x: number, y: number) => {
      fake.calls.length = bytes = 0;
      render();
      assert.equal(bytes, 120);
      assert.equal(engine.stats.instanceUploadBytes, bytes);
      assert.deepEqual([resident[0], resident[14]], [x, y]);
      assert.deepEqual(Array.from(items), [0, 1]);
      assert.deepEqual(fake.named('uniform2f'), []);
      assert.equal(fake.named('drawArraysInstanced').length, 1);
      bytes = 0;
      render();
      assert.equal(bytes, 0, 'only a successful retry may keep the stream');
    };
    try {
      render();
      left.x = 10;
      fail = 'poses';
      assert.throws(render, /injected/);
      assert.equal(resident[0], 8);
      left.x = 11; right.x = 17;
      retry(11, 17);
      left.x = 12;
      fail = 'poses';
      assert.throws(render, /injected/);
      retry(12, 17);
      items.fill(99);
      left.alpha = 0.5;
      fail = 'slots';
      assert.throws(render, /injected/);
      assert.deepEqual(Array.from(items), [99, 99]);
      retry(12, 17);
      left.x++; right.x++;
      fake.calls.length = 0;
      render();
      assert.equal(bytes, 0);
      assert.deepEqual(fake.named('uniform2f').map(c => c.slice(2)), [[1, 0]]);
    } finally { fake.gl.bufferSubData = write; }
  }, { text });
});

test('WebGL rejects irreversible float shifts and mixed batches with a stock tail', async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const fake = gl!, camera = engine.createCamera({ x: 32, y: 24 });
    const set = textures(engine, 17);
    const scene = engine.createScene({ batchTextures: true, spriteCapacity: 17 });
    const pair = [0, 1].map(i => scene.addSprite({ texture: set[i], x: 2 ** -30, y: 2 + i }));
    await scene.ready;
    engine.render(scene, camera);
    fake.calls.length = 0;
    for (const s of pair) s.x = 1;
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, 112);
    assert.equal(fake.named('uniform2f').length, 0, 'a one-way rounded displacement lost the old origin');
    for (let i = 2; i < set.length; i++) pair.push(scene.addSprite({ texture: set[i], x: 1, y: 2 + i }));
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 2);
    fake.calls.length = 0;
    for (const s of pair) s.x++;
    engine.render(scene, camera);
    assert.equal(engine.stats.instanceUploadBytes, 17 * QUAD_BYTES);
    assert.equal(fake.named('uniform2f').length, 0);
    assert.deepEqual(fake.named('drawArraysInstanced').map(c => c[4]), [16, 1]);
  });
});

test('2D batchTextures: blend modes, colour maps and shape batches break batches, and a line joins its neighbours', async () => {
  for (const backend of backends) {
    await onBackend(backend, async ({ engine }) => {
      const camera = engine.createCamera({ x: 32, y: 24 });
      const [a, b, c] = textures(engine, 3);
      const map = engine.createTexture({ width: 1, height: 1, format: 'r8', data: new Uint8Array(1) });
      const palette = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) });
      const circles = createShapes({ capacity: 1, layer: 2 });
      const scene = engine.createScene({
        spriteCapacity: 16, lineCapacity: 2, batchTextures: true, blendModes: ['alpha', 'add'], colorMaps: ['r8'],
        shapes: [circles],
      });
      const sprite = (texture: Texture2D, layer = 0, blend?: 'add'): void =>
        void scene.addSprite({ texture, x: 8, y: 8, width: 4, height: 4, layer, blend });
      sprite(a); sprite(b); scene.addLine({ x0: 0, y0: 0, x1: 4, y1: 0 }); sprite(c);
      sprite(a, 1, 'add'); sprite(b, 1, 'add');
      sprite(c, 1);
      scene.addSprite({ texture: map, colorMap: createColorMap({ mode: 'index', palette }), x: 8, y: 8, width: 4, height: 4, layer: 1 });
      sprite(a, 1);
      sprite(b, 3); sprite(c, 3);
      circles.circle(8, 8, 2);
      await scene.ready;
      engine.render(scene, camera);
      // [a b line c] [a b add] [c] [map] [a] [shapes] [b c]
      assert.equal(engine.stats.drawCalls, 7, backend);
      assert.deepEqual(slots(scene), [0, 1, 2, 3, 0, 1, 0, 0, 0, 0, 1], backend);
      assert.deepEqual(Array.from((scene as unknown as DrawScene).features!.slotCounts.subarray(0, 7)), [4, 2, 1, 1, 1, 0, 2], backend);
    });
  }
});

test('2D batchTextures: a scene on one texture draws as a stock scene does', async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const camera = engine.createCamera({ x: 32, y: 24 });
    const [a] = textures(engine, 1);
    const scene = engine.createScene({ spriteCapacity: 4, batchTextures: true });
    for (let i = 0; i < 4; i++) scene.addSprite({ texture: a, x: 8, y: 8, width: 4, height: 4 });
    await scene.ready;
    gl!.calls.length = 0;
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 1);
    assert.deepEqual(gl!.named('vertexAttribIPointer'), [], 'no slot words are read');
    assert.deepEqual(gl!.named('drawArraysInstanced').map(call => call[4]), [4]);
  });
  await onBackend('webgpu', async ({ engine, gpu }) => {
    const camera = engine.createCamera({ x: 32, y: 24 });
    const [a] = textures(engine, 1);
    const scene = engine.createScene({ spriteCapacity: 4, batchTextures: true });
    for (let i = 0; i < 4; i++) scene.addSprite({ texture: a, x: 8, y: 8, width: 4, height: 4 });
    await scene.ready;
    const groups = gpu!.created.bindGroup ?? 0;
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 1);
    assert.equal((gpu!.created.bindGroup ?? 0) - groups, 0, 'the texture\'s own bind group, not a batch group');
  });
});

test('2D batchTextures on WebGL 2: a batch binds 16 units, its spares to its first texture, and reads slots from its first quad', async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const fake = gl!, context = fake.gl;
    const camera = engine.createCamera({ x: 32, y: 24 });
    fake.calls.length = 0;
    const set = textures(engine, 3);
    const handles = fake.named('createTexture').map(call => call[1]);
    const scene = engine.createScene({ spriteCapacity: 8, batchTextures: true, blendModes: ['alpha', 'add'] });
    for (const [i, texture] of [set[0], set[1], set[2], set[0]].entries()) scene.addSprite({ texture, x: 8, y: 8, width: 4, height: 4, blend: i === 3 ? 'add' : undefined });
    scene.addSprite({ texture: set[1], x: 8, y: 8, width: 4, height: 4, blend: 'add' });
    await scene.ready;
    fake.calls.length = 0;
    engine.render(scene, camera);
    assert.deepEqual(fake.named('drawArraysInstanced').map(call => call[4]), [3, 2]);
    assert.deepEqual(fake.named('vertexAttribIPointer').map(call => [call[1], call[2], call[3], call[4], call[5]]),
      [[5, 1, context.UNSIGNED_INT, 4, 0], [5, 1, context.UNSIGNED_INT, 4, 12]]);
    const units = fake.named('activeTexture').map(call => (call[1] as number) - context.TEXTURE0);
    assert.deepEqual(units.slice(0, 16), Array.from({ length: 16 }, (_, i) => 15 - i));
    const bound = fake.named('bindTexture').slice(0, 16).map(call => call[2]).reverse();
    assert.equal(handles.length, 3);
    assert.deepEqual(bound.slice(0, 3), handles);
    assert.ok(bound.slice(3).every(h => h === handles[0]), 'spare units bind the first texture');
    const words = fake.named('bufferSubData').find(call => call[3] instanceof Uint32Array)!;
    assert.deepEqual(Array.from((words[3] as Uint32Array).subarray(0, 5)), [0, 1, 2, 0, 1]);
    assert.equal(engine.stats.lateCompiles, 0);
  });
});

test('2D batchTextures on WebGPU: batch bind groups are made once and reused while the views stay the same', async () => {
  await onBackend('webgpu', async ({ engine, gpu }) => {
    const camera = engine.createCamera({ x: 32, y: 24 });
    const set = textures(engine, 8);
    const scene = engine.createScene({ spriteCapacity: 64, batchTextures: true });
    const sprites: Sprite2D[] = [];
    for (let i = 0; i < 64; i++) sprites.push(scene.addSprite({ texture: set[i % 8], x: 8, y: 8, width: 4, height: 4 }));
    await scene.ready;
    engine.render(scene, camera);
    const groups = gpu!.created.bindGroup ?? 0;
    for (let frame = 0; frame < 4; frame++) {
      const s = sprites[frame];
      s.x = 8 + frame; s.y = 8; s.rotation = 0;
      engine.render(scene, camera);
      assert.equal(engine.stats.drawCalls, 1);
    }
    assert.equal(gpu!.created.bindGroup ?? 0, groups, 'moving sprites makes no bind group');
    assert.deepEqual(gpu!.misuse, []);
  });
});

test('2D batchTextures: a batched scene waits once for its pipelines, the same on both backends', async () => {
  const seen: string[][] = [];
  for (const backend of backends) {
    seen.push(await onBackend(backend, async ({ engine }) => {
      const camera = engine.createCamera();
      const lines: string[] = [];
      for (const declared of [{}, { batchTextures: true }, { batchTextures: true }, { batchTextures: true, emission: true }, { emission: true }]) {
        const scene = engine.createScene(declared);
        let now = 'renders at once';
        try {
          engine.render(scene, camera);
        } catch (error) {
          assert.match(String(error), /still compiling; await scene.ready/);
          now = 'waits';
        }
        await scene.ready;
        engine.render(scene, camera);
        lines.push(`${JSON.stringify(declared)}: ${now}`);
      }
      assert.equal(engine.stats.lateCompiles, 0, backend);
      return lines;
    }));
  }
  assert.deepEqual(seen[1], seen[0]);
  assert.deepEqual(seen[0].map(line => line.endsWith('waits')), [false, true, false, true, false],
    'a batched scene compiles the stock variants of what it declares too: a stock scene after it is ready at once');
});

test('2D batchTextures: the option must be a boolean', async () => {
  await onBackend('webgl2', async ({ engine }) => {
    assert.throws(() => engine.createScene({ batchTextures: 'yes' as unknown as boolean }), /batchTextures must be a boolean/);
  });
});

test('2D batchTextures keeps every live WebGPU batch warm past 32 distinct bindings', async () => {
  await onBackend('webgpu', async ({ engine, gpu }) => {
    const camera = engine.createCamera({ x: 32, y: 24 });
    const set = textures(engine, 35);
    const scene = engine.createScene({ spriteCapacity: 560, batchTextures: true });
    for (let i = 0; i < 560; i++) scene.addSprite({ texture: set[i % 35], x: 1, y: 1 });
    await scene.ready;
    engine.render(scene, camera);
    assert.equal(engine.stats.drawCalls, 35);
    const groups = gpu!.created.bindGroup;
    engine.render(scene, camera);
    assert.equal(gpu!.created.bindGroup, groups);
  });
});

test('WebGL 2 keeps the shared textures of consecutive full batches and restores texture zero', async () => {
  await onBackend('webgl2', async ({ engine, gl }) => {
    const fake = gl!, camera = engine.createCamera({ x: 32, y: 24 });
    fake.calls.length = 0;
    const set = textures(engine, 17), handles = fake.named('createTexture').map(c => c[1]);
    let offset = 0;
    for (const n of [270, 34, 33, 16]) {
      const scene = engine.createScene({ spriteCapacity: n, batchTextures: true });
      for (let i = 0; i < n; i++) scene.addSprite({ texture: set[i % 17], x: 8, y: 8 });
      await scene.ready;
      for (let frame = 0; frame < 2; frame++) {
        fake.calls.length = 0;
        engine.render(scene, camera);
        const bound: unknown[] = [];
        let active = 0, first = 0, binds = 0, switches = 0, drawing = false;
        // Match every sampled slot to its original texture, including a partial final batch and a stock tail.
        for (const c of fake.calls) {
          if (c[0] === 'drawArrays') break; // presentation
          if (c[0] === 'bindVertexArray' && c[1]) drawing = true;
          if (c[0] === 'uniform1ui') offset = c[2] as number;
          if (!drawing) continue;
          if (c[0] === 'activeTexture') { active = (c[1] as number) - fake.gl.TEXTURE0; switches++; }
          if (c[0] === 'bindTexture') { bound[active] = c[2]; binds++; }
          if (c[0] !== 'drawArraysInstanced') continue;
          const count = c[4] as number;
          assert.equal(active, 0);
          assert.equal(count, Math.min(16, n - first));
          for (let k = 0; k < (count === 1 ? 1 : 16); k++) {
            const unit = count === 1 ? 0 : (k + offset) & 15;
            assert.ok(bound[unit] === handles[(first + (k < count ? k : 0)) % 17], 'slot ' + k + ' at ' + first);
          }
          first += count;
          if (first === n) break; // The following bind presents the frame on the canvas.
        }
        assert.equal(first, n);
        assert.equal(engine.stats.drawCalls, Math.ceil(n / 16));
        if (n === 270) {
          assert.equal(binds, 34, '16 initial, 15 replacements, 3 including spares in the last draw');
          assert.ok(switches <= 49);
        }
        if (n === 16) assert.equal(binds, 16);
      }
      scene.destroy();
    }
  });
});

test('WebGL 2 rebinds all sampled units and reuses only private batch state across moving frames', async () => {
  const fake = createFakeGl({ maxTextureImageUnits: 32 }), gl = fake.gl;
  const engine = await createEngine2D(new FakeCanvas(gl, width, height).canvas, { backend: 'webgl2', text: true });
  try {
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    fake.calls.length = 0;
    const set = Array.from({ length: 33 }, (_, i) => engine.createTexture({ width: 2, height: 2, data: texturePixels(i % 17) }));
    const handles = fake.named('createTexture').map(c => c[1]);
    function panel(n: number) {
      const items = sprites(n);
      const scene = engine.createScene({ spriteCapacity: items.length, lineCapacity: 0, batchTextures: true, picking: true });
      const drawn = items.map(({ texture, x, y }) => scene.addSprite({ texture: set[texture], x, y, width: spriteWidth, height: spriteHeight }));
      return { scene, drawn, items };
    }
    const a = panel(16), b = panel(17), many = panel(33);
    await Promise.all([a.scene.ready, b.scene.ready, many.scene.ready]);
    function draw(row: typeof a, count: number, setup: boolean, remap: boolean, replacement = false) {
      fake.calls.length = 0;
      engine.render(row.scene, camera);
      const calls = fake.calls.slice(0, fake.calls.findIndex(c => c[0] === 'drawArraysInstanced'));
      const units = calls.filter(c => c[0] === 'activeTexture').map(c => Number(c[1]) - gl.TEXTURE0);
      assert.deepEqual(units, Array.from({ length: count }, (_, i) => count - 1 - i));
      const expected = handles.slice(0, count);
      if (replacement) expected[5] = handles[22];
      assert.deepEqual(calls.filter(c => c[0] === 'bindTexture').map(c => c[2]).reverse(), expected);
      assert.equal(fake.named('vertexAttribPointer').length, setup ? 4 : 0);
      assert.equal(fake.named('vertexAttribIPointer').length, setup ? 1 : 0);
      assert.equal(fake.named('uniform1iv').length, remap ? 1 : 0);
      if (remap) assert.deepEqual(Array.from(fake.named('uniform1iv')[0][2] as Int32Array),
        Array.from({ length: 32 }, (_, i) => i < count ? i : 0));
      assert.equal(engine.stats.drawCalls, 1);
    }
    for (const row of [a, b]) {
      const n = row === a ? 16 : 17;
      draw(row, n, true, true);
      draw(row, n, false, false);
      for (let i = 0; i < row.items.length; i++) {
        row.drawn[i].x = row.items[i].x + 1;
        row.drawn[i].y = row.items[i].y;
      }
      draw(row, n, false, false);
      assert.equal(engine.stats.instanceUploadBytes, 0);
      assert.equal(fake.named('bufferSubData').length, 0);
      assert.deepEqual(fake.named('uniform2f').map(call => call.slice(2)), [[1, 0]]);
      // A single independent edit must leave the shared offset path even when the VAO is reused.
      row.drawn[0].x++;
      draw(row, n, false, false);
      assert.equal(engine.stats.instanceUploadBytes, 270 * QUAD_BYTES);
      assert.deepEqual(fake.named('uniform2f').map(call => call.slice(2)), [[0, 0]]);
    }
    fake.calls.length = 0;
    engine.render(many.scene, camera);
    assert.equal(engine.stats.drawCalls, Math.ceil(270 / 32));
    assert.deepEqual(Array.from(fake.named('uniform1iv')[0][2] as Int32Array), Array.from({ length: 32 }, (_, i) => i));
    draw(a, 16, true, true);
    for (let i = 5; i < a.drawn.length; i += 16) a.drawn[i].texture = set[22];
    draw(a, 16, false, false, true);
    engine.writeTexture(set[22], texturePixels(0));
    draw(a, 16, false, false, true);
  } finally { engine.destroy(); }
});

test('WebGL 2 selects the fragment sampler limit per engine and preserves slot order at both boundaries', async () => {
  const narrow = createFakeGl({ maxTextureImageUnits: 24 }), wide = createFakeGl({ maxTextureImageUnits: 32 });
  const a = await createEngine2D(new FakeCanvas(narrow.gl, 64, 48).canvas, { backend: 'webgl2' });
  const b = await createEngine2D(new FakeCanvas(wide.gl, 64, 48).canvas, { backend: 'webgl2' });
  try {
    for (const [engine, limit] of [[a, 16], [b, 32], [a, 16], [b, 32]] as const) {
      const scene = engine.createScene({ batchTextures: true, spriteCapacity: 66 });
      const set = textures(engine, 33);
      for (let i = 0; i < 66; i++) scene.addSprite({ texture: set[i % 33], x: 1, y: 1 });
      await scene.ready;
      engine.render(scene, engine.createCamera({ x: 32, y: 24 }));
      assert.equal(engine.stats.drawCalls, Math.ceil(66 / limit));
      assert.deepEqual(slots(scene), Array.from({ length: 66 }, (_, i) => i % limit));
      scene.destroy();
    }
  } finally { a.destroy(); b.destroy(); }
});

test('WebGL 2 below the 16 units it promises batches what the context takes, by units and declared samplers', async () => {
  for (const [units, limit] of [[13, 8], [8, 8], [7, 4], [16, 16], [31, 16]] as const) {
    const fake = createFakeGl({ maxTextureImageUnits: units }), reports: string[] = [];
    const engine = await createEngine2D(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', text: true, onError: m => { reports.push(m); } });
    try {
      const scene = engine.createScene({ batchTextures: true, blendModes: ['alpha', 'add'], emission: true, spriteCapacity: 66 });
      const set = textures(engine, 33);
      for (let i = 0; i < 66; i++) scene.addSprite({ texture: set[i % 33], x: 1, y: 1 });
      await scene.ready;
      const sources = fake.named('shaderSource').map(c => c[2] as string);
      fake.calls.length = 0;
      engine.render(scene, engine.createCamera({ x: 32, y: 24 }));
      assert.equal(engine.stats.drawCalls, Math.ceil(66 / limit), `${units} units`);
      assert.deepEqual(slots(scene), Array.from({ length: 66 }, (_, i) => i % limit));
      assert.equal(Math.max(...fake.named('activeTexture').map(c => Number(c[1]) - fake.gl.TEXTURE0)), limit - 1);
      for (const [, , order] of fake.named('uniform1iv')) assert.equal((order as Int32Array).length, limit);
      // The array a batch's program declares is the size of its batch: every text's samplers fit the units there are.
      const arrays = sources.map(text => Number(/uniform highp sampler2D sources\[(\d+)\];/.exec(text)?.[1] ?? 0));
      assert.equal(Math.max(...arrays), limit);
    } finally { engine.destroy(); }
    assert.deepEqual(reports, []);
  }
});
