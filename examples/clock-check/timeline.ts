// All times are seconds. Camera easing is a pure mapping of show time. Audio, rain and light
// cues stay on the original timeline regardless of the presentation rate.
export const duration = 88, fps = 24, sampleRate = 48000;
export const frameCount = duration * fps, sampleFrames = duration * sampleRate;
const tau = 2 * Math.PI;

export function frameTime(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= frameCount) throw RangeError('Outside the capture timeline');
  return index / fps;
}

export function loop(time: number) {
  if (!Number.isFinite(time)) throw RangeError('Invalid show time');
  const t = time % duration;
  return t < 0 ? t + duration : t;
}

export function rain(t: number) {
  return Math.max(0, Math.min(1, (t - 29) / 5, (54 - t) / 6));
}

export function light(t: number) {
  const d = Math.min(Math.abs(t - 36.5), Math.abs(t - 44.25));
  return Math.max(0, 1 - d / 0.45) ** 2;
}

export function viewAt(seconds: number, eased = true) {
  const t = loop(seconds);
  const camera = eased ? t - 6 * Math.sin(t * tau / duration) : t;
  const phase = camera * tau / duration;
  return {
    x: 2.45 * Math.sin(phase), y: 3.2 + 0.85 * Math.sin(phase * 2), z: 8.6 + 1.8 * Math.cos(phase),
    targetX: 0.55 * Math.cos(phase), rain: rain(t), flash: light(t), music: Math.floor(t / 4),
  };
}
