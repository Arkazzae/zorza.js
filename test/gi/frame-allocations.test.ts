// The documented GI frame allocates nothing once warm: a rigid mesh, its emission, a light and the sky that change every frame, a budgeted
// update into a caller-owned record, and the ranged upload of the solved probes into both backends' receivers
// through one reused descriptor, with the probe offsets. In the spatial scene the moving relay holds a probe, which the
// producer moves out of it and places again at each pose. The V8 heap sampler counts allocations of every lifetime, so an object that a
// minor collection frees still shows up; a positive control proves the sampler is on during each window.
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import test from 'node:test';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, createDynamicDiffuseGi } from '../../src/gi/index.ts';
import type { Gl } from '../../src/gpu/gl.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createGlIrradianceGrid } from '../../src/render/gl/irradiance-grid.ts';
import { createGpuIrradianceGrid } from '../../src/render/irradiance-grid-webgpu.ts';
import { countingDevice } from '../render/fakes.ts';

const WINDOW = 600, MAX_WINDOWS = 12, SAMPLING_BYTES = 64;

/** A WebGL 2 context with only what the grid receiver calls; every call is a no-op that allocates nothing. */
function fakeGl(): Gl {
  const nothing = (): void => {};
  const gl = {
    TEXTURE0: 0x84c0, TEXTURE_2D: 0x0de1, TEXTURE_3D: 0x806f, TEXTURE_2D_ARRAY: 0x8c1a, TEXTURE_CUBE_MAP: 0x8513,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, NEAREST: 0x2600, RGBA: 0x1908, RGBA32F: 0x8814, FLOAT: 0x1406,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
    getParameter: () => 32, createTexture: () => ({}), deleteTexture: nothing, activeTexture: nothing, bindTexture: nothing,
    bindSampler: nothing, texStorage2D: nothing, texParameteri: nothing, texSubImage2D: nothing,
  };
  return { gl, caps: { maxTextureSize: 4096 }, lost: false } as unknown as Gl;
}

function engineBytes(node: { callFrame: { url: string }; selfSize: number; children: unknown[] }, inEngine = false): number {
  const here = inEngine || node.callFrame.url.includes('/src/');
  let bytes = here ? node.selfSize : 0;
  for (const child of node.children as (typeof node)[]) bytes += engineBytes(child, here);
  return bytes;
}

function controlBytes(node: { callFrame: { functionName: string }; selfSize: number; children: unknown[] }, inControl = false): number {
  const here = inControl || node.callFrame.functionName === 'samplerPositiveControl';
  let bytes = here ? node.selfSize : 0;
  for (const child of node.children as (typeof node)[]) bytes += controlBytes(child, here);
  return bytes;
}

const retained: Uint8Array[] = [];
function samplerPositiveControl(): void {
  for (let i = 0; i < 64; i++) retained[i & 7] = new Uint8Array(256);
}

test('a moving GI scene solves and uploads its probes without allocating once warm', async () => {
  const relay = box(0.25, 2, 4), floor = box(4, 0.1, 4);
  const producer = createDiffuseGi({
    bounds: { min: [-2.2, -0.2, -2.2], max: [2.2, 2, 2.2] }, size: [4, 4, 4], raysPerProbe: 64, maxRayDistance: 8,
    meshes: [
      { ...relay, position: [-2, 0.95, 0], albedo: [0.85, 0.18, 0.08], emission: [0.35, 0.04, 0.015] },
      { ...floor, position: [0, -0.05, 0], albedo: [0.65, 0.65, 0.65] },
    ],
    lights: [{ kind: 'point', position: [1, 1, 0], intensity: 30, range: 8 }],
  });
  const grid = producer.bake();
  // A spatial producer with bounce generations, changed every 32 frames so that its direct solves and its gathers
  // both run inside each measured window.
  const spatial = createDynamicDiffuseGi({
    bounds: { min: [-2, 0, -2], max: [2, 2, 2] }, size: [4, 3, 4], raysPerProbe: 32, maxRayDistance: 6, bounces: 2,
    meshes: [
      { ...relay, position: [-1.2, 0.95, 0], albedo: [0.85, 0.18, 0.08], emission: [0.35, 0.04, 0.015] },
      { ...floor, position: [0, -0.05, 0], albedo: [0.65, 0.65, 0.65] },
    ],
    lights: [{ kind: 'point', position: [1, 1, 0], intensity: 30, range: 8 }], sky: [0.3, 0.45, 0.8],
  });
  spatial.bake();
  let gathered = 0;
  const device = Object.assign(countingDevice().device, { limits: { maxStorageBufferBindingSize: 1 << 27, maxBufferSize: 1 << 28 } });
  const webgpu = createGpuIrradianceGrid(device, createMemory(), grid);
  const webgl = createGlIrradianceGrid(fakeGl(), createMemory(), grid);
  assert.ok(webgpu.caps.supported && webgl.caps.supported);

  // Everything the frame touches is made once, as the guide's frame loop does.
  const positions = [[-2, 0.95, 0.75], [-2, 0.95, -0.75]];
  const rotations = [[0, 0.0998, 0, 0.995], [0, -0.0998, 0, 0.995]];
  const lights = [
    { kind: 'point', position: [1, 1, 1.3], intensity: 30, range: 8 },
    { kind: 'directional', direction: [-0.3, -1, 0.2], intensity: 2, color: [1, 0.9, 0.8] },
  ] as const;
  const skies = [[0.3, 0.45, 0.8], [0.32, 0.44, 0.78]];
  const glows = [[0.35, 0.04, 0.015], [0.3, 0.06, 0.02]];
  const solved = { start: 0, count: 0, complete: false, rays: 0 };
  const upload = { irradiance: grid.irradiance, visibility: grid.visibility, offsets: grid.offsets, firstProbe: 0, probeCount: 0 };
  let frame = 0, uploads = 0;
  const run = (frames: number): void => {
    for (const end = frame + frames; frame < end; frame++) {
      const k = frame & 1;
      producer.setMeshTransform(0, positions[k], rotations[k]);
      producer.setLight(0, lights[k]);
      producer.setSky(skies[k]);
      producer.setMeshEmission(0, glows[k]);
      producer.update(8, solved);
      if (solved.count > 0) {
        upload.firstProbe = solved.start; upload.probeCount = solved.count;
        webgpu.update(upload);
        webgl.update(upload);
        uploads++;
      }
      // The same values for 32 frames, so the setters run every frame but change the scene only then.
      const j = (frame >> 5) & 1;
      spatial.setMeshTransform(0, positions[j], rotations[j]);
      spatial.setLight(0, lights[j]);
      spatial.setSky(skies[j]);
      spatial.setMeshEmission(0, glows[j]);
      const step = spatial.update(16);
      if (step.complete && step.count > 0) gathered++;
    }
  };
  run(5 * WINDOW);
  assert.ok(spatial.grid.offsets!.some(v => v !== 0), 'the spatial producer moved a probe out of the relay');

  // Optimizing compiles land on a background thread, so a window may still run code that boxes doubles; measure
  // windows until one samples nothing from the engine.
  const session = new Session();
  session.connect();
  let bytes = -1, control = 0, windows = 0;
  try {
    while (bytes !== 0 && windows < MAX_WINDOWS) {
      windows++;
      await session.post('HeapProfiler.startSampling', {
        samplingInterval: SAMPLING_BYTES, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
      });
      const before = uploads;
      run(WINDOW);
      assert.equal(uploads - before, WINDOW);
      samplerPositiveControl();
      const { profile } = await session.post('HeapProfiler.stopSampling');
      bytes = engineBytes(profile.head);
      control = controlBytes(profile.head);
      assert.ok(control > 0, 'the heap sampler recorded the positive control');
    }
  } finally {
    session.disconnect();
  }
  assert.equal(bytes, 0, `engine allocations in the last of ${windows} windows of ${WINDOW} frames`);
  assert.ok(webgpu.caps.uploadBytes > 0 && webgl.caps.uploadBytes > 0);
  assert.ok(gathered > 0, 'the spatial producer finished its bounce generations between changes');
});
