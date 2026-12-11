import { deepEqual, equal } from 'node:assert/strict';
import { join, resolve } from 'node:path';
import type { createEngine2D as CreateEngine2D } from '../../src/2d/index.ts';
import { FakeCanvas, createFakeGl } from '../../test/gpu/fake-gl.ts';
import { installFakeWebGpu } from '../../test/render/fakes.ts';

const baseline = process.argv[2];
if (!baseline) throw new Error('Provide the path to a clean v0.6.0 checkout.');
const root = new URL('../..', import.meta.url);

async function probe(createEngine2D: typeof CreateEngine2D, backend: 'webgpu' | 'webgl2') {
  const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
  const gl = backend === 'webgl2' ? createFakeGl() : null;
  const canvas = gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas;
  const engine = await createEngine2D(canvas, { backend, timestamps: false });
  try {
    const pipelines = () => gpu ? gpu.created.pipeline ?? 0 : gl!.created.Program ?? 0;
    const startupPipelinesOrPrograms = pipelines();
    let renderPasses = 0;
    const device = gpu?.device();
    if (device) {
      const createEncoder = device.createCommandEncoder.bind(device);
      device.createCommandEncoder = (...args) => {
        const encoder = createEncoder(...args);
        const begin = encoder.beginRenderPass.bind(encoder);
        encoder.beginRenderPass = descriptor => {
          renderPasses++;
          return begin(descriptor);
        };
        return encoder;
      };
    }

    const texture = engine.createTexture({ width: 4, height: 4 });
    engine.writeTexture(texture, new Uint8Array(4 * 4 * 4).fill(255));
    const camera = engine.createCamera({ x: 32, y: 24 });
    const scene = engine.createScene({ spriteCapacity: 8 });
    scene.addSprite({ texture, x: 4, y: 4, width: 8, height: 8 });
    engine.render(scene, camera);

    if (gl) gl.calls.length = 0;
    renderPasses = 0;
    engine.render(scene, camera);
    // In this fixture, each WebGL draw goes to a different target (linear colour, then canvas).
    let lastDrawTarget: unknown = Symbol('before first draw');
    let framebuffer: unknown = null;
    for (const [command, binding, object] of gl?.calls ?? []) {
      if (command === 'bindFramebuffer' && binding === gl!.gl.FRAMEBUFFER) framebuffer = object;
      if ((command === 'drawArrays' || command === 'drawArraysInstanced') && lastDrawTarget !== framebuffer) {
        renderPasses++;
        lastDrawTarget = framebuffer;
      }
    }
    const { drawCalls, lateCompiles, bufferBytes, textureBytes, targetBytes } = engine.stats;
    equal(lateCompiles, 0);
    equal(pipelines(), startupPipelinesOrPrograms);
    return {
      drawCalls, lateCompiles, bufferBytes, textureBytes, targetBytes, renderPasses, startupPipelinesOrPrograms,
    };
  } finally {
    engine.destroy();
    gpu?.restore();
  }
}

const [tag, candidate] = await Promise.all([
  import(join(resolve(baseline), 'src/2d/index.ts')) as Promise<{ createEngine2D: typeof CreateEngine2D }>,
  import(new URL('src/2d/index.ts', root).href) as Promise<{ createEngine2D: typeof CreateEngine2D }>,
]);
for (const backend of ['webgpu', 'webgl2'] as const) {
  const before = await probe(tag.createEngine2D, backend);
  const after = await probe(candidate.createEngine2D, backend);
  console.log(JSON.stringify({ backend, tag: before, candidate: after }));
  deepEqual(after, before, backend);
}
