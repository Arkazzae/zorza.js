import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { quadAlpha, quadDescriptor } from './quad.ts';
import { GPU_READ } from './quad-webgpu-shaders.ts';
import type { GroupDraw } from './render-group.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';

// Form the local corner before projection to keep the same shared diagonal
// under a rotating root and avoid adding then subtracting the camera centre.
const shader = /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
@group(0) @binding(1) var nearest: sampler;
@group(2) @binding(0) var<uniform> pose: vec4f;
${GPU_READ}
struct Vertex {
  @builtin(position) position:vec4f,
  @location(0) uv:vec2f,
  @location(3) @interpolate(flat) r:vec4f,
  @location(1) @interpolate(flat) tint:vec4f,
}
@vertex
fn vertex(@builtin(vertex_index) i:u32, @location(0) a:vec4f, @location(1) b:vec4f,
  @location(2) d:vec2f, @location(3) tint:vec4f)->Vertex {
  let p=vec2f(vec2u(1u-(i>>1u),i&1u));
  let m=mat2x2f(pose.z,pose.w,-pose.w,pose.z);
  let corner=a.xy+a.zw*p.x+b.xy*p.y;
  let projection=mat3x3f(vec3f(camera.x,0,0),vec3f(0,camera.y,0),vec3f(camera.zw,1));
  let model=mat3x3f(vec3f(m[0],0),vec3f(m[1],0),vec3f(pose.xy,1));
  let clip=((projection*model)*vec3f(corner,1)).xy;
  return Vertex(vec4f(clip,0,1),b.zw+d*p,vec4f(b.zw,b.zw+d),tint);
}
@fragment
fn fragment(i:Vertex)->@location(0) vec4f { return readQuad(i); }`;

export async function createGroupDraw(base: GpuBase2D): Promise<GroupDraw> {
  const { gpu, quads, format, mem } = base, { device } = gpu;
  if (mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  const label = '2d render group', module = device.createShaderModule({ label, code: shader });
  const pose = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
  ] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [quads.frameLayout, quads.textureLayout, pose] });
  const descriptor = quadDescriptor(module, layout, format, { color: quadAlpha, alpha: quadAlpha });
  const [pipeline] = await Promise.all([compilePipeline(device, label, descriptor), checkShader(module, label, shader)]);
  if (mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  // One root per draw submission. Writes to this engine-owned buffer are ordered between submits.
  const buffer = createBuffer(device, mem, label, 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const group = device.createBindGroup({ layout: pose, entries: [{ binding: 0, resource: { buffer } }] });
  return (scene, _projection, transform, pass) => {
    device.queue.writeBuffer(buffer, 0, transform);
    pass!.setPipeline(pipeline);
    pass!.setBindGroup(0, base.frameGroup);
    pass!.setBindGroup(2, group);
    pass!.setVertexBuffer(0, scene.buffer as GPUBuffer);
    for (let i = 0; i < scene.batchCount; i++) {
      const start = scene.batchStart[i], end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
      pass!.setBindGroup(1, (scene.batchTexture[i] as GpuTextureRecord).group!);
      pass!.draw(4, end - start, 0, start);
    }
  };
}
