// truth.ts on WebGPU, on the engine's own device: the same placements, reverse-Z as the engine draws them.

import { create } from '../../src/core/math/mat4.ts';
import type { FrameArrays, Scene } from '../shared/types.ts';
import { jitteredViewProj, truthBatches, type TruthPass } from './truth.ts';

const SHADER = `
struct View { viewProj: mat4x4f }
struct Surface { cutoff: f32 }
@group(0) @binding(0) var<uniform> view: View;
@group(1) @binding(0) var<uniform> surface: Surface;
@group(1) @binding(1) var map: texture_2d<f32>;
@group(1) @binding(2) var filtered: sampler;
struct Vertex {
  @location(0) position: vec3f,
  @location(1) uv: vec2f,
  @location(2) place: vec4f,
  @location(3) rotation: vec4f,
  @location(4) id: u32,
}
struct Fragment { @builtin(position) clip: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat) id: u32 }
struct Out { @location(0) id: u32, @location(1) depth: f32 }
@vertex fn vs(v: Vertex) -> Fragment {
  var p = v.position * v.place.w;
  p += 2.0 * cross(v.rotation.xyz, cross(v.rotation.xyz, p) + v.rotation.w * p);
  return Fragment(view.viewProj * vec4f(p + v.place.xyz, 1.0), v.uv, v.id);
}
@fragment fn fs(f: Fragment) -> Out {
  let alpha = textureSampleLevel(map, filtered, f.uv, 0.0).a;
  if (surface.cutoff > 0.0 && alpha < surface.cutoff) { discard; }
  // A fragment's position.w is 1 / w of the clip position: w is the distance along the view axis.
  return Out(f.id, 1.0 / f.clip.w);
}`;

export function createGpuTruthPass(device: GPUDevice, scene: Scene, arrays: FrameArrays, width: number, height: number): TruthPass {
  const module = device.createShaderModule({ code: SHADER });
  const attribute = (arrayStride: number, stepMode: GPUVertexStepMode, ...attributes: GPUVertexAttribute[]): GPUVertexBufferLayout =>
    ({ arrayStride, stepMode, attributes });
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module, entryPoint: 'vs', buffers: [
        attribute(12, 'vertex', { shaderLocation: 0, offset: 0, format: 'float32x3' }),
        attribute(8, 'vertex', { shaderLocation: 1, offset: 0, format: 'float32x2' }),
        attribute(32, 'instance', { shaderLocation: 2, offset: 0, format: 'float32x4' }, { shaderLocation: 3, offset: 16, format: 'float32x4' }),
        attribute(4, 'instance', { shaderLocation: 4, offset: 0, format: 'uint32' }),
      ],
    },
    fragment: { module, entryPoint: 'fs', targets: [{ format: 'r32uint' }, { format: 'r32float' }] },
    primitive: { cullMode: 'back' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  });
  const owned: (GPUBuffer | GPUTexture)[] = [];
  const buffer = (data: ArrayBufferView<ArrayBufferLike>, usage: number): GPUBuffer => {
    const b = device.createBuffer({ size: Math.ceil(data.byteLength / 4) * 4, usage: usage | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
    new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    b.unmap();
    owned.push(b);
    return b;
  };
  const texture = (size: [number, number], format: GPUTextureFormat, usage: number): GPUTexture => {
    const t = device.createTexture({ size, format, usage });
    owned.push(t);
    return t;
  };
  const maps = scene.textures.map(t => {
    const map = texture([t.width, t.height], 'rgba8unorm', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    device.queue.writeTexture({ texture: map }, t.pixels as Uint8Array<ArrayBuffer>, { bytesPerRow: t.width * 4 }, [t.width, t.height]);
    return map;
  });
  const white = texture([1, 1], 'rgba8unorm', GPUTextureUsage.TEXTURE_BINDING);
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  const viewData = create() as Float32Array<ArrayBuffer>;
  const viewBuffer = buffer(viewData, GPUBufferUsage.UNIFORM);
  const viewGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: viewBuffer } }] });
  const batches = truthBatches(scene).map(t => {
    const mesh = scene.meshes[t.mesh], m = scene.materials[t.material];
    const cutoff = buffer(Float32Array.of(m.alpha?.mode === 'mask' ? m.alpha.cutoff : -1, 0, 0, 0), GPUBufferUsage.UNIFORM);
    return {
      source: t,
      positions: buffer(mesh.positions, GPUBufferUsage.VERTEX), uvs: buffer(mesh.uvs, GPUBufferUsage.VERTEX),
      indices: buffer(mesh.indices, GPUBufferUsage.INDEX), format: (mesh.indices instanceof Uint32Array ? 'uint32' : 'uint16') as GPUIndexFormat,
      indexCount: mesh.indices.length, places: buffer(t.trs, GPUBufferUsage.VERTEX), ids: buffer(t.ids, GPUBufferUsage.VERTEX),
      group: device.createBindGroup({
        layout: pipeline.getBindGroupLayout(1), entries: [
          { binding: 0, resource: { buffer: cutoff } },
          { binding: 1, resource: (m.map === undefined ? white : maps[m.map]).createView() },
          { binding: 2, resource: sampler },
        ],
      }),
    };
  });
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const idTarget = texture([width, height], 'r32uint', usage), depthTarget = texture([width, height], 'r32float', usage);
  const zBuffer = texture([width, height], 'depth32float', GPUTextureUsage.RENDER_ATTACHMENT);
  const bytesPerRow = Math.ceil(width * 4 / 256) * 256;

  return {
    async render(proj, view, jitter) {
      device.queue.writeBuffer(viewBuffer, 0, jitteredViewProj(viewData, proj, view, jitter, width, height) as Float32Array<ArrayBuffer>);
      for (const b of batches) {
        const { first, trs, ids } = b.source;
        if (first === null) continue;
        trs.set(arrays.instanceTrs.subarray(first * 8, (first + ids.length) * 8));
        device.queue.writeBuffer(b.places, 0, trs);
      }
      const encoder = device.createCommandEncoder();
      const target = (t: GPUTexture): GPURenderPassColorAttachment =>
        ({ view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] });
      const pass = encoder.beginRenderPass({
        colorAttachments: [target(idTarget), target(depthTarget)],
        depthStencilAttachment: { view: zBuffer.createView(), depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, viewGroup);
      for (const b of batches) {
        pass.setBindGroup(1, b.group);
        pass.setVertexBuffer(0, b.positions);
        pass.setVertexBuffer(1, b.uvs);
        pass.setVertexBuffer(2, b.places);
        pass.setVertexBuffer(3, b.ids);
        pass.setIndexBuffer(b.indices, b.format);
        pass.drawIndexed(b.indexCount, b.source.ids.length);
      }
      pass.end();
      const maps_ = [idTarget, depthTarget].map(t => {
        const map = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        encoder.copyTextureToBuffer({ texture: t }, { buffer: map, bytesPerRow }, [width, height]);
        return map;
      });
      device.queue.submit([encoder.finish()]);
      await Promise.all(maps_.map(m => m.mapAsync(GPUMapMode.READ)));
      const id = new Uint32Array(width * height), depth = new Float32Array(width * height);
      const [idRows, depthRows] = maps_.map(m => m.getMappedRange());
      for (let y = 0; y < height; y++) {
        id.set(new Uint32Array(idRows, y * bytesPerRow, width), y * width);
        depth.set(new Float32Array(depthRows, y * bytesPerRow, width), y * width);
      }
      for (const m of maps_) m.destroy();
      return { depth, id };
    },
    destroy() { for (const r of owned) r.destroy(); },
  };
}
