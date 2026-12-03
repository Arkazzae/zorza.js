import { particleTime, s5Camera, S5_FOV, SOFT_SOURCE, SOFT_SPEED } from '../shared/closed-form-particles.ts';
import type { Picture } from './metrics.ts';

/** Sample a patch inside the billboard on the same geometry in both frames. */
export function particleDepthProbe(on: Picture, off: Picture, frame: number, shifted = false) {
  const pose = { eye: new Float64Array(3), target: new Float64Array(3) };
  s5Camera(frame, pose);
  const depth = pose.eye[2] - SOFT_SOURCE[2] + SOFT_SPEED * particleTime(frame);
  const pixelsPerMetre = (on.height / 2) / (depth * Math.tan(S5_FOV * 0.5));
  const x = on.width / 2 + (SOFT_SOURCE[0] - pose.eye[0]) * pixelsPerMetre;
  const y = Math.round(on.height / 2 - (SOFT_SOURCE[1] - pose.eye[1]) * pixelsPerMetre);
  const radius = Math.max(1, Math.floor(pixelsPerMetre * 0.13));
  const offset = shifted ? 0.45 * pixelsPerMetre : 0;
  const near = sampleDepthDrop(on, off, Math.round(x - offset), y, radius);
  const far = shifted ? sampleDepthDrop(on, off, Math.round(x + offset), y, radius) : undefined;
  // Two display levels exclude quantization. The other half must match the hard control.
  return { ...near, ...(far ? { far } : {}), passed: near.samples > 0 && near.drop >= 2 && (!far || (far.samples > 0 && Math.abs(far.drop) <= 1)) };
}

function sampleDepthDrop(on: Picture, off: Picture, x: number, y: number, radius: number) {
  let lumaOn = 0, lumaOff = 0, samples = 0;
  for (let row = y - radius; row <= y + radius; row++) {
    for (let col = x - radius; col <= x + radius; col++) {
      if (row < 0 || row >= on.height || col < 0 || col >= on.width) continue;
      const i = (row * on.width + col) * 3;
      lumaOn += 0.2126 * on.rgb[i] + 0.7152 * on.rgb[i + 1] + 0.0722 * on.rgb[i + 2];
      lumaOff += 0.2126 * off.rgb[i] + 0.7152 * off.rgb[i + 1] + 0.0722 * off.rgb[i + 2];
      samples++;
    }
  }
  const drop = samples ? (lumaOff - lumaOn) / samples : 0;
  return { x, y, samples, lumaOn: lumaOn / Math.max(1, samples), lumaOff: lumaOff / Math.max(1, samples), drop };
}
