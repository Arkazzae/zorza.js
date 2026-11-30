// A fake GPU device and fake scene content for the dynamic-set and shadow
// tests that run under node --test (no WebGPU): buffers and textures are plain
// objects, writeBuffer only counts calls and bytes, so it allocates nothing itself.

import type { MeshArena } from '../../src/render/meshes.ts';
import type { MaterialSet } from '../../src/render/materials.ts';
import * as mat4 from '../../src/core/math/mat4.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
g.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

export interface CountingDevice {
  device: GPUDevice;
  /** writeBuffer calls and bytes per buffer label, and buffers created. */
  counts: { writes: number; bytes: number; buffers: number; transformBytes: number; recordBytes: number; orderBytes: number };
}

export function countingDevice(): CountingDevice {
  // −0 gives the fields a double representation from the start: byte totals pass 2^31 in long runs, and an
  // integer field would then deoptimise every function this writeBuffer is inlined into.
  const counts = { writes: -0, bytes: -0, buffers: 0, transformBytes: -0, recordBytes: -0, orderBytes: -0 };
  const device = {
    createBuffer: (d: { label: string; size: number }) => { counts.buffers++; return { label: d.label, size: d.size, destroy() {} }; },
    createBindGroup: () => ({}),
    // For the shadow atlases (shadow-maps.ts): nothing is drawn, only views are taken.
    createTexture: (d: { label: string }) => ({ label: d.label, createView: () => ({}), destroy() {} }),
    queue: {
      writeBuffer: (buffer: { label: string }, _offset: number, _data: unknown, _dataOffset: number, size: number) => {
        counts.writes++;
        counts.bytes += size;
        const l = buffer.label;
        if (l === 'dynamic transforms') counts.transformBytes += size;
        else if (l === 'dynamic records') counts.recordBytes += size;
        else if (l === 'dynamic draw order') counts.orderBytes += size;
      },
    },
  };
  return { device: device as unknown as GPUDevice, counts };
}

/**
 * Meshes with the given submesh counts; geometry i has 3·(i + 1)·4 indices.
 * Submeshes listed in `blend` (geometry indices) use material 1 (blended),
 * the rest material 0 (opaque). Unit bounding spheres at the origin.
 */
export function fakeContent(submeshes: number[], blend: number[] = []): { arena: MeshArena; materials: MaterialSet } {
  const meshes = submeshes.length;
  const geometries = submeshes.reduce((a, b) => a + b, 0);
  const firstGeometry = new Uint32Array(meshes);
  for (let m = 1; m < meshes; m++) firstGeometry[m] = firstGeometry[m - 1] + submeshes[m - 1];
  const material = new Uint32Array(geometries);
  for (const gi of blend) material[gi] = 1;
  const indexCount = new Uint32Array(geometries);
  for (let i = 0; i < geometries; i++) indexCount[i] = 12 * (i + 1);
  const arena = {
    submeshCount: Uint16Array.from(submeshes),
    firstGeometry,
    geometry: { count: geometries, material, layout: new Uint8Array(geometries), indexCount },
    meshInfo: new Float32Array(meshes * 12).fill(1),
    bounds: new Float32Array(meshes * 4).map((_, i) => (i % 4 === 3 ? 1 : 0)),
    cullRadius: new Float32Array(meshes).fill(1),
    uploaded: new Uint8Array(meshes).fill(1),
    meshLayout: new Uint8Array(meshes),
  } as unknown as MeshArena;
  const materials = {
    alphaOf: new Uint8Array([0, 2]), doubleSidedOf: new Uint8Array(2), texturesOf: new Uint8Array(2), bindGroupOf: new Uint16Array([0, 1]), bindGroups: [{}, {}],
  } as unknown as MaterialSet;
  return { arena, materials };
}

/**
 * fakeContent's two materials and three more to override with: 2 is opaque with a texture set of
 * its own (another state key than material 0's), 3 alpha-tests material 0's texture set (mask),
 * 4 is opaque on material 0's texture set (material 0's state key, another material).
 */
export function fakeMaterials(): MaterialSet {
  return {
    alphaOf: new Uint8Array([0, 2, 0, 1, 0]), doubleSidedOf: new Uint8Array(5), texturesOf: new Uint8Array(5),
    bindGroupOf: new Uint16Array([0, 1, 2, 0, 0]), bindGroups: [{}, {}, {}],
  } as unknown as MaterialSet;
}

/** Frustum planes of a 90° camera at (0, 0, eyeZ) looking at the origin. */
export function frustum(eyeZ = 10): Float32Array {
  const view = mat4.lookAt(mat4.create(), [0, 0, eyeZ], [0, 0, 0], [0, 1, 0]);
  const proj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 0.1);
  return mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), proj, view));
}
