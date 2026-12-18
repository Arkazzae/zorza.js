import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';
import type { PackedBlocks } from './many.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';

// Nearest RGBA sprites only. The block supplies four shared corners and one pose per instance.
const shader = /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
@group(0) @binding(1) var nearest: sampler;
@group(1) @binding(0) var source: texture_2d<f32>;
struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) tint: vec4f,
}
fn position(corner: vec4f, pose: vec3f) -> vec4f {
  let c = cos(pose.z);
  let s = sin(pose.z);
  let world = pose.xy + mat2x2f(c,s,-s,c) * corner.xy;
  return vec4f(world*camera.xy+camera.zw,0,1);
}
@vertex
fn vertex(@location(0) corner: vec4f, @location(1) tint: vec4f, @location(2) pose: vec3f) -> Vertex {
  return Vertex(position(corner,pose),corner.zw,tint);
}
@fragment
fn fragment(i: Vertex) -> @location(0) vec4f {
  let c = textureSampleLevel(source,nearest,i.uv,0.) * i.tint;
  return vec4f(c.rgb*c.a,c.a);
}
struct Plain {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}
@vertex
fn plainVertex(@location(0) corner: vec4f, @location(2) pose: vec3f) -> Plain {
  return Plain(position(corner,pose),corner.zw);
}
@fragment
fn plainFragment(i: Plain) -> @location(0) vec4f {
  let c = textureSampleLevel(source,nearest,i.uv,0.);
  return vec4f(c.rgb*c.a,c.a);
}
`;

export async function createBlockDraw(base: GpuBase2D): Promise<PackedBlocks['draw']> {
  const { gpu, quads, format, frameGroup } = base;
  if (base.mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  const label = '2d sprite blocks', module = gpu.device.createShaderModule({ label, code: shader });
  const alpha: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
  const attributes: GPUVertexAttribute[] = [
    { shaderLocation: 0, format: 'float32x4', offset: 0 },
    { shaderLocation: 1, format: 'float32x4', offset: 16 },
  ];
  const compile = (plain: boolean) => compilePipeline(gpu.device, plain ? label + ' plain' : label, {
    layout: quads.layout,
    vertex: { module, entryPoint: plain ? 'plainVertex' : 'vertex', buffers: [
      { arrayStride: 32, attributes: plain ? [attributes[0]] : attributes },
      { arrayStride: 12, stepMode: 'instance', attributes: [{ shaderLocation: 2, format: 'float32x3', offset: 0 }] },
    ] },
    primitive: { topology: 'triangle-strip' },
    fragment: { module, entryPoint: plain ? 'plainFragment' : 'fragment', targets: [{ format, blend: { color: alpha, alpha } }] },
  });
  const [pipeline, plain] = await Promise.all([compile(false), compile(true), checkShader(module, label, shader)]);
  if (base.mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  return (scene, _projection, pass) => {
    const buffer = scene.buffer as GPUBuffer;
    pass!.setPipeline(scene.packed?.plain ? plain : pipeline);
    pass!.setBindGroup(0, frameGroup);
    pass!.setVertexBuffer(1, buffer);
    for (let i = 0; i < scene.batchCount; i++) {
      const start = scene.batchStart[i], end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
      pass!.setVertexBuffer(0, buffer, scene.visible * 12 + i * 128);
      pass!.setBindGroup(1, (scene.batchTexture[i] as GpuTextureRecord).group!);
      pass!.draw(4, end - start, 0, start);
    }
  };
}
