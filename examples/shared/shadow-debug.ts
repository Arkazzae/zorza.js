// Debug overlay for the viewer (shadowdebug=live|cache): reads every page of
// the shadow atlas back once and draws it over the canvas, so screenshots
// show what the lights see. Depth is shown as sqrt(depth / page max): bright
// is near the light (reverse-Z). Load-time tooling, not part of the engine.

import type { Scene } from '../../src/engine.ts';

export async function showShadowAtlas(scene: Scene, which: 'live' | 'cache'): Promise<void> {
  // Reads the WebGPU renderer's atlases; the WebGL 2 one (gl/shadows.ts) is not read back here.
  if (scene.internal.backend !== 'webgpu') return;
  const sh = scene.internal.shadows;
  const texture = which === 'cache' ? sh.cache : sh.live;
  if (!texture) return;
  const device = sh.device, P = sh.pageSize, pages = sh.pages;
  const readback = device.createBuffer({ size: P * P * 4 * pages, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer: readback, bytesPerRow: P * 4, rowsPerImage: P }, [P, P, pages]);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const depth = new Float32Array(readback.getMappedRange().slice(0));
  readback.destroy();
  const cols = Math.min(pages, 5), side = 320;
  const canvas = document.createElement('canvas');
  canvas.width = cols * side; canvas.height = Math.ceil(pages / cols) * side;
  canvas.style.cssText = `position:fixed;left:0;top:0;width:${canvas.width}px;height:${canvas.height}px;z-index:10;outline:1px solid #555`;
  const ctx = canvas.getContext('2d')!;
  for (let p = 0; p < pages; p++) {
    const img = ctx.createImageData(side, side);
    let max = 0;
    for (let i = 0; i < P * P; i++) max = Math.max(max, depth[p * P * P + i]);
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      const v = depth[p * P * P + Math.floor((y * P) / side) * P + Math.floor((x * P) / side)];
      const g = max > 0 ? Math.round(255 * Math.sqrt(v / max)) : 0;
      const o = (y * side + x) * 4;
      img.data[o] = g; img.data[o + 1] = g; img.data[o + 2] = g; img.data[o + 3] = 255;
    }
    ctx.putImageData(img, (p % cols) * side, Math.floor(p / cols) * side);
  }
  document.body.appendChild(canvas);
}
