import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D } from '../../src/2d/index.ts';
import { QUAD_BYTES } from '../../src/2d/scene.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

type Write = [targetOffset: number, sourceOffset: number, bytes: number];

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
      scene.setText(label, prefix + 'AAAAAB');
      draw();
      t.diagnostic(`last glyph: ${engine.stats.instanceUploadBytes} B, first write offset ${writes[0]?.[0]} B`);
      assert.deepEqual(writes, expected(105, 1));
      scene.setText(label, prefix + 'BBBBBA');
      assert.deepEqual(draw(), expected(100, 6));
      scene.setText(label, prefix + 'BBABBA');
      assert.deepEqual(draw(), expected(102, 1));
      scene.setText(label, prefix + 'BBABBA');
      assert.deepEqual(draw(), []);
      if (styled) {
        scene.setEmission(label, 0.5);
        assert.deepEqual(draw(), expected(0, 106), 'an emission-only edit still reaches the GPU');
      }
      scene.setText(label, prefix + 'B');
      assert.deepEqual(draw(), [], 'shrinking the draw leaves a matching prefix');
      scene.setText(label, prefix + 'BA');
      assert.deepEqual(draw(), expected(101, 1));
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}
