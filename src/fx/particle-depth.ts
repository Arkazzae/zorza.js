// Soft particles with one sample on WebGPU: part A's depth is the attachment part B goes on drawing into, so it is
// copied between the parts. The copy rides on the scene's between-parts reader, the one scene-depth.ts gives hooks, which
// it keeps calling and whose copy it shares; a scene without such hooks gets a copy of its own here. Nothing of that
// module is imported: a second importer would cut the chunks of every 3D page apart. With MSAA the depth is resolved
// anyway (forward-pass.ts).

import { createTexture } from '../gpu/resources-webgpu.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { DEPTH_FORMAT } from '../render/forward-pipelines.ts';
import type { RenderScene, Renderer } from '../render/renderer.ts';
import type { DepthCopy, SceneDepth } from '../render/scene-depth.ts';
import type { RenderTargets } from '../render/targets.ts';
import type { ParticleSystem } from './particles.ts';

/** Makes `scene` copy the depth on frames with a soft particle in view; returns the reader of this frame's copy. */
export function softDepth(r: Renderer, rs: RenderScene, system: ParticleSystem): () => GPUTextureView {
  const hooks = rs.depth, encode = system.encode;
  const copy = hooks?.copy ?? ownCopy(r.device);
  let reading: SceneDepth | undefined, fades = false, view: GPUTextureView;
  const self: SceneDepth = {
    frame(scene) {
      reading = hooks?.frame(scene);
      // Not in a capture, which has no particles, nor in a clipped view, which swaps `encode` to draw them hard.
      fades = scene.effects === system && system.wantsDepth && system.encode === encode && !scene.split.skipBlended
        && r.knobs.opaqueColor === 'exact';
      return fades ? self : reading;
    },
    encode(encoder, t, pass) {
      reading?.encode(encoder, t, pass);
      if (!fades) return;
      view = copy(encoder, t, pass.volumeMemory ?? rs.mem);
      // Part A's depth is there for the late draws, as after a resolve.
      pass.opaqueDepth = true;
    },
    bind(scene) { hooks?.bind(scene); },
    copy,
  };
  rs.depth = self;
  return () => view;
}

/** One copy for each set of targets, made again when their depth is (a resize). One caller a frame. */
function ownCopy(device: GPUDevice): DepthCopy {
  const copies = new WeakMap<RenderTargets, {
    memory: GpuMemory; view: GPUTextureView; from: GPUTexelCopyTextureInfo; to: GPUTexelCopyTextureInfo; size: GPUExtent3DDict;
  }>();
  return (encoder, t, memory) => {
    const source = t.depth!;
    let c = copies.get(t);
    if (c?.from.texture !== source) {
      if (c !== undefined) release(c.memory, c.to.texture);
      const size = { width: source.width, height: source.height };
      const texture = createTexture(device, memory, {
        label: 'scene depth (copy)', size, format: DEPTH_FORMAT, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      }, true);
      c = { memory, view: texture.createView(), from: { texture: source }, to: { texture }, size };
      copies.set(t, c);
    }
    encoder.copyTextureToTexture(c.from, c.to, c.size);
    return c.view;
  };
}
