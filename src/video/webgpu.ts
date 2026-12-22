// zorzajs/video on WebGPU: level 0 is written by copyExternalImageToTexture and each lower level drawn from the one
// above with the engine's mip pipeline, through bind groups and pass descriptors made once, as a playing video does
// this each frame.

import type { Renderer } from '../render/renderer.ts';
import type { VideoPicture } from './index.ts';

/** Writes pictures of the texture's size into `texture`; false while the mip pipeline is not compiled yet. */
export function createCopy(r: Renderer, texture: GPUTexture): (picture: VideoPicture) => boolean {
  const { device, mips } = r;
  const level = (mip: number): GPUTextureView => texture.createView({ baseMipLevel: mip, mipLevelCount: 1 });
  const steps = Array.from({ length: texture.mipLevelCount - 1 }, (_, k) => ({
    group: device.createBindGroup({ layout: mips.layout, entries: [{ binding: 0, resource: level(k) }, { binding: 1, resource: mips.sampler }] }),
    pass: { colorAttachments: [{ view: level(k + 1), loadOp: 'clear', storeOp: 'store' }] } as GPURenderPassDescriptor,
  }));
  const external: { source: VideoPicture } = { source: null as unknown as VideoPicture };
  const into = { texture }, extent = [texture.width, texture.height];
  return (picture) => {
    const pipeline = mips.pipelines.get(texture.format);
    if (steps.length > 0 && pipeline === undefined) return false;
    external.source = picture;
    try {
      device.queue.copyExternalImageToTexture(external, into, extent);
    } finally {
      external.source = null as unknown as VideoPicture;
    }
    if (steps.length === 0) return true;
    const encoder = device.createCommandEncoder({ label: 'video mips' });
    for (const step of steps) {
      const pass = encoder.beginRenderPass(step.pass);
      pass.setPipeline(pipeline!);
      pass.setBindGroup(0, step.group);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([encoder.finish()]);
    return true;
  };
}
