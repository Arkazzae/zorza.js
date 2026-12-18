import { withErrorScope } from '../gpu/gpu.ts';
import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';
import { release } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { MaskPass } from './layer-mask.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';

const code = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var stencil: texture_2d<f32>;
@group(0) @binding(2) var<uniform> pose: array<vec4f,2>;
@vertex fn vertex(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let p=vec2f(vec2u((i<<1u)&2u,i&2u));
  return vec4f(p*2.-1.,0,1);
}
@fragment fn fragment(@builtin(position) p:vec4f) -> @location(0) vec4f {
  let d=p.xy-pose[0].xy;
  let r=pose[1];
  let q=vec2f(dot(d,r.xy),dot(d,vec2f(-r.y,r.x)))/pose[0].zw;
  let uv=q+.5;
  var a=0.;
  if all(uv>=vec2f(0)) && all(uv<vec2f(1)) {
    if r.z==2. {
      a=textureLoad(stencil,vec2i(uv*vec2f(textureDimensions(stencil))),0).a;
    } else {
      a=select(0.,1.,r.z==0. || dot(q,q)<=.25);
    }
  }
  var c=textureLoad(source,vec2i(p.xy),0);
  c.a*=select(a,1.-a,r.w==1.);
  return select(vec4f(0),c,c.a>0.);
}`;

const pipelines = new WeakMap<GpuBase2D, Promise<() => MaskPass>>();

export function prepare(base: GpuBase2D) {
  let ready = pipelines.get(base);
  if (!ready) {
    ready = compile(base);
    pipelines.set(base, ready);
    ready.catch(() => pipelines.delete(base));
  }
  return ready;
}

async function compile(base: GpuBase2D): Promise<() => MaskPass> {
  const { gpu, mem } = base, { device } = gpu, label = '2D layer mask';
  if (mem.released) throw base.destroyed();
  if (gpu.lost) throw base.lost();
  const pipeline = await withErrorScope(device, label, async () => {
    const module = device.createShaderModule({ label, code });
    const [compiled] = await Promise.all([compilePipeline(device, label, {
      layout: 'auto', vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba8unorm-srgb' }] },
    }), checkShader(module, label, code)]);
    return compiled;
  });
  const layout = pipeline.getBindGroupLayout(0);
  return () => {
    const buffer = createBuffer(device, mem, label, 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const attachment: GPURenderPassColorAttachment = { view: null!, loadOp: 'clear', storeOp: 'store' };
    const descriptor: GPURenderPassDescriptor = { label, colorAttachments: [attachment] };
    const commands: GPUCommandBuffer[] = [null!];
    let last: GPUTextureView, mask: GPUTextureView, group: GPUBindGroup;
    return {
      draw(source, alpha, output, words) {
        const a = (source as GpuTextureRecord).view, b = (alpha as GpuTextureRecord).view;
        if (last !== a || mask !== b) {
          group = device.createBindGroup({ layout, entries: [
            { binding: 0, resource: a }, { binding: 1, resource: b }, { binding: 2, resource: { buffer } },
          ] });
          last = a;
          mask = b;
        }
        device.queue.writeBuffer(buffer, 0, words);
        const encoder = device.createCommandEncoder();
        attachment.view = (output as GpuTextureRecord).view;
        const pass = encoder.beginRenderPass(descriptor);
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        commands[0] = encoder.finish();
        device.queue.submit(commands);
      },
      release() { release(mem, buffer); },
    };
  };
}
