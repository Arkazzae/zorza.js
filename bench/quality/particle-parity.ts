import { particleTime, s5Camera, S5_FOV, SOFT_SOURCE, SOFT_SPEED } from '../shared/closed-form-particles.ts';
import type { Picture } from './metrics.ts';

/** Project the control's center into the screenshot and compare its core on the same opaque wall. */
export function particleDepthProbe(on: Picture, off: Picture, frame: number) {
  const pose = { eye: new Float64Array(3), target: new Float64Array(3) };
  s5Camera(frame, pose);
  const depth = pose.eye[2] - SOFT_SOURCE[2] + SOFT_SPEED * particleTime(frame);
  const pixelsPerMetre = (on.height / 2) / (depth * Math.tan(S5_FOV * 0.5));
  const x = Math.round(on.width / 2 + (SOFT_SOURCE[0] - pose.eye[0]) * pixelsPerMetre);
  const y = Math.round(on.height / 2 - (SOFT_SOURCE[1] - pose.eye[1]) * pixelsPerMetre);
  // Only the center is used, far from sprite and wall edges on both renderers.
  const radius = Math.max(1, Math.floor(pixelsPerMetre * 0.13));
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
  // Two display levels exclude roundoff or a static dither change as evidence of depth fading.
  const drop = samples ? (lumaOff - lumaOn) / samples : 0;
  return { x, y, samples, lumaOn: lumaOn / Math.max(1, samples), lumaOff: lumaOff / Math.max(1, samples), drop, passed: drop >= 2 };
}
