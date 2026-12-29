// The WebGPU half of probe boxes, loaded by `probeBoxes` when a scene is created: the grid's storage buffer and upload, and
// a receiver text of their own, so that a scene with a plain grid downloads none of it.

import { gridCell, irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { PROBE_BOXES_WGSL } from '../../shaders/probe-boxes.wgsl.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { FRAME_IRRADIANCE_BOXES, FRAME_IRRADIANCE_GRID } from './forward-frame.ts';
import type { ForwardPipelines } from './forward-pipelines.ts';
import { createGpuIrradianceGrid, gridReceiverText, type GpuIrradianceGrid } from './irradiance-grid-webgpu.ts';
import type { PackedIrradianceGrid } from './irradiance-grid.ts';
import type { ProbeBoxesSource } from './probe-boxes.ts';

/** Serves grid scenes of the same engine too: they share the forward pipelines and this one function. */
function receiverText(text: string, frame: number): string {
  return (frame & FRAME_IRRADIANCE_BOXES) !== 0 ? irradianceGridWgsl(text, false, gridCell() + PROBE_BOXES_WGSL) : gridReceiverText(text, frame);
}

export function createGpuProbeBoxes(device: GPUDevice, mem: GpuMemory, source: ProbeBoxesSource, forward?: ForwardPipelines): GpuIrradianceGrid {
  let packed: PackedIrradianceGrid | undefined;
  const grid = createGpuIrradianceGrid(device, mem, { ...source, pack: () => (packed = source.pack()) });
  if (grid.buffer === undefined) return grid;
  if (forward !== undefined) forward.irradianceText = receiverText;
  // Nothing is left to upload: this fills the boxes' own figures.
  packed!.flush(() => {}, grid.caps);
  return { ...grid, mode: FRAME_IRRADIANCE_GRID | FRAME_IRRADIANCE_BOXES };
}
