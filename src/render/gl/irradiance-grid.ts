import { UNIT_IRRADIANCE_GRID } from '../../../shaders/gl/irradiance-grid.glsl.ts';
import type { Gl } from '../../gpu/gl.ts';
import { createGlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { packIrradianceGrid, unsupportedIrradianceGrid, type IrradianceGridDesc, type IrradianceGridResource } from '../irradiance-grid.ts';

export interface GlIrradianceGrid extends IrradianceGridResource {
  bind?(): void;
}

const WIDTH = 256;

export function createGlIrradianceGrid(record: Gl, mem: GpuMemory, desc: IrradianceGridDesc, rejected?: string): GlIrradianceGrid {
  const packed = packIrradianceGrid(desc);
  const { gl, caps: device } = record;
  const height = Math.ceil(packed.data.length / 4 / WIDTH);
  if (rejected !== undefined) return unsupportedIrradianceGrid(packed, rejected);
  if (gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) <= UNIT_IRRADIANCE_GRID || device.maxTextureSize < WIDTH || device.maxTextureSize < height) {
    return unsupportedIrradianceGrid(packed, 'probe texture or sampler unit exceeds this device’s WebGL 2 limits');
  }
  gl.activeTexture(gl.TEXTURE0 + UNIT_IRRADIANCE_GRID);
  const texture = createGlTexture(record, mem, {
    label: 'irradiance grid', width: WIDTH, height, internalFormat: gl.RGBA32F, bytesPerTexel: 16,
  }, 'buffer');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const caps = { supported: true, probes: packed.probes, visibility: packed.visibility, residentBytes: WIDTH * height * 16, uploadBytes: 0 };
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
    caps, bind,
    update(desc) {
      const [first, end] = packed.write(desc);
      upload(first, end);
    },
  };
}
