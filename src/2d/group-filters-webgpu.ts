import { withErrorScope } from '../gpu/gpu.ts';
import { checkShader, compilePipeline } from '../gpu/pipeline-compile.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { release } from '../gpu/resources.ts';
import type { Step, FilterPass } from './group-filters.ts';
import type { TextureRecord } from './scene.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';

const bodies = {
  blur: `let d=vec2i(params[0].xy);
    return sampleAt(p)*.250301+(sampleAt(p-d)+sampleAt(p+d))*.221461+(sampleAt(p-2*d)+sampleAt(p+2*d))*.153388;`,
  matrix: `var c=sampleAt(p-vec2i(params[5].xy));
    if c.a>0. { c=vec4f(c.rgb/c.a,c.a); }
    let m=clamp(mat4x4f(params[0],params[1],params[2],params[3])*c+params[4],vec4f(0.),vec4f(1.));
    return vec4f(m.rgb*m.a,m.a);`,
  offset: `let d=(textureLoad(field,p,0).rg-.5)*params[0].xy;
    return textureSampleLevel(source,linearSampler,(pos.xy+d-params[1].xy)/params[0].zw,0.);`,
};
const cache = new WeakMap<GPUDevice, Map<string, Promise<{ program: GPURenderPipeline; layout: GPUBindGroupLayout }>>>();

function pipeline(device: GPUDevice, kind: Step['kind'], last: boolean) {
  let programs = cache.get(device);
  if (!programs) cache.set(device, programs = new Map());
  const label = '2D filter ' + kind + Number(last);
  let pending = programs.get(label);
  if (!pending) {
    const code = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: array<vec4f,${kind === 'matrix' ? 6 : 5}>;
@group(0) @binding(2) var field: texture_2d<f32>;
@group(0) @binding(3) var linearSampler: sampler;
@vertex fn vertex(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let p=vec2f(vec2u((i<<1u)&2u,i&2u));
  return vec4f(p*2.-1.,0,1);
}
fn sampleAt(p:vec2i) -> vec4f {
  return textureLoad(source,clamp(p,vec2i(0),vec2i(textureDimensions(source))-1),0);
}
fn applyFilter(pos:vec4f) -> vec4f {
  let p=vec2i(pos.xy);
  ${bodies[kind]}
}
@fragment fn fragment(@builtin(position) pos:vec4f) -> @location(0) vec4f {
  let c=applyFilter(pos);
  ${last ? "if c.a==0. {return vec4f(0.);} return vec4f(c.rgb/c.a,c.a);" : "return c;"}
}`;
    pending = withErrorScope(device, label, async () => {
      const visibility = GPUShaderStage.FRAGMENT;
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility, texture: {} }, { binding: 1, visibility, buffer: {} },
      ];
      if (kind === 'offset') entries.push({ binding: 2, visibility, texture: {} }, { binding: 3, visibility, sampler: {} });
      const layout = device.createBindGroupLayout({ entries });
      const module = device.createShaderModule({ label, code });
      const [program] = await Promise.all([compilePipeline(device, label, {
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba8unorm-srgb' }] },
      }), checkShader(module, label, code)]);
      return { program, layout };
    });
    programs.set(label, pending);
    pending.catch(() => programs.delete(label));
  }
  return pending;
}

export async function prepare(base: GpuBase2D, step: Step, input: TextureRecord, output: TextureRecord, last: boolean): Promise<FilterPass> {
  const device = base.gpu.device;
  const { program, layout } = await pipeline(device, step.kind, last);
  if (base.mem.released) throw base.destroyed();
  if (base.gpu.lost) throw base.lost();
  const buffer = createBuffer(device, base.mem, '2D filter', step.data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  try {
    device.queue.writeBuffer(buffer, 0, step.data);
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: (input as GpuTextureRecord).view }, { binding: 1, resource: { buffer } },
    ];
    if (step.map) entries.push({ binding: 2, resource: (step.map as GpuTextureRecord).view },
      { binding: 3, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) });
    const group = device.createBindGroup({ layout, entries });
    const descriptor: GPURenderPassDescriptor = { colorAttachments: [
      { view: (output as GpuTextureRecord).view, loadOp: 'clear', storeOp: 'store' },
    ] };
    const shift = step.kind === 'matrix' ? 20 : 4;
    let shifted = false;
    return {
      draw(encoder) {
        const moved = !!(step.data[shift] || step.data[shift + 1]);
        if (shifted || moved) {
          shifted = true;
          device.queue.writeBuffer(buffer, shift * 4, step.data, shift, 2);
          shifted = moved;
        }
        const pass = encoder!.beginRenderPass(descriptor);
        pass.setPipeline(program);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
      },
      release() { release(base.mem, buffer); },
    };
  } catch (error) { release(base.mem, buffer); throw error; }
}
