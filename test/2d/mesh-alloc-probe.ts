// Exercise mesh writes through the actual backend draw code. Stub driver calls to keep
// fake call logs and command encoder allocations out of the measured JS heap.
import { createEngine2D, createMeshGrid, projectQuad, updateRope } from '../../src/2d/index.ts';
import type { TriangleBatch } from '../../src/2d/mesh.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const noop = () => {};
const projection = new Float32Array([1 / 960, -1 / 540, -1, 1]);
const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, drawIndexed: noop } as unknown as GPURenderPassEncoder;
const path = Array.from({ length: 129 }, (_, x) => ({ x: 128 + x * 13, y: 540.5 }));
const corners = new Float64Array([490, 200, 1430, 200, 1800, 920, 120, 920]);
for (const backend of ['webgl2', 'webgpu'] as const) {
  const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
  const gl = gpu ? null : Object.create(createFakeGl().gl) as WebGL2RenderingContext;
  const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl!, 1920, 1080).canvas, { backend });
  try {
    const texture = engine.createTexture({ width: 64, height: 64 });
    const rope = createMeshGrid(texture, 129, 2), grid = createMeshGrid(texture, 33, 17), quad = createMeshGrid(texture, 33, 17);
    const meshes = [rope, grid, quad] as TriangleBatch[];
    const scene = engine.createScene({ shapes: meshes });
    await scene.ready;
    engine.render(scene, engine.createCamera());
    if (gl) for (const key of ['useProgram', 'uniform4f', 'bindVertexArray', 'bindBuffer', 'bufferSubData', 'bindTexture', 'drawElements']) {
      Object.defineProperty(gl, key, { value: noop });
    }
    // Read constants once outside the probe. Each lookup on the fake's Proxy allocates.
    if (gl) for (const key of ['ELEMENT_ARRAY_BUFFER', 'ARRAY_BUFFER', 'TEXTURE_2D', 'TRIANGLES', 'UNSIGNED_INT']) {
      Object.defineProperty(gl, key, { value: Reflect.get(gl, key) });
    }
    if (gpu) gpu.device()!.queue.writeBuffer = noop;
    const run = (frames: number) => {
      for (let n = 0; n < frames; n++) {
        const t = n & 15;
        for (let i = 0; i < path.length; i++) path[i].y = 540 + 135 * Math.sin((i + t) * 0.095);
        updateRope(rope, path, 64);
        corners[0] = 490 + t * 7;
        projectQuad(quad, 33, corners);
        for (let i = 1; i < grid.positions.length; i += 2) grid.positions[i] = 150 + Math.sin(i + t) * 32;
        grid.changed('positions');
        for (let j = 0; j < meshes.length; j++) {
          const m = meshes[j], uv = m.uvs;
          for (let i = 0; i < uv.length; i++) uv[i] = ((i + t) & 127) / 128;
          m.changed('uvs');
          if (m.draw(projection, 1, pass) !== uv.byteLength * 2) throw new Error('incomplete mesh update');
        }
      }
    };
    await checkExactHeap(backend + ' mesh update and indexed submission', run, 512, null);
  } finally { engine.destroy(); gpu?.restore(); }
}
