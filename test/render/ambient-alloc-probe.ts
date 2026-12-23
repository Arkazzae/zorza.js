import assert from 'node:assert/strict';
import { createMemory } from '../../src/gpu/resources.ts';
import { createAmbientCube, encodeAmbient, prepareAmbient, type AmbientPass } from '../../src/render/ambient-pass.ts';
import { createAmbient, createAmbientState, updateAmbient } from '../../src/render/environment.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { countingDevice } from './fakes.ts';

async function checkAmbientFrames(): Promise<void> {
  const noReport = (message: string): void => { throw new Error(`unexpected report: ${message}`); };
  const { device } = countingDevice();
  const engineSide = { pipeline: {}, layout: {}, sampler: {} } as unknown as AmbientPass;
  const cube = createAmbientCube(device, createMemory(), engineSide, {} as GPUTextureView, undefined);
  const a = createAmbient({ intensity: 1 });
  // An encoder and a pass that allocate nothing themselves, so only the engine's code is measured.
  const pass = { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
  const encoder = { beginRenderPass: () => pass } as unknown as GPUCommandEncoder;
  const steady = (n: number): void => {
    for (let i = 0; i < n; i++) {
      prepareAmbient(device, cube, a, 0.5, 0, noReport);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
    }
  };
  const changing = (n: number): void => {
    for (let i = 0; i < n; i++) {
      a.intensity = 1 + (i & 1);
      prepareAmbient(device, cube, a, 0.5, 0, noReport);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
    }
  };
  // A record left bad (a NaN intensity): reported once, then checked every frame without allocating.
  const bad = createAmbient({ intensity: 1 });
  bad.intensity = NaN;
  let reports = 0;
  const count = (): void => { reports++; };
  const held = (n: number): void => {
    for (let i = 0; i < n; i++) {
      prepareAmbient(device, cube, bad, 0.5, 0, count);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
    }
  };
  for (const [name, run] of [['steady', steady], ['remade every frame', changing], ['bad record held', held]] as const) {
    await checkExactHeap(name, run);
  }
  // Records and states of other shapes through the same check first, as ambient.test.ts's scenes reach it in CI: a
  // record made from a full description, one whose intensity is written as a fraction, and one whose intensity is a
  // string (JavaScript can write one; it is reported, here to a report of its own), each checked against the cube and
  // against the bare state the WebGL 2 renderer keeps. Then a fresh record.
  const full = createAmbient({
    sky: [0.6, 0.7, 1], ground: new Float32Array([0.3, 0.2, 0.1]), intensity: 0.5, direction: [0, 0, 1],
  });
  const fraction = createAmbient({ intensity: 2 });
  const odd = createAmbient({ intensity: 1 });
  (odd as { intensity: unknown }).intensity = 'bright';
  const glState = createAmbientState();
  const quiet = (): void => {};
  const records = [full, fraction, odd];
  for (let i = 0; i < 1000; i++) {
    fraction.intensity = 0.25 + (i & 3) * 0.5;
    full.sky[0] = 0.5 + (i & 1) * 0.125;
    for (let k = 0; k < records.length; k++) {
      prepareAmbient(device, cube, records[k], k * 0.75, i & 1, quiet);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
      updateAmbient(glState, records[k], 1.5 - k * 0.5, 0, quiet);
    }
  }
  const fresh = createAmbient({ intensity: 1 }), built = cube.builds;
  await checkExactHeap('remade every frame, after records and states of other shapes', n => {
    for (let i = 0; i < n; i++) {
      fresh.intensity = 1 + (i & 1);
      prepareAmbient(device, cube, fresh, 0.5, 0, noReport);
      if (cube.dirty) encodeAmbient(engineSide, cube, encoder);
    }
  });
  // At least three windows of 50,000 frames, each of which makes the cube again.
  assert.ok(cube.builds - built >= 150_000, `${cube.builds - built} cubes made`);
  assert.equal(reports, 1);
  // Keep the other scene and its callback live across the profiler's forced
  // collections. Check that sharing the update path did not mix the states.
  assert.equal(glState.bad, true);
  assert.equal(glState.reports, 1_000);
  assert.equal(cube.bad, false);
  assert.equal(fresh.intensity, 2);
  updateAmbient(glState, odd, 0.5, 0, quiet);
  assert.equal(glState.reports, 1_000);
}

await checkAmbientFrames();
