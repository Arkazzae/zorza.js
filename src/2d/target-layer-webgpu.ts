import { GPU_READ, QUAD_WGSL } from './quad-webgpu-shaders.ts';
import { withErrorScope } from '../gpu/gpu.ts';
import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';

import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';

const shader = (canvas: boolean, straight: boolean) => /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let p=vec2f(vec2u((i<<1u)&2u,i&2u));
  return vec4f(p*2.-1.,0,1);
}
@fragment fn fragment(@builtin(position) p:vec4f) -> @location(0) vec4f {
  let c=textureLoad(source,vec2i(p.xy),0);
  if c.a==0. { return vec4f(0.); }
  let rgb=${straight ? 'c.rgb' : 'clamp(c.rgb/c.a,vec3f(0.),vec3f(1.))'};
  return ${canvas ? 'vec4f(select(12.92*rgb,1.055*pow(rgb,vec3f(1./2.4))-.055,rgb>vec3f(.0031308))*c.a,c.a)' : 'vec4f(rgb,c.a)'};
}`;

export async function prepare(base: GpuBase2D, canvas = false, straight = false) {
  const { gpu, mem, quads } = base;
  if (mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  const { device } = gpu, label = straight ? '2D filtered layer to canvas' : '2D straight alpha';
  const pipeline = await withErrorScope(device, label, async () => {
    const source = shader(canvas, straight);
    const module = device.createShaderModule({ label, code: source });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [quads.textureLayout] });
    const [compiled] = await Promise.all([compilePipeline(device, label, {
      layout, vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint: 'fragment', targets: [{ format: canvas ? gpu.format : 'rgba8unorm-srgb' }] },
    }), checkShader(module, label, source)]);
    return compiled;
  });
  if (mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  const attachment: GPURenderPassColorAttachment = { view: null!, loadOp: 'clear', storeOp: 'store' };
  const descriptor: GPURenderPassDescriptor = { label, colorAttachments: [attachment] };
  return (scratch: GpuTextureRecord, view: GPUTextureView, encoder: GPUCommandEncoder, timing?: GPURenderPassTimestampWrites) => {
    attachment.view = view;
    descriptor.timestampWrites = timing;
    let pass: GPURenderPassEncoder;
    try { pass = encoder.beginRenderPass(descriptor); }
    finally { attachment.view = null!; }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, scratch.group!);
    pass.draw(3);
    pass.end();
  };
}

// Same stock vertex layout, with nearest reads of premultiplied texels.
export const layerShader = QUAD_WGSL.replace(GPU_READ, /* wgsl */ `
@group(1) @binding(0) var source: texture_2d<f32>;
fn readQuad(i:Vertex)->vec4f {
  let c=textureSampleLevel(source,nearest,i.uv,0.);
  return vec4f(min(c.rgb,vec3f(c.a))*i.tint.rgb,c.a)*i.tint.a;
}`);
