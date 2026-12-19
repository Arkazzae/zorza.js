import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D } from '../../src/2d/engine.ts';
import { createColorMap } from '../../src/2d/color-map-object.ts';
import { batchShader } from '../../src/2d/features-webgpu-shaders.ts';
import { BATCH_TEXTURES } from '../../src/2d/scene-features.ts';
import { createWebGPURenderer2D } from '../../src/2d/webgpu.ts';
import { createShapes } from '../../src/2d/shapes.ts';
import type { RendererOptions2D } from '../../src/2d/renderer.ts';
import type { Gpu } from '../../src/gpu/gpu.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

function bgraGpu(built: (GPUTextureFormat | undefined)[]): Gpu {
  const shader = { getCompilationInfo: async () => ({ messages: [] }) };
  return {
    format: 'bgra8unorm',
    caps: { timestampQuery: false },
    context: { unconfigure() {} },
    device: {
      limits: { maxTextureDimension2D: 4096 },
      pushErrorScope() {}, popErrorScope: async () => null,
      createShaderModule: () => shader,
      createRenderPipelineAsync: async (desc: GPURenderPipelineDescriptor) => {
        built.push(desc.fragment?.targets[0]?.format);
        return {};
      },
      createRenderPipeline: () => { throw new Error('a 2D pipeline compiled synchronously'); },
      createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
      createSampler: () => ({}), createBindGroup: () => ({}),
      createBuffer: () => ({ destroy() {} }),
      createTexture: () => ({ createView: () => ({}), destroy() {} }),
      queue: { writeTexture() {} },
      removeEventListener() {}, destroy() {},
    },
  } as unknown as Gpu;
}

async function renderer(options: RendererOptions2D = {}) {
  const built: (GPUTextureFormat | undefined)[] = [];
  return { built, renderer: await createWebGPURenderer2D(bgraGpu(built), options) };
}

const styles = { blends: 3, emission: false, shapeBlends: 1, maps: 0 };

test('WebGPU batched shaders read each binding once and keep the layer flag out of the texture index', () => {
  const slots = Array.from({ length: BATCH_TEXTURES }, (_, i) => i);
  for (const emission of [false, true]) for (const transparent of [false, true]) {
    const wgsl = batchShader(emission, transparent);
    const bindings = Array.from(wgsl.matchAll(/@group\(1\) @binding\((\d+)\) var source(\d+)/g));
    assert.deepEqual(bindings.map(m => [Number(m[1]), Number(m[2])]), slots.map(i => [i, i]));
    assert.equal(wgsl.match(/if slot </g)?.length, BATCH_TEXTURES - 1);
    assert.doesNotMatch(wgsl, /@interpolate\(flat\) r:/);
    const reads = Array.from(wgsl.matchAll(/textureSampleLevel\(source(\d+), nearest, uv, 0\.0\)/g));
    assert.deepEqual(reads.map(m => Number(m[1])).sort((a, b) => a - b), slots);
    assert.match(wgsl, transparent ? /sampleSlot\(in\.slot & 31u,/ : /item & 31u\);/);
    assert.equal(wgsl.includes('in.emission'), emission);
    assert.equal(wgsl.includes('in.slot & 32u'), transparent);
  }
});

test('WebGPU draws four vertices per sprite in stock and batched scenes and six per shape', async () => {
  const fake = installFakeWebGpu({ timestamps: false });
  try {
    const engine = await createEngine2D(fake.canvas, { backend: 'webgpu' });
    const device = fake.device()!, camera = engine.createCamera();
    const vertices: number[] = [];
    const encode = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = descriptor => {
      const encoder = encode(descriptor);
      const begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = descriptor => {
        const pass = begin(descriptor);
        pass.draw = count => { vertices.push(count); };
        return pass;
      };
      return encoder;
    };
    const texture = engine.createTexture({ width: 1, height: 1 });
    const plain = engine.createScene();
    plain.addSprite({ texture });
    engine.render(plain, camera);
    assert.deepEqual(vertices.splice(0), [4]);
    const shapes = createShapes({ capacity: 1 });
    const mixed = engine.createScene({ shapes: [shapes], batchTextures: true });
    mixed.addSprite({ texture });
    mixed.addSprite({ texture: engine.createTexture({ width: 1, height: 1 }) });
    shapes.circle(1, 1, 1);
    await mixed.ready;
    engine.render(mixed, camera);
    assert.deepEqual(vertices.splice(0).sort(), [4, 6]);
    engine.render(plain, camera);
    assert.deepEqual(vertices, [4]);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('WebGPU 2D keeps the stock canvas pipeline and compiles a scene\'s variants asynchronously as it is created', async () => {
  const { built, renderer: r } = await renderer();
  try {
    assert.deepEqual(built, ['bgra8unorm-srgb']);
    assert.equal(r.mem.targetBytes, 0);
    const pending = r.prepareStyles(styles);
    assert.ok(pending instanceof Promise);
    assert.deepEqual(built, ['bgra8unorm-srgb'], 'the first scene that declares a variant loads them before they compile');
    await pending;
    assert.deepEqual(built, ['bgra8unorm-srgb', 'bgra8unorm-srgb', 'bgra8unorm-srgb'], 'the add quads and the alpha shapes');
    const multiply = r.prepareStyles({ ...styles, blends: 5 });
    assert.ok(multiply instanceof Promise);
    assert.equal(built.length, 4, 'once they are loaded, a scene\'s new variant starts compiling as the scene is created');
    await multiply;
    assert.equal(r.prepareStyles(styles), null, 'a later scene with the same declarations is ready at once');
    assert.equal(built.length, 4);
    assert.equal(r.lateCompiles, 0);
  } finally {
    r.destroy();
  }
});

test('WebGPU 2D binds colour maps added before the variants load once they load, with their latest words', async () => {
  const fake = installFakeWebGpu({ timestamps: false });
  try {
    const engine = await createEngine2D(fake.canvas, { backend: 'webgpu' });
    const device = fake.device()!;
    const writes: number[][] = [];
    const writeBuffer = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = ((buffer: GPUBuffer, offset: number, data: Float32Array) => {
      if (buffer.label === '2d colour map') writes.push(Array.from(data));
      return writeBuffer(buffer, offset, data);
    }) as GPUQueue['writeBuffer'];
    const mapBuffers = (): number => [...fake.live].filter(r => r.label === '2d colour map').length;
    const camera = engine.createCamera();
    const data = engine.createTexture({ width: 2, height: 2, format: 'r8' });
    const palette = engine.createTexture({ width: 4, height: 1 });
    const bytes = engine.stats.bufferBytes;

    const scene = engine.createScene({ colorMaps: ['r8'] });
    const heat = createColorMap({ mode: 'range', palette, min: 0, max: 1 });
    scene.addSprite({ texture: data, colorMap: heat });
    heat.setRange(0.25, 0.75);
    const removed = scene.addSprite({ texture: data, colorMap: createColorMap({ mode: 'index', palette }) });
    removed.remove();
    const gone = engine.createScene({ colorMaps: ['r8'] });
    gone.addSprite({ texture: data, colorMap: createColorMap({ mode: 'index', palette }) });
    gone.destroy();
    assert.equal(mapBuffers(), 0, 'no binding before the variants load');
    await scene.ready;
    assert.equal(mapBuffers(), 1, 'only the live sprite of the live scene is bound');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].slice(2), [0.25, 2], 'the range set before the variants loaded: minimum and reciprocal span');
    assert.ok(engine.stats.bufferBytes > bytes);
    engine.render(scene, camera);
    heat.setRange(0, 0.5);
    assert.equal(writes.length, 2, 'once bound, a range change writes the buffer it is bound with');
    const after = engine.createScene({ colorMaps: ['r8'] });
    after.addSprite({ texture: data, colorMap: createColorMap({ mode: 'index', palette }) });
    assert.equal(mapBuffers(), 2, 'a sprite added after the variants loaded binds at once');
    scene.destroy();
    after.destroy();
    assert.equal(mapBuffers(), 0);
    const written = writes.length;
    heat.setRange(1, 2);
    assert.equal(writes.length, written, 'a map whose scenes are destroyed writes nothing');
    assert.equal(engine.stats.bufferBytes, bytes);
    assert.equal(engine.stats.lateCompiles, 0);
    const last = engine.createScene({ colorMaps: ['r8'] });
    last.addSprite({ texture: data, colorMap: heat });
    await last.ready;
    const bound = writes.length;
    heat.setRange(0, 1);
    assert.equal(writes.length, bound + 1, 'the map binds again in a new scene');
    engine.destroy();
    heat.setRange(1, 2);
    assert.equal(writes.length, bound + 1, 'nor after the engine is destroyed');
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('WebGPU 2D: a scene whose variants are still loading when the engine is destroyed rejects its ready', async () => {
  const fake = installFakeWebGpu({ timestamps: false });
  try {
    const engine = await createEngine2D(fake.canvas, { backend: 'webgpu' });
    const scene = engine.createScene({ emission: true });
    const pipelines = fake.created.pipeline;
    engine.destroy();
    await assert.rejects(scene.ready, /2D engine was destroyed/);
    assert.equal(fake.created.pipeline, pipelines, 'nothing compiled on the destroyed device');
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('WebGPU 2D compiles target twins at engine creation when render targets are declared, and none at target creation', async () => {
  const { built, renderer: r } = await renderer({ renderTargets: true });
  try {
    assert.deepEqual(built, ['bgra8unorm-srgb', 'rgba8unorm-srgb']);
    await r.prepareStyles(styles);
    assert.deepEqual(built.slice(2).sort(), ['bgra8unorm-srgb', 'bgra8unorm-srgb', 'rgba8unorm-srgb', 'rgba8unorm-srgb']);
    const target = r.makeTexture(17, 15, true);
    assert.equal(r.mem.targetBytes, 17 * 15 * 4);
    r.releaseTexture(target);
    r.releaseTexture(r.makeTexture(20, 2, true));
    assert.equal(built.length, 6);
    assert.equal(r.lateCompiles, 0);
    assert.equal(r.mem.targetBytes, 0);
  } finally {
    r.destroy();
  }
});

test('WebGPU 2D scenes draw once their pipelines compile, and colour maps, hooks and targets never compile later', async () => {
  const fake = installFakeWebGpu({ timestamps: false, slowPipelines: true });
  try {
    const engine = await createEngine2D(fake.canvas, {
      backend: 'webgpu', renderTargets: true,
      spriteHooks: [{ name: 'tinted', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { return i.tint; }' }],
    });
    const camera = engine.createCamera();
    const startup = fake.created.pipeline;
    const plain = engine.createScene();
    engine.render(plain, camera);
    const scene = engine.createScene({ blendModes: ['add'], emission: true, shapes: [createShapes({ capacity: 1 })], colorMaps: ['r32float'] });
    const compiled = fake.created.pipeline;
    assert.ok(compiled > startup);
    const data = engine.createTexture({ width: 2, height: 2, format: 'r32float' });
    const palette = engine.createTexture({ width: 4, height: 1 });
    scene.addSprite({ texture: data, colorMap: createColorMap({ mode: 'range', palette, min: 0, max: 1 }), blend: 'add' });
    scene.addSprite({ texture: palette, hook: { name: 'tinted' }, emission: 2 });
    assert.throws(() => scene.addSprite({ texture: engine.createTexture({ width: 1, height: 1, format: 'r16uint' }),
      colorMap: createColorMap({ mode: 'index', palette }) }), /colour maps over r16uint textures were not declared/);
    assert.throws(() => engine.render(scene, camera), /still compiling/);
    await assert.rejects(engine.capture(scene, camera, { width: 4, height: 4 }), /still compiling/);
    await scene.ready;
    const target = engine.createRenderTarget(8, 8);
    engine.render(scene, camera);
    engine.render(scene, camera, target);
    await engine.capture(scene, camera, { width: 4, height: 4 });
    assert.equal(fake.created.pipeline, compiled, 'drawing, targets and capture compiled nothing');
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

for (const stop of ['destroy', 'loss'] as const) {
  test(`WebGPU 2D: pending scene declarations reject on ${stop} after compilation starts`, async () => {
    const fake = installFakeWebGpu({ timestamps: false, lostDeviceNoOps: true });
    try {
      const engine = await createEngine2D(fake.canvas, { backend: 'webgpu', renderTargets: true });
      try {
        const device = fake.device()!;
        const create = device.createRenderPipelineAsync.bind(device);
        let finish!: () => void;
        const compiling = new Promise<void>(resolve => { finish = resolve; });
        device.createRenderPipelineAsync = desc => create(desc).then(async pipeline => {
          await compiling;
          return pipeline;
        });
        const before = fake.created.pipeline;
        const first = engine.createScene({ blendModes: ['add'] });
        const waiting = engine.createScene({ blendModes: ['add'] });
        assert.ok(fake.created.pipeline > before, 'a scene pipeline is in flight');
        if (stop === 'destroy') engine.destroy();
        else {
          device.destroy();
          await device.lost;
          assert.equal(engine.lost, true);
        }
        finish();
        const expected = stop === 'destroy' ? /2D engine was destroyed/ : /2D engine lost its GPU device/;
        await Promise.all([assert.rejects(first.ready, expected), assert.rejects(waiting.ready, expected)]);
        assert.deepEqual(fake.misuse, []);
      } finally {
        engine.destroy();
      }
    } finally {
      fake.restore();
    }
  });
}
