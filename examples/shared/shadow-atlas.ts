// Reads two scenes' shadow atlases back and compares them texel by texel (WebGPU): what the occlusion comparisons of
// examples/occlusion-check and bench/tracks use. A shadow map holds depth alone, so two casters at one depth give one
// value whichever is drawn first: there is no tie to allow for.

import type { Scene } from '../../src/engine.ts';

export interface ShadowAtlasDifference {
  /** Texels of both atlases (the sampled one and the static cache), every page. */
  texels: number;
  /** Texels with anything drawn in them, of the first scene. */
  covered: number;
  differing: number;
  /** A sum over the first scene's texels, to see that a change changed its maps. */
  sum: number;
}

interface Shadows { readonly device: GPUDevice; readonly live: GPUTexture | null; readonly cache: GPUTexture | null }

const shadowsOf = (scene: Scene): Shadows => (scene.internal as unknown as { shadows: Shadows }).shadows;

async function page(shadows: Shadows, texture: GPUTexture, layer: number): Promise<Uint32Array> {
  const { device } = shadows, side = texture.width, row = Math.ceil(side / 64) * 256;
  const buffer = device.createBuffer({ size: row * side, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture, origin: { x: 0, y: 0, z: layer }, aspect: 'depth-only' }, { buffer, bytesPerRow: row }, [side, side, 1]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const mapped = new Uint32Array(buffer.getMappedRange()), out = new Uint32Array(side * side);
  for (let y = 0; y < side; y++) out.set(mapped.subarray(y * row / 4, y * row / 4 + side), y * side);
  buffer.destroy();
  return out;
}

export async function compareShadowAtlases(a: Scene, b: Scene): Promise<ShadowAtlasDifference> {
  const first = shadowsOf(a), second = shadowsOf(b), out = { texels: 0, covered: 0, differing: 0, sum: 0 };
  for (const atlas of ['live', 'cache'] as const) {
    const x = first[atlas], y = second[atlas];
    if (x === null || y === null) throw new Error('a scene has no shadow atlas');
    if (x.width !== y.width || x.depthOrArrayLayers !== y.depthOrArrayLayers) throw new Error('the atlases differ in size');
    for (let layer = 0; layer < x.depthOrArrayLayers; layer++) {
      const [p, q] = await Promise.all([page(first, x, layer), page(second, y, layer)]);
      out.texels += p.length;
      for (let i = 0; i < p.length; i++) {
        if (p[i] !== q[i]) out.differing++;
        if (p[i] !== 0) { out.covered++; out.sum = (out.sum + p[i]) >>> 0; }
      }
    }
  }
  return out;
}
