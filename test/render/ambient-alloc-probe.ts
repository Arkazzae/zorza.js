import assert from 'node:assert/strict';
import { createMemory } from '../../src/gpu/resources.ts';
import { createAmbientCube, encodeAmbient, prepareAmbient, type AmbientPass } from '../../src/render/ambient-pass.ts';
import { createAmbient } from '../../src/render/ambient.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { countingDevice } from './fakes.ts';

function checkAmbientFrames(): void {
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
    checkFrameAllocations(name, run, 4);
  }
  assert.ok(cube.builds >= 800000);
  assert.equal(reports, 1);
}

checkAmbientFrames();
