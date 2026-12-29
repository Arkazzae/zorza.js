// Disabled visibility and reconstruction, with the original forward path as a control.
// Run on the fake devices. The startup pixel probe and optional timer queries are outside these frames.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, lookAt } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';

const width = 160, height = 90;

/** A static that would qualify for occlusion, a moving instance and a camera cut. */
async function setup(engine: Engine, taa: boolean) {
  Object.assign(engine.post, { taa, bloom: 0, sharpen: 0, dither: 0 });
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], material: 0 })],
    materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, -3], merge: false }],
  });
  const mover = scene.add(0), camera = engine.createCamera(), stats = engine.stats;
  let frame = 0;
  return async () => {
    if (frame === 20) engine.cut();
    mover.position.set((frame & 1) * 0.1, 0, 0);
    lookAt(camera, frame * 0.005, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 16 * frame++);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(stats.gpuErrors, 0);
    assert.equal(stats.lateCompiles, 0);
  };
}

function observe(fake: FakeWebGpu) {
  const device = fake.device()!, create = device.createCommandEncoder.bind(device);
  const passes: string[] = [];
  device.createCommandEncoder = (...args) => {
    const encoder = create(...args), render = encoder.beginRenderPass.bind(encoder), copy = encoder.copyBufferToBuffer;
    encoder.beginRenderPass = d => { passes.push(d.label ?? 'unnamed'); return render(d); };
    encoder.beginComputePass = () => assert.fail('unexpected compute pass');
    encoder.copyTextureToBuffer = () => assert.fail('unexpected texture readback');
    encoder.copyBufferToBuffer = (source: GPUBuffer, ...rest: unknown[]) => {
      // The WebGPU overload without offsets places the destination directly after the source.
      const dest = (typeof rest[0] === 'number' ? rest[1] : rest[0]) as GPUBuffer;
      assert.equal(dest.usage & GPUBufferUsage.MAP_READ, 0, 'unexpected buffer readback');
      passes.push(`copy ${source.label}`);
      Reflect.apply(copy, encoder, [source, ...rest]);
    };
    return encoder;
  };
  return passes;
}

// Counts, pass order and bytes for this scene from v0.8.2 (c07ae3b5), with the same fakes.
// The one difference is the extra vec4 for cutoff fades in the existing frame uniform (material-layout.ts).
const fadeBytes = 16;
const plain = ['forward', 'output'];
const ambient = ['ambient +X', 'ambient -X', 'ambient +Y', 'ambient -Y', 'ambient +Z', 'ambient -Z'];
const temporal = ['copy dynamic transforms', 'copy joints', 'forward', 'depth resolve', 'taa velocity', 'taa movers', 'taa resolve', 'taa copy', 'output'];

for (const taa of [false, true]) {
  const name = taa ? 'native TAA' : 'plain';
  test(`WebGPU ${name} frames without occlusion or reconstruction keep the original passes and GPU objects`, async () => {
    const fake = installFakeWebGpu({ width, height, timestamps: false });
    const engine = await createEngine(fake.canvas, { backend: 'webgpu', tier: 'medium', fixedDt: 1 / 60 });
    try {
      const frame = await setup(engine, taa), passes = observe(fake);
      const creations = () => ['buffer', 'texture', 'querySet', 'pipeline', 'computePipeline', 'shaderModule'].map(key => fake.created[key] ?? 0);
      let warm: number[] = [];
      for (let i = 0; i < 24; i++) {
        passes.length = 0;
        await frame();
        assert.deepEqual(passes, i === 0 ? [...ambient, ...plain] : taa ? temporal : plain, `frame ${i}`);
        if (i === 15) warm = creations();
        if (i > 15) assert.deepEqual(creations(), warm, 'no late creation, even at the cut');
      }
      const { msaa, targetBytes, textureBytes, bufferBytes } = engine.stats;
      assert.deepEqual([msaa, targetBytes, textureBytes, bufferBytes - fadeBytes], [4, taa ? 1152001 : 806401, 221198, taa ? 577344 : 482608]);
      const objects = [...fake.live];
      assert.deepEqual([objects.filter(r => r.kind === 'buffer').length, objects.filter(r => r.kind === 'texture').length, objects.length],
        taa ? [25, 18, 43] : [21, 14, 35]);
      const uniform = objects.find(r => r.label === 'frame');
      assert.ok(uniform && 'size' in uniform);
      assert.equal(uniform.size, 3616 + fadeBytes);
      assert.deepEqual(objects.map(r => r.label).filter(label => /upscale|occlusion/i.test(label)), []);
      assert.deepEqual(fake.misuse, []);
    } finally { engine.destroy(); fake.restore(); }
    assert.equal(fake.live.size, 0);
  });

  test(`WebGL 2 ${name} frames without occlusion or reconstruction keep the original draws, resolves and GPU objects`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, width, height).canvas, { backend: 'webgl2', tier: 'medium', fixedDt: 1 / 60 });
    try {
      const frame = await setup(engine, taa);
      const forward = ['clearBufferfv', 'clearBufferfv', 'drawElementsInstanced', 'blitFramebuffer'];
      const expected = taa ? ['blitFramebuffer', 'blitFramebuffer', ...forward, 'blitFramebuffer', 'drawArrays', 'drawElementsInstanced',
        'drawArrays', 'blitFramebuffer', 'drawArrays'] : [...forward, 'drawArrays'];
      for (let i = 0; i < 24; i++) {
        fake.calls.length = 0;
        await frame();
        const calls = fake.calls.map(c => c[0]);
        assert.deepEqual(calls.filter(c => /^(draw|blit|clear|copy)/.test(c)), expected, `frame ${i}`);
        assert.deepEqual(calls.filter(c => /^(readPixels|getBufferSubData|finish|waitSync|clientWaitSync)$/.test(c)), []);
        if (i > 15) assert.deepEqual(calls.filter(c => /^(create|compile|link)/.test(c)), []);
      }
      const { msaa, targetBytes, textureBytes, bufferBytes } = engine.stats;
      assert.deepEqual([msaa, targetBytes, textureBytes, bufferBytes - fadeBytes], [4, taa ? 1266688 : 806400, 208896, taa ? 291104 : 290592]);
      const counts: Record<string, number> = {};
      for (const o of fake.live) counts[o.kind] = (counts[o.kind] ?? 0) + 1;
      assert.deepEqual(counts, taa
        ? { Program: 6, Framebuffer: 11, VertexArray: 2, Buffer: 7, Texture: 19, Sampler: 9, Renderbuffer: 2 }
        : { Program: 2, Framebuffer: 4, VertexArray: 2, Buffer: 4, Texture: 13, Sampler: 8, Renderbuffer: 2 });
      assert.deepEqual(fake.misuse, []);
    } finally { engine.destroy(); }
    assert.equal(fake.live.size, 0);
  });
}
