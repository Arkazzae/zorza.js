import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, createMeshGrid } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' uploads adjacent grid coordinates together only when both streams changed', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl!.gl, 90, 90).canvas, { backend });
    try {
      const texture = engine.createTexture({ width: 7, height: 9 });
      const mesh = createMeshGrid(texture, 5, 3), camera = engine.createCamera();
      const scene = engine.createScene({ shapes: [mesh] });
      await scene.ready;
      const { positions, uvs } = mesh;
      const size = positions.byteLength;
      assert.equal(size, 5 * 3 * 2 * 4);
      assert.equal(uvs.byteLength, size);
      assert.equal(positions.buffer.byteLength, 2 * size);
      assert.notEqual(positions.buffer, mesh.colors.buffer);
      assert.notEqual(positions.buffer, mesh.indices.buffer);
      assert.equal(positions.buffer, uvs.buffer);
      assert.equal(positions.byteOffset + size, uvs.byteOffset);
      const resident = new Float32Array(2 * positions.length);
      const writes: number[][] = [];
      const observe = (offset: number, data: Float32Array) => {
        if (data.buffer !== positions.buffer) return;
        writes.push([offset, data.byteOffset, data.byteLength]);
        resident.set(data, offset / 4);
      };
      if (gpu) {
        const queue = gpu.device()!.queue, write = queue.writeBuffer.bind(queue);
        queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: ArrayBuffer, source = 0, bytes?: number) => {
          if (data === positions.buffer) observe(offset, new Float32Array(data, source, bytes! / 4));
          write(buffer, offset, data, source, bytes);
        }) as GPUQueue['writeBuffer'];
      }
      const draw = (streams: number[][], expectedWrites = streams.length) => {
        const before = mesh.uploadWrites, bytes = mesh.uploadBytes;
        writes.length = 0;
        if (gl) gl.calls.length = 0;
        engine.render(scene, camera);
        if (gl) for (const [, , target, data] of gl.named('bufferSubData')) observe(Number(target), data as Float32Array);
        assert.deepEqual(writes, streams);
        assert.equal(mesh.uploadWrites - before, expectedWrites);
        assert.equal(mesh.uploadBytes - bytes, engine.stats.instanceUploadBytes);
      };
      draw([[0, 0, size * 2]], 3);
      draw([]);
      const oldUV = uvs[1];
      positions[0] = 123.5;
      uvs[1] = 0.125;
      mesh.changed('positions');
      draw([[0, 0, size]]);
      assert.equal(resident[0], 123.5);
      assert.equal(resident[positions.length + 1], oldUV);
      positions[0] = 7;
      mesh.changed('uvs');
      draw([[size, size, size]]);
      assert.equal(resident[0], 123.5);
      assert.equal(resident[positions.length + 1], 0.125);
      mesh.changed('uvs');
      mesh.changed('positions');
      draw([[0, 0, size * 2]]);
      assert.deepEqual(resident, new Float32Array(positions.buffer));
      mesh.colors[3] = 0.5;
      mesh.changed('colors');
      draw([], 1);
      mesh.changed();
      draw([[0, 0, size * 2]], 3);
      const copy = uvs.slice();
      structuredClone(undefined, { transfer: [copy.buffer] });
      assert.equal(uvs.byteLength, size);
      assert.equal(positions.byteLength, size);
      mesh.changed('uvs');
      const transferred = structuredClone(uvs, { transfer: [uvs.buffer] });
      assert.equal(transferred.byteOffset, size);
      assert.equal(transferred.byteLength, size);
      assert.equal(positions.byteLength, 0);
      assert.equal(uvs.byteLength, 0);
      assert.throws(() => mesh.changed('positions'), /invalid vertex/);
      assert.throws(() => mesh.changed('uvs'), /invalid vertex/);
      assert.throws(() => mesh.changed(), /invalid vertex/);
      const count = mesh.uploadWrites;
      assert.throws(() => engine.render(scene, camera), /invalid vertex/);
      assert.equal(mesh.uploadWrites, count);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
    assert.deepEqual((gpu ?? gl!).misuse, []);
  });

  test(backend + ' rejects a grid detached while its scene is preparing', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl!.gl, 90, 90).canvas, { backend });
    try {
      const texture = engine.createTexture({ width: 7, height: 9 });
      const mesh = createMeshGrid(texture, 4, 3);
      const scene = engine.createScene({ shapes: [mesh] });
      structuredClone(undefined, { transfer: [mesh.positions.buffer] });
      await assert.rejects(scene.ready, /invalid vertex/);
    } finally { engine.destroy(); gpu?.restore(); }
    assert.equal((gpu ?? gl!).live.size, 0);
    assert.deepEqual((gpu ?? gl!).misuse, []);
  });
}
