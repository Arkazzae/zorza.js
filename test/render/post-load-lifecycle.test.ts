import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const mesh = buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
const content = { meshes: [mesh], statics: [{ mesh: 0 }] };
const COMPLETION_STATUS = 0x91b1;

test('WebGL 2: TAA links once and reports a link failure once across the compile window', async t => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
  const errors: string[] = [];
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', onError: e => errors.push(e) });
  t.after(() => engine.destroy());
  const scene = await engine.createScene(content), camera = engine.createCamera();
  engine.frame(scene, camera, 0);

  const get = fake.gl.getProgramParameter.bind(fake.gl);
  let hold = true;
  let polling!: () => void;
  const ready = new Promise<void>(resolve => { polling = resolve; });
  fake.gl.getProgramParameter = (program, name) => {
    if (name === COMPLETION_STATUS) { polling(); return !hold; }
    return name === fake.gl.LINK_STATUS ? false : get(program, name);
  };
  const links = fake.named('linkProgram').length;
  engine.post.taa = true;
  engine.frame(scene, camera, 16);
  await ready;
  for (let i = 2; i < 10; i++) engine.frame(scene, camera, i * 16);
  hold = false;
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(fake.named('linkProgram').length - links, 4);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /could not load/);
});

test('WebGPU: destroying an engine while TAA is loading suppresses the cancellation report', async t => {
  const fake = installFakeWebGpu({ lostDeviceNoOps: true });
  const errors: string[] = [];
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', onError: e => errors.push(e) });
  t.after(() => { engine.destroy(); fake.restore(); });
  engine.post.taa = true;
  const load = engine.createScene(content);
  const ended = assert.rejects(load, /engine was destroyed/);
  await Promise.resolve();
  engine.destroy();
  await ended;
  await turn();
  assert.deepEqual(errors, []);
  assert.equal(fake.live.size, 0);
});
