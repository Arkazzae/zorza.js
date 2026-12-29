import type { ForwardGlslOptions } from '../../../shaders/gl/forward.glsl.ts';
import { fail } from '../../core/assert.ts';
import type { FeatureTable } from '../forward-variants.ts';
import { fragmentSamplers, hookSamplers, GL_IRRADIANCE_GRID, GL_IRRADIANCE_SET, planVariant, type GlPrograms } from './programs.ts';
import { bindGlIrradianceGrid, irradianceGridGlsl, UNIT_IRRADIANCE_GRID } from '../../../shaders/gl/irradiance-grid.glsl.ts';
import type { Gl } from '../../gpu/gl.ts';
import type { GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { gridCaps, packIrradianceField, unsupportedIrradianceGrid, type IrradianceGridSource, type IrradianceGridResource } from '../irradiance-grid.ts';

export interface GlIrradianceGrid extends IrradianceGridResource {
  readonly mode?: number;
  bind?(): void;
}

const WIDTH = 256;

export function createGlIrradianceGrid(record: Gl, mem: GpuMemory, desc: IrradianceGridSource, rejected?: string): GlIrradianceGrid {
  const packed = packIrradianceField(desc);
  const { gl, caps: device } = record;
  const height = Math.ceil(packed.data.length / 4 / WIDTH);
  if (rejected !== undefined) return unsupportedIrradianceGrid(packed, rejected);
  const limit = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) <= UNIT_IRRADIANCE_GRID || device.maxTextureSize < WIDTH
    ? 0 : WIDTH * device.maxTextureSize * 16;
  if (limit < WIDTH * height * 16) {
    return unsupportedIrradianceGrid(packed, 'probe texture or sampler unit exceeds this device’s WebGL 2 limits', limit);
  }
  gl.activeTexture(gl.TEXTURE0 + UNIT_IRRADIANCE_GRID);
  const texture = createGlTexture(record, mem, {
    label: 'irradiance grid', width: WIDTH, height, internalFormat: gl.RGBA32F, bytesPerTexel: 16,
  }, 'buffer');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const caps = gridCaps(packed, WIDTH * height * 16, limit);
  const bind = (): void => {
    gl.activeTexture(gl.TEXTURE0 + UNIT_IRRADIANCE_GRID);
    gl.bindTexture(gl.TEXTURE_2D, texture.handle);
    gl.bindSampler(UNIT_IRRADIANCE_GRID, null);
  };
  const upload = (first: number, end: number): void => {
    bind();
    let from = first / 4;
    const stop = end / 4;
    while (from < stop) {
      const x = from % WIDTH, y = Math.floor(from / WIDTH);
      const rows = x === 0 ? Math.max(1, Math.floor((stop - from) / WIDTH)) : 1;
      const pixels = rows > 1 ? WIDTH : Math.min(stop - from, WIDTH - x);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, pixels, rows, gl.RGBA, gl.FLOAT, packed.data, from * 4);
      from += pixels * rows;
    }
    caps.uploadBytes += (end - first) * 4;
  };
  upload(0, packed.data.length);
  return {
    caps, bind, mode: GL_IRRADIANCE_GRID | (packed.ends ? GL_IRRADIANCE_SET : 0),
    update(desc) {
      packed.write(desc);
      caps.activeGrids = packed.active;
      packed.flush(upload, caps);
    },
  };
}


function fitsSamplerBudget(options: ForwardGlslOptions, hookTextures: number, limit: number): boolean {
  return !options.irradianceGrid || fragmentSamplers(options, hookTextures) + 1 <= limit;
}

export const gridTexts: NonNullable<GlPrograms['irradianceText']> = {
  fragment(gl, text, options, hookTextures) {
    if (!fitsSamplerBudget(options, hookTextures, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)) && !gl.isContextLost()) {
      fail('irradianceGrid: this material exceeds the device’s WebGL 2 fragment sampler limit');
    }
    return irradianceGridGlsl(text, (options.irradianceGrid! & GL_IRRADIANCE_SET) !== 0);
  },
  bind: bindGlIrradianceGrid,
};

/** As `prepareGlIrradianceGrid`; probe boxes bring the code that makes theirs. */
export function loadGlIrradianceGrid(...args: Parameters<typeof prepareGlIrradianceGrid>): GlIrradianceGrid | Promise<GlIrradianceGrid> {
  const desc = args[2];
  return 'load' in desc ? desc.load('webgl2').then(create => create(...args)) : prepareGlIrradianceGrid(...args);
}

export function prepareGlIrradianceGrid(record: Gl, mem: GpuMemory, desc: IrradianceGridSource, programs: GlPrograms, features: FeatureTable,
  variants: readonly number[], custom: boolean, mode: number): GlIrradianceGrid {
  const { gl } = record;
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  const fits = variants.every(variant => {
    const { forward, hook } = planVariant(programs, features, variant, 'irradianceGrid', custom, mode | GL_IRRADIANCE_GRID);
    return fitsSamplerBudget(forward, hookSamplers(hook), limit);
  });
  const grid = createGlIrradianceGrid(record, mem, desc, fits ? undefined : `irradiance grid requires more than ${limit} WebGL 2 fragment samplers`);
  if (grid.caps.supported) programs.irradianceText ??= gridTexts;
  return grid;
}
