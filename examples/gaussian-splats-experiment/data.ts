// The 48 bytes a splat takes on the GPU, the same on both backends: three vec4 of 32-bit words,
// (x, y, z, rgba8), (xx, xy, xz, yy), (yz, zz, 0, 0).

import type { SplatScene } from './ply.ts';

export const SPLAT_WORDS = 12;

export function packSplats(scene: SplatScene): Float32Array<ArrayBuffer> {
  const out = new Float32Array(scene.count * SPLAT_WORDS);
  const bytes = new Uint8Array(out.buffer);
  for (let i = 0; i < scene.count; i++) {
    const at = i * SPLAT_WORDS;
    for (let c = 0; c < 3; c++) out[at + c] = scene.positions[i * 3 + c];
    for (let c = 0; c < 4; c++) bytes[(at + 3) * 4 + c] = scene.colors[i * 4 + c];
    for (let c = 0; c < 6; c++) out[at + 4 + c] = scene.covariances[i * 6 + c];
  }
  return out;
}
