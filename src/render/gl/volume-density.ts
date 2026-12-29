import { checkOpen, type GlOwner, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { checkVolumeGridSize, VolumeDensityLayout, type VolumeDensityRegion, type VolumeGridSize } from '../volume-density.ts';

export interface GlVolumeDensity {
  readonly texture: WebGLTexture;
  write(data: Uint8Array, region?: VolumeDensityRegion): number;
}

export function createGlVolumeDensity(owner: GlOwner, memory: GpuMemory, size: VolumeGridSize, repeat = false): GlVolumeDensity {
  const { gl } = owner, { width, height, depth } = size;
  const grid = { width, height, depth };
  if (!gl.isContextLost()) checkVolumeGridSize(grid, gl.getParameter(gl.MAX_3D_TEXTURE_SIZE));
  const { handle } = createGlTexture(owner, memory, {
    label: 'volume density', target: gl.TEXTURE_3D, internalFormat: gl.R8, width, height, layers: depth, bytesPerTexel: 1,
  });
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, wrap);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, wrap);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); // The renderer's texture upload convention.
  const upload = new VolumeDensityLayout();
  return {
    texture: handle,
    write(data, region) {
      checkOpen(memory, 'volume density');
      upload.set(grid, data, region);
      if (owner.lost) return 0;
      gl.bindTexture(gl.TEXTURE_3D, handle);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, upload.rowStride);
      try {
        if (upload.rowsPerImage > 0 || upload.depth === 1) {
          gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, upload.rowsPerImage);
          gl.texSubImage3D(gl.TEXTURE_3D, 0, upload.x, upload.y, upload.z, upload.width, upload.height, upload.depth,
            gl.RED, gl.UNSIGNED_BYTE, data, upload.offset);
        } else {
          for (let i = 0; i < upload.depth; i++) {
            gl.texSubImage3D(gl.TEXTURE_3D, 0, upload.x, upload.y, upload.z + i, upload.width, upload.height, 1,
              gl.RED, gl.UNSIGNED_BYTE, data, upload.offset + i * upload.sliceStride);
          }
        }
      } finally {
        gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      }
      return upload.bytes;
    },
  };
}
