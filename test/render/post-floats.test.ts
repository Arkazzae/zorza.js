// The post uniform's floats that writePostUniforms leaves alone (src/render/post-floats.ts): the list is what is in
// fact left alone, only the files that may write the block index it, and zorzajs/tone's meter keeps its two beside
// zorzajs/upscale.
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { POST_FEATURE_FLOATS, postFloat } from '../../src/render/post-floats.ts';
import { createPostFrame, createPostSettings, POST_FLOATS, writePostUniforms } from '../../src/render/post-settings.ts';
import { createExposureMeter } from '../../src/render/tone.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { installFakeWebGpu } from './fakes.ts';

const owned = Object.keys(POST_FEATURE_FLOATS) as (keyof typeof POST_FEATURE_FLOATS)[];

test('post floats: writePostUniforms leaves alone exactly the floats that have an owner', () => {
  const words = new Uint32Array(POST_FLOATS).fill(0xdeadbeef);
  writePostUniforms(new Float32Array(words.buffer), words, createPostSettings(), createPostFrame());
  const left = [...words.keys()].filter((i) => words[i] === 0xdeadbeef);
  assert.deepEqual(left, owned.map(postFloat).sort((a, b) => a - b));
});

test('post floats: only the block\'s layout, this list and the upscaler index the block', () => {
  const src = new URL('../../src/', import.meta.url);
  const users = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && readFileSync(new URL(f, src), 'utf8').includes('f32Index(PostStruct'));
  assert.deepEqual(users.sort(), ['render/post-floats.ts', 'render/post-settings.ts', 'render/upscale-webgpu.ts']);
});

test('post floats: the tone meter keeps its strength and centre weight beside the upscaler', async () => {
  const fake = installFakeWebGpu({ width: 640, height: 360 });
  const engine = await createEngine(fake.canvas, { msaa: 1, fixedDt: 1 / 60 });
  try {
    engine.post.autoExposure = true;
    engine.post.renderScale = 0.5;
    const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2] });
    const scene = await engine.createScene({ meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }] });
    const upscaler = await createUpscaler(scene);
    await createExposureMeter(scene, { strength: 0.25, centerWeight: 0.5 });
    // What the upscaler last wrote to the block it shares with the exposure pass.
    const block = new Float32Array(POST_FLOATS);
    const queue = (fake.device() as unknown as GPUDevice).queue;
    const write = queue.writeBuffer.bind(queue);
    queue.writeBuffer = (buffer: GPUBuffer, offset: number, data: BufferSource | SharedArrayBuffer, from?: number, size?: number) => {
      if (buffer.label === 'upscale post') {
        const view = ArrayBuffer.isView(data);
        const bytes = view ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer, from ?? 0, size);
        new Uint8Array(block.buffer).set(bytes.subarray(0, block.byteLength - offset), offset);
      }
      write(buffer, offset, data, from, size);
    };
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    for (let f = 1; f <= 8; f++) engine.frame(scene, camera, f * 16);
    assert.equal(upscaler.active, true);
    assert.deepEqual(owned.map((name) => block[postFloat(name)]), [0.25, 0.5]);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
