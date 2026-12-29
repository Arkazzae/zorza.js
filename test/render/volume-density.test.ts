import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, releaseScope } from '../../src/gpu/resources.ts';
import { createGpuVolumeDensity } from '../../src/render/volume-density-webgpu.ts';
import { createGlVolumeDensity } from '../../src/render/gl/volume-density.ts';
import { VolumeDensityLayout } from '../../src/render/volume-density.ts';

const size = { width: 7, height: 5, depth: 3 };
const data = Uint8Array.from({ length: 44 }, (_, i) => i);

test('volume region layouts include offsets, byte strides and the unpadded last row', () => {
  const upload = new VolumeDensityLayout();
  upload.set(size, data, { x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 29 });
  assert.equal(upload.offset, 4);
  assert.equal(upload.rowsPerImage, 0);
  assert.equal(upload.bytes, 12);
  upload.set(size, data, { x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 24 });
  assert.equal(upload.rowsPerImage, 3);
  assert.throws(() => upload.set(size, data.subarray(0, 43), {
    x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 29,
  }), /truncated/);
  assert.throws(() => upload.set(size, data, { x: 5, y: 3, z: 1, width: 3, height: 2, depth: 2 }), /inside/);
});

test('WebGPU volume writes count actual texels and use a separate copy for non-row-aligned slices', () => {
  const globals = globalThis as Record<string, unknown>;
  globals.GPUTextureUsage ??= { TEXTURE_BINDING: 4, COPY_DST: 2 };
  const writes: unknown[][] = [];
  let destroyed = 0;
  let descriptor: GPUTextureDescriptor | undefined;
  const device = {
    limits: { maxTextureDimension3D: 32 },
    createTexture(desc: GPUTextureDescriptor) {
      descriptor = desc;
      return { createView: () => ({}), destroy: () => { destroyed++; } };
    },
    queue: {
      writeTexture({ origin }: { origin: GPUOrigin3DDict }, bytes: Uint8Array,
        layout: GPUTexelCopyBufferLayout, extent: GPUExtent3DDict) {
        writes.push([{ ...origin }, bytes, { ...layout }, { ...extent }]);
      },
    },
  } as unknown as GPUDevice;
  const memory = createMemory();
  const grid = createGpuVolumeDensity(device, memory, size);
  assert.equal(descriptor?.dimension, '3d');
  assert.equal(descriptor?.format, 'r8unorm');
  assert.equal(memory.textureBytes, 105);
  assert.equal(grid.write(data, { x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 29 }), 12);
  assert.deepEqual(writes, [1, 2].map((z, i) => [
    { x: 4, y: 3, z }, data, { offset: 4 + 29 * i, bytesPerRow: 8, rowsPerImage: 2 },
    { width: 3, height: 2, depthOrArrayLayers: 1 },
  ]));
  assert.equal(grid.write(new Uint8Array(105)), 105);
  assert.deepEqual(writes[2]?.[3], { width: 7, height: 5, depthOrArrayLayers: 3 });
  assert.throws(() => createGpuVolumeDensity(device, memory, { ...size, depth: 33 }), /device texture limit/);
  releaseScope(memory);
  assert.equal(destroyed, 1);
  assert.equal(memory.textureBytes, 0);
});

test('WebGL volume writes restore unpack state after non-row-aligned slice copies', () => {
  const writes: unknown[][] = [];
  const pixelStore = new Map<number, number>();
  const gl = {
    createTexture: () => ({}),
    deleteTexture: () => {},
    bindTexture: () => {},
    texStorage3D: () => {},
    texParameteri: () => {},
    getParameter: () => 32,
    isContextLost: () => false,
    pixelStorei: (field: number, value: number) => { pixelStore.set(field, value); },
    texSubImage3D: (...args: unknown[]) => { writes.push(args); },
    TEXTURE_3D: 1, TEXTURE_2D_ARRAY: 2, TEXTURE_CUBE_MAP: 3, R8: 4, RED: 5, UNSIGNED_BYTE: 6,
    UNPACK_ALIGNMENT: 7, UNPACK_ROW_LENGTH: 8, UNPACK_IMAGE_HEIGHT: 9,
  } as unknown as WebGL2RenderingContext;
  const memory = createMemory();
  const grid = createGlVolumeDensity({ gl, lost: false }, memory, size);
  assert.equal(memory.textureBytes, 105);
  assert.equal(grid.write(data, { x: 4, y: 3, z: 1, width: 3, height: 2, depth: 2, byteOffset: 4, bytesPerRow: 8, bytesPerSlice: 29 }), 12);
  assert.deepEqual(writes, [1, 2].map((z, i) => [
    gl.TEXTURE_3D, 0, 4, 3, z, 3, 2, 1, gl.RED, gl.UNSIGNED_BYTE, data, 4 + i * 29,
  ]));
  assert.equal(pixelStore.get(gl.UNPACK_ALIGNMENT), 1);
  assert.equal(pixelStore.get(gl.UNPACK_ROW_LENGTH), 0);
  assert.equal(pixelStore.get(gl.UNPACK_IMAGE_HEIGHT), 0);
  releaseScope(memory);
  assert.equal(memory.textureBytes, 0);
});
