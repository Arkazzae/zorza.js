import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';
import type { TriangleBatch, MeshDraw } from './mesh.ts';

const shader = /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
@group(0) @binding(1) var nearest: sampler;
@group(1) @binding(0) var source: texture_2d<f32>;
struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) tint: vec4f,
}
@vertex
fn vertex(@location(0) world: vec2f, @location(1) uv: vec2f, @location(2) tint: vec4f) -> Vertex {
  return Vertex(vec4f(world*camera.xy+camera.zw,0,1),uv,tint);
}
@fragment
fn fragment(i: Vertex) -> @location(0) vec4f {
  let c = textureSampleLevel(source,nearest,i.uv,0.) * i.tint;
  return vec4f(c.rgb*c.a,c.a);
}
`;

async function compile(base: GpuBase2D) {
  const { device } = base.gpu;
  const label = '2d triangles', module = device.createShaderModule({ label, code: shader });
  const alpha: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
  const make = (format: GPUTextureFormat) => compilePipeline(device, label, {
    layout: base.quads.layout,
    vertex: { module, entryPoint: 'vertex', buffers: [
      { arrayStride: 8, attributes: [{ shaderLocation: 0, format: 'float32x2', offset: 0 }] },
      { arrayStride: 8, attributes: [{ shaderLocation: 1, format: 'float32x2', offset: 0 }] },
      { arrayStride: 16, attributes: [{ shaderLocation: 2, format: 'float32x4', offset: 0 }] },
    ] },
    fragment: { module, entryPoint: 'fragment', targets: [{ format, blend: { color: alpha, alpha } }] },
  });
  const canvas = make(base.format);
  const [main, target, glow] = await Promise.all([canvas,
    base.options.renderTargets && base.format !== 'rgba8unorm-srgb' ? make('rgba8unorm-srgb') : canvas,
    base.options.bloom ? make('rgba16float') : canvas, checkShader(module, label, shader)]);
  return { main, target, glow };
}

const pipelines = new WeakMap<GpuBase2D, ReturnType<typeof compile>>();

export async function prepare(base: GpuBase2D, mem: GpuMemory, mesh: TriangleBatch): Promise<MeshDraw> {
  if (base.mem.released) throw base.destroyed();
  let pending = pipelines.get(base);
  if (!pending) {
    pending = compile(base);
    pipelines.set(base, pending);
    pending.catch(() => pipelines.delete(base));
  }
  const pipeline = await pending, device = base.gpu.device;
  if (mem.released) throw base.destroyed();
  if (base.gpu.lost) throw base.lost();
  const buffers: GPUBuffer[] = [];
  const uvOffset = mesh.coords ? mesh.positions.byteLength : 0;
  for (let k = 0; k < 4; k++) {
    const data = k === 0 && mesh.coords ? mesh.coords : mesh.streams[k];
    buffers.push(k === 1 && uvOffset ? buffers[0] : createBuffer(device, mem, '2d mesh', data.byteLength,
      GPUBufferUsage.COPY_DST | (k === 3 ? GPUBufferUsage.INDEX : GPUBufferUsage.VERTEX)));
  }
  return {
    draw(m, _projection, _y, pass, target, bloom) {
      let bytes = 0;
      const coords = (m.mask & 3) === 3 ? m.coords : undefined;
      if (coords) {
        device.queue.writeBuffer(buffers[0], 0, coords.buffer, coords.byteOffset, coords.byteLength);
        bytes = coords.byteLength;
      }
      for (let k = coords ? 2 : 0; k < 4; k++) if (m.mask & (1 << k)) {
        const a = m.streams[k];
        device.queue.writeBuffer(buffers[k], k === 1 ? uvOffset : 0, a.buffer, a.byteOffset, a.byteLength);
        bytes += a.byteLength;
      }
      pass!.setPipeline(bloom ? pipeline.glow : target ? pipeline.target : pipeline.main);
      pass!.setBindGroup(0, base.frameGroup);
      pass!.setBindGroup(1, (m.source as GpuTextureRecord).group!);
      pass!.setVertexBuffer(0, buffers[0]);
      pass!.setVertexBuffer(1, buffers[1], uvOffset);
      pass!.setVertexBuffer(2, buffers[2]);
      pass!.setIndexBuffer(buffers[3], 'uint32');
      pass!.drawIndexed(m.indexCount);
      return bytes;
    },
  };
}
