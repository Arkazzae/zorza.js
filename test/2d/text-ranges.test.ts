import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D } from '../../src/2d/index.ts';
import { QUAD_BYTES, type DrawScene } from '../../src/2d/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

type Write = [targetOffset: number, sourceOffset: number, bytes: number];

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`2D ${backend} bitmap edits keep resident texture slots until a glyph changes page`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const fake = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(fake!.gl, 64, 48).canvas;
    const engine = await createEngine2D(canvas, { backend, text: true });
    try {
      engine.resize(64, 48);
      const camera = engine.createCamera({ x: 32, y: 24 });
      const pages = [0, 1].map(() => engine.createTexture({ width: 2, height: 1 }));
      const chars = [65, 66, 67, 68].map((id, i) =>
        ({ id, page: i >> 1, x: i % 2, y: 0, width: 1, height: 1, xadvance: 1, xoffset: 0, yoffset: 0 }));
      const font = engine.createFont({ kind: 'bitmap', size: 1, lineHeight: 1, base: 1, pages, chars });
      const scene = engine.createScene({ textCapacity: 1, glyphCapacity: 3, batchTextures: true });
      const label = scene.addText({ font, text: 'AAA', x: 4, y: 4 });
      await scene.ready;
      const features = (scene as unknown as DrawScene).features!;
      const resident = new Uint32Array(3);
      const queue = gpu?.device()!.queue;
      if (queue) {
        const write = queue.writeBuffer.bind(queue);
        queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer, source = 0, size?: number) => {
          if (buffer === features.itemBuffer) resident.set(new Uint32Array(data, source, size! / 4), offset / 4);
          write(buffer, offset, data, source, size);
        }) as GPUQueue['writeBuffer'];
      }
      function draw(text: string, bytes: number, slot: number): void {
        label.text = text;
        if (fake) fake.calls.length = 0;
        engine.render(scene, camera);
        if (fake) for (const [, , target, data, first, count] of fake.named('bufferSubData')) {
          if (data === features.items) resident.set(features.items.subarray(Number(first), Number(first) + Number(count)), Number(target) / 4);
        }
        assert.deepEqual([...resident], [0, slot, 0], text);
        assert.equal(engine.stats.instanceUploadBytes, bytes, text);
        assert.equal(engine.stats.drawCalls, 1);
      }
      draw('AAA', 3 * (QUAD_BYTES + 4), 0);
      draw('ABA', fake ? 16 : QUAD_BYTES, 0);
      draw('ADA', QUAD_BYTES + 4, 1);
      draw('ACA', fake ? 4 : QUAD_BYTES, 1);
      draw('AAA', QUAD_BYTES + 4, 0);
      draw('AAA', 0, 0);
      if (queue) {
        const write = queue.writeBuffer;
        const quads = (scene as unknown as DrawScene).buffer;
        for (const failAt of [features.itemBuffer, quads, 'camera']) {
          for (const next of ['ACA', 'ADA']) {
            queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer, source = 0, size?: number) => {
              if (failAt === 'camera' || buffer === failAt) throw new Error('injected WebGPU write failure');
              write(buffer, offset, data, source, size);
            }) as GPUQueue['writeBuffer'];
            try { assert.throws(() => draw('ADA', QUAD_BYTES + 4, 1), /injected WebGPU/); }
            finally { queue.writeBuffer = write; }
            // Both C and D use page 1. Neither a same-page edit nor an unchanged
            // label can reuse the slots after a partial upload.
            draw(next, 3 * (QUAD_BYTES + 4), 1);
            draw(next, 0, 1);
            draw('AAA', QUAD_BYTES + 4, 0);
          }
        }
      }
    } finally { engine.destroy(); gpu?.restore(); }
  });
}

test('2D WebGL bitmap edits preserve the resident quads across reflow, culling and interrupted writes', async () => {
  const fake = createFakeGl();
  const engine = await createEngine2D(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', text: true });
  try {
    engine.resize(64, 48);
    const camera = engine.createCamera({ x: 32, y: 24 });
    const page = engine.createTexture({ width: 4, height: 2 });
    const chars = [65, 66, 67, 68].map((id, i) => ({
      id, x: i & 1, y: i >> 1, width: i === 3 ? 2 : 1, height: 1, xadvance: i === 3 ? 2 : 1, xoffset: 0, yoffset: 0,
    }));
    const font = engine.createFont({ kind: 'bitmap', size: 1, lineHeight: 1, base: 1, pages: [page], chars });
    const scene = engine.createScene({ textCapacity: 1, glyphCapacity: 3, batchTextures: true });
    const label = scene.addText({ font, text: 'AAA', x: 4, y: 4 });
    await scene.ready;
    const d = scene as unknown as DrawScene;
    const stride = QUAD_BYTES / 4;
    const resident = new Float32Array(stride * 3), rect = new Float32Array(4);
    function draw(text: string): void {
      label.text = text;
      fake.calls.length = 0;
      engine.render(scene, camera);
      let bytes = 0;
      assert.equal(fake.named('bufferData').length, 0, 'all buffers were allocated with the scene');
      for (const [, type, offset, data, first, count] of fake.named('bufferSubData')) {
        if (type === fake.gl.UNIFORM_BUFFER) {
          assert.equal(count, 4);
          assert.equal(data, d.upload);
          assert.equal(offset, 0);
          rect.set(d.upload.subarray(Number(first), Number(first) + 4));
        } else if (data === d.upload) resident.set(d.upload.subarray(Number(first), Number(first) + Number(count)), Number(offset) / 4);
        bytes += 4 * Number(count);
      }
      assert.equal(engine.stats.instanceUploadBytes, bytes, text);
      const end = d.visible * stride;
      const effective = resident.slice(0, end);
      if (fake.named('drawArraysInstanced')[0]?.[1] === fake.gl.TRIANGLE_STRIP) {
        const index = Number(fake.named('uniform1i')[0][2]);
        assert.equal(fake.named('bindBufferBase')[0][3], (d.features!.glyph!.buffer as { handle: unknown }).handle);
        effective.set(rect, index * stride + 6);
      }
      assert.deepEqual(effective, d.upload.subarray(0, end), text);
    }
    draw('AAA');
    draw('ABA');
    draw('ACA');
    draw('ACB');
    draw('ACB');
    draw('ADC');
    draw('BAA');
    label.x = 63;
    draw('BAA');
    label.x = 3;
    draw('AAA');
    const write = fake.gl.bufferSubData;
    fake.gl.bufferSubData = (target: number) => {
      assert.equal(target, fake.gl.UNIFORM_BUFFER);
      throw new Error('injected glyph failure');
    };
    try { assert.throws(() => draw('AAC'), /injected glyph/); }
    finally { fake.gl.bufferSubData = write; }
    draw('AAC');
    assert.equal(engine.stats.instanceUploadBytes, 3 * (QUAD_BYTES + 4));
    draw('AAC');
    assert.equal(engine.stats.instanceUploadBytes, 0);
  } finally { engine.destroy(); }
});

test('2D WebGL binds each edited label’s page and block after target, blend and SDR bloom changes', async () => {
  const fake = createFakeGl(), gl = fake.gl;
  const engine = await createEngine2D(new FakeCanvas(gl, 64, 48).canvas, {
    backend: 'webgl2', text: true, renderTargets: true, bloom: { forceSdr: true, strength: 0.3 },
  });
  try {
    assert.equal(engine.bloomMode, 'sdr');
    engine.resize(64, 48);
    const camera = engine.createCamera({ x: 32, y: 24 }), target = engine.createRenderTarget(64, 48);
    const pages = [0, 1].map(() => engine.createTexture({ width: 2, height: 1 }));
    const handles = fake.named('createTexture').slice(-2).map(c => c[1]);
    const chars = [65, 66, 67, 68].map((id, i) =>
      ({ id, page: i >> 1, x: i % 2, y: 0, width: 1, height: 1, xadvance: 1, xoffset: 0, yoffset: 0 }));
    const font = engine.createFont({ kind: 'bitmap', size: 1, lineHeight: 1, base: 1, pages, chars });
    const rows = ['A', 'C'].map(text => {
      const scene = engine.createScene({ textCapacity: 1, glyphCapacity: 1, batchTextures: true, blendModes: ['add'] });
      const group = scene.addGroup();
      group.x = 5; group.y = 4;
      const label = group.addGroup().addText({ font, text, tint: 0x80ccff, alpha: 0.5 });
      return { scene, label };
    });
    await Promise.all(rows.map(row => row.scene.ready));
    function draw(index: number, page: number, words: number, patched: boolean, offscreen = false): void {
      const { scene } = rows[index];
      fake.calls.length = 0;
      engine.render(scene, camera, offscreen ? target : undefined);
      assert.equal(engine.stats.instanceUploadBytes, words * 4);
      const draw = fake.named('drawArraysInstanced')[0];
      assert.equal(draw[1], patched ? gl.TRIANGLE_STRIP : gl.TRIANGLES);
      const setup = fake.calls.slice(0, fake.calls.indexOf(draw));
      assert.equal(setup.findLast(c => c[0] === 'bindTexture')![2], handles[page]);
      assert.equal(Math.sign(Number(setup.findLast(c => c[0] === 'uniform4f')![3])), offscreen ? 1 : -1);
      const block = setup.findLast(c => c[0] === 'bindBufferBase');
      const features = (scene as unknown as DrawScene).features!;
      assert.equal(block?.[3], patched ? (features.glyph!.buffer as { handle: unknown }).handle : undefined);
    }
    draw(0, 0, 15, false);
    draw(1, 1, 15, false);
    rows[0].label.text = 'B'; draw(0, 0, 4, true);
    rows[1].label.text = 'D'; draw(1, 1, 4, true);
    engine.setBloom(0);
    draw(0, 0, 0, true, true);
    draw(1, 1, 0, true);
    rows[0].label.text = 'D'; draw(0, 1, 0, true);
    rows[0].label.blend = 'add'; draw(0, 1, 4, false);
    rows[0].label.blend = 'alpha'; draw(0, 1, 0, false);
    rows[0].label.text = 'C'; draw(0, 1, 4, true);
    engine.setBloom(0.35);
    draw(1, 1, 0, true, true);
    assert.equal(engine.stats.lateCompiles, 0);
  } finally { engine.destroy(); }
  assert.equal(engine.stats.bufferBytes, 0);
  assert.deepEqual(fake.misuse, []);
});

test('a shifted text scene keeps its upload shadow in resident coordinates for the next sparse edit', async () => {
  const fake = createFakeGl();
  const canvas = new FakeCanvas(fake.gl, 64, 48).canvas;
  const engine = await createEngine2D(canvas, { backend: 'webgl2', text: true });
  try {
    engine.resize(64, 48);
    const camera = engine.createCamera({ x: 32, y: 24 });
    const a = engine.createTexture({ width: 1, height: 1 }), b = engine.createTexture({ width: 2, height: 1 });
    const chars = [65, 66].map((id, x) => ({ id, x, y: 0, width: 1, height: 1, xadvance: 1, xoffset: 0, yoffset: 0 }));
    const font = engine.createFont({ kind: 'bitmap', size: 1, lineHeight: 1, base: 1, pages: [b], chars });
    const scene = engine.createScene({ batchTextures: true, textCapacity: 1, glyphCapacity: 2, spriteCapacity: 3 });
    const sprites = [a, b, a].map((texture, i) => scene.addSprite({ texture, x: (i + 1) * 8, y: 4 }));
    await scene.ready;
    const draw = (dx: number | null, bytes: number) => {
      fake.calls.length = 0;
      engine.render(scene, camera);
      assert.deepEqual(fake.named('uniform2f').map(c => c.slice(2)), dx === null ? [] : [[dx, 0]]);
      assert.equal(engine.stats.instanceUploadBytes, bytes);
      const writes = fake.named('bufferSubData');
      assert.equal(writes.reduce((n, c) => n + 4 * Number(c[5]), 0), bytes);
      return writes;
    };
    draw(null, 180);
    for (const s of sprites) s.x += 1.25;
    draw(1.25, 0);
    sprites[0].x = 8; sprites[2].x = 24;
    const middle = draw(0, QUAD_BYTES);
    assert.equal(middle[0][2], QUAD_BYTES);
    for (const s of sprites) s.x -= 0.5;
    draw(-0.5, 0);
    const label = scene.addText({ font, text: 'AA', x: 34, y: 4 });
    draw(0, 300);
    label.text = 'AB';
    const last = draw(null, 4);
    assert.deepEqual(last.map(c => [c[2], c[4], c[5]]), [[4 * QUAD_BYTES + 24, QUAD_BYTES + 6, 1]]);
    for (const s of sprites) s.x++;
    // The label holds still while the sprites move.
    draw(null, 3 * QUAD_BYTES);
  } finally { engine.destroy(); }
});

for (const backend of ['webgl2', 'webgpu'] as const) for (const styled of [false, true]) {
  test(`2D ${backend} ${styled ? 'batched emissive' : 'stock'} label edits preserve the unchanged prefix in GPU storage`, async t => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const fake = gpu ? null : createFakeGl();
    const canvas = gpu?.canvas ?? new FakeCanvas(fake!.gl, 192, 32).canvas;
    const engine = await createEngine2D(canvas, { backend, text: true });
    try {
      engine.resize(192, 32);
      const camera = engine.createCamera({ x: 96, y: 16 });
      const texture = engine.createTexture({ width: 2, height: 1 });
      const chars = [65, 66].map((id, x) => ({ id, x, y: 0, width: 1, height: 1, xadvance: 1, xoffset: 0, yoffset: 0 }));
      const font = engine.createFont({ kind: 'bitmap', size: 1, lineHeight: 1, base: 1, pages: [texture], chars });
      const scene = engine.createScene({ textCapacity: 1, glyphCapacity: 128, batchTextures: styled, emission: styled });
      await scene.ready;
      const prefix = 'A'.repeat(100) + ' ';
      const label = scene.addText({ font, text: prefix + 'AAAAAA' });
      const writes: Write[] = [];
      const queue = gpu?.device()!.queue;
      if (queue) {
        const write = queue.writeBuffer.bind(queue);
        queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer, source = 0, size?: number) => {
          if (buffer.label === '2d instances') writes.push([offset, source, size!]);
          write(buffer, offset, data, source, size);
        }) as GPUQueue['writeBuffer'];
      }
      const draw = (): Write[] => {
        writes.length = 0;
        if (fake) fake.calls.length = 0;
        engine.render(scene, camera);
        if (fake) for (const call of fake.named('bufferSubData')) {
          writes.push([Number(call[2]), 4 * Number(call[4]), 4 * Number(call[5])]);
        }
        assert.equal(engine.stats.instanceUploadBytes, writes.reduce((sum, w) => sum + w[2], 0));
        return writes;
      };
      const expected = (first: number, count: number): Write[] => {
        const range = (stride: number): Write => [first * stride, first * stride, count * stride];
        return styled ? [range(QUAD_BYTES), range(4), range(4)] : [range(QUAD_BYTES)];
      };
      assert.deepEqual(draw(), expected(0, 106));
      t.diagnostic(`initial 106 quads: ${engine.stats.instanceUploadBytes} B`);
      label.text = prefix + 'AAAAAB';
      draw();
      t.diagnostic(`last glyph: ${engine.stats.instanceUploadBytes} B, first write offset ${writes[0]?.[0]} B`);
      assert.deepEqual(writes, expected(105, 1));
      label.text = prefix + 'BBBBBA';
      assert.deepEqual(draw(), expected(100, 6));
      label.text = prefix + 'BBABBA';
      assert.deepEqual(draw(), expected(102, 1));
      label.text = prefix + 'BBABBA';
      assert.deepEqual(draw(), []);
      if (styled) {
        label.emission = 0.5;
        assert.deepEqual(draw(), expected(0, 106), 'an emission-only edit still reaches the GPU');
      }
      label.text = prefix + 'B';
      assert.deepEqual(draw(), [], 'shrinking the draw leaves a matching prefix');
      label.text = prefix + 'BA';
      assert.deepEqual(draw(), expected(101, 1));
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}

test('2D batched sprite motion and bitmap edits match a full gather, including culling and slot reuse', async () => {
  const fake = createFakeGl();
  const engine = await createEngine2D(new FakeCanvas(fake.gl, 192, 32).canvas, { backend: 'webgl2', text: true });
  try {
    engine.resize(192, 32);
    const camera = engine.createCamera({ x: 96, y: 16 });
    const pages = [engine.createTexture({ width: 2, height: 1 }), engine.createTexture({ width: 2, height: 1, filter: 'linear' })];
    const chars = [65, 66, 67, 68].map((id, i) => ({ id, page: i >> 1, x: i % 2, y: 0, width: 1, height: 1, xadvance: 1, xoffset: 0, yoffset: 0 }));
    const font = engine.createFont({ kind: 'bitmap', size: 1, lineHeight: 1, base: 1, pages, chars });
    const scene = engine.createScene({ textCapacity: 3, batchTextures: true, picking: true });
    const late = scene.addSprite({ texture: pages[0], x: 24, y: 4, width: 3, height: 4, layer: 1 });
    scene.addText({ font, text: 'AAA', x: 5, y: 4 });
    const label = scene.addText({ font, text: 'AA', x: 11, y: 4 });
    scene.addText({ font, text: 'CD', x: 16, y: 4 });
    await scene.ready;
    const d = scene as unknown as DrawScene;
    const snapshot = () => ({
      quads: new Uint32Array(d.upload.buffer, 0, d.visible * QUAD_BYTES / 4).slice(),
      slots: d.features!.items.slice(0, d.visible),
      counts: d.features!.slotCounts.slice(0, d.batchCount),
      starts: d.batchStart.slice(0, d.batchCount),
      textures: d.features!.slotTextures.slice(0, d.visible),
    });
    function compare(): number {
      engine.render(scene, camera);
      const bytes = engine.stats.instanceUploadBytes, actual = snapshot();
      d.touch();
      engine.render(scene, camera);
      assert.equal(engine.stats.instanceUploadBytes, 0);
      assert.deepEqual(actual, snapshot());
      return bytes;
    }
    compare();
    label.text = 'AB';
    assert.equal(compare(), 4);
    label.text = 'CD'; compare();
    label.text = 'CC'; compare();
    late.x = 29; late.rotation = 0.1; compare();
    late.x = 35; label.text = 'AB'; compare();
    late.x = 210; compare();
    late.x = 37; compare();
    label.x = 192; compare();
    label.x = 11; compare();
    late.remove();
    scene.addSprite({ texture: pages[1], x: 20, y: 3, width: 4, height: 3, layer: -1 });
    label.text = 'BA'; compare();
  } finally {
    engine.destroy();
  }
});
