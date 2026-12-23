import { createOpticalWebGpu } from './optical-webgpu.ts';
import type { OpticalDepthInput } from './optical-wgsl.ts';
import type { PostEffects } from './post-scene.ts';
import tonemap from '../../shaders/post-tonemap.wgsl.ts';
import { TONEMAP_NEUTRAL } from '../../src/render/material-layout.ts';

export interface OpticalPresentation {
  encode(encoder: GPUCommandEncoder, canvas: GPUTextureView, color: GPUTextureView, depth?: GPUTextureView): void;
  destroy(): void;
}

export async function createOpticalPresentation(
  device: GPUDevice, format: GPUTextureFormat, width: number, height: number, effects: PostEffects, depth?: OpticalDepthInput, flipY = false,
): Promise<OpticalPresentation> {
  if (effects.dof && !depth) throw new Error('S6 shared depth of field needs the adapter depth format');
  const filter = effects.bloom || effects.dof
    ? await createOpticalWebGpu(device, width, height, effects.bloom, effects.dof ? depth : undefined, flipY)
    : null;
  const label = 'S6 optics present';
  const shader = device.createShaderModule({ label, code: `
${tonemap}
@group(0) @binding(0) var source: texture_2d<f32>;
@vertex
fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var pos = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(pos[i], 0, 1);
}
@fragment
fn fragment(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let coord = ${flipY && !filter ? 'vec2i(i32(p.x), i32(textureDimensions(source).y) - 1 - i32(p.y))' : 'vec2i(p.xy)'};
  let color = textureLoad(source, coord, 0);
  return vec4f(sceneToDisplay(color.rgb, 1.0, ${TONEMAP_NEUTRAL}u), 1.0);
}
` });
  const bindLayout = device.createBindGroupLayout({
    label, entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }],
  });
  let pipeline: GPURenderPipeline;
  try {
    const errors = (await shader.getCompilationInfo()).messages.filter(message => message.type === 'error');
    if (errors.length) throw new Error(errors.map(message => message.message).join('\n'));
    pipeline = await device.createRenderPipelineAsync({
      label, layout: device.createPipelineLayout({ bindGroupLayouts: [bindLayout] }),
      vertex: { module: shader }, fragment: { module: shader, targets: [{ format }] },
    });
  } catch (error) {
    filter?.destroy();
    throw error;
  }
  let filterView = filter?.output.createView();
  let input: GPUTextureView | undefined, bindings: GPUBindGroup | undefined;
  let destroyed = false;
  return {
    encode(encoder, canvas, scene, depthView) {
      if (destroyed) throw new Error('S6 optical presentation is destroyed');
      filter?.encode(encoder, scene, depthView);
      const color = filterView ?? scene;
      if (input !== color) {
        input = color;
        bindings = device.createBindGroup({ label, layout: bindLayout, entries: [{ binding: 0, resource: color }] });
      }
      const pass = encoder.beginRenderPass({
        label, colorAttachments: [{ view: canvas, loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindings!);
      pass.draw(3);
      pass.end();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      filter?.destroy();
      input = filterView = undefined;
      bindings = undefined;
    },
  };
}
