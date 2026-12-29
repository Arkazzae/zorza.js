// WebGL 2 twin of ../probe-boxes-webgpu.ts.

import { PROBE_BOXES_GLSL } from '../../../shaders/gl/probe-boxes.glsl.ts';
import { gridCell, irradianceGridGlsl } from '../../../shaders/gl/irradiance-grid.glsl.ts';
import type { PackedIrradianceGrid } from '../irradiance-grid.ts';
import type { ProbeBoxesSource } from '../probe-boxes.ts';
import { gridTexts, prepareGlIrradianceGrid, type GlIrradianceGrid } from './irradiance-grid.ts';
import { GL_IRRADIANCE_BOXES, GL_IRRADIANCE_GRID } from './program-store.ts';
import type { GlPrograms } from './programs.ts';

/** Serves grid scenes of the same context too: they share the program store and this one object. */
const texts: NonNullable<GlPrograms['irradianceText']> = {
  fragment(gl, text, options, hookTextures) {
    // The grid's text runs first for its sampler check, which holds for boxes as well: one unit either way.
    const grid = gridTexts.fragment(gl, text, options, hookTextures);
    return (options.irradianceGrid! & GL_IRRADIANCE_BOXES) !== 0 ? irradianceGridGlsl(text, false, gridCell() + PROBE_BOXES_GLSL) : grid;
  },
  bind: gridTexts.bind,
};

export function prepareGlProbeBoxes(...args: Parameters<typeof prepareGlIrradianceGrid>): GlIrradianceGrid {
  const [record, mem, desc, programs, ...rest] = args;
  const source = desc as ProbeBoxesSource;
  let packed: PackedIrradianceGrid | undefined;
  const grid = prepareGlIrradianceGrid(record, mem, { ...source, pack: () => (packed = source.pack()) }, programs, ...rest);
  if (!grid.caps.supported) return grid;
  programs.irradianceText = texts;
  // Nothing is left to upload: this fills the boxes' own figures.
  packed!.flush(() => {}, grid.caps);
  return { ...grid, mode: GL_IRRADIANCE_GRID | GL_IRRADIANCE_BOXES };
}
