import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { transport } from './clock.ts';
import { soundtrack } from './soundtrack.ts';
import { fps, frameCount, frameTime, sampleFrames, sampleRate } from './timeline.ts';

export async function verifyCapture(canvas: HTMLCanvasElement, draw: (seconds: number, now: number) => void) {
  const context = new OfflineAudioContext(2, 1, sampleRate);
  const track = await context.decodeAudioData(soundtrack().buffer);
  check('Stereo track and capture cover the same interval', track.numberOfChannels === 2 && track.length === sampleFrames
    && track.sampleRate === sampleRate && track.length === frameCount * (sampleRate / fps),
    { channels: track.numberOfChannels, samples: track.length, sampleRate: track.sampleRate });

  // Independent of presentation pacing. Read back only sentinels, including both light peaks.
  const sentinels = new Set([0, 413, 756, 876, 1062, 1140, 1545, frameCount - 1]);
  const captures = new Map<number, Uint8ClampedArray>();
  let serial = 0;
  for (let i = 0; i < frameCount; i++) {
    draw(frameTime(i), serial++ * 1000 / fps);
    if (sentinels.has(i)) captures.set(i, readCanvas(canvas));
    if (i % 12 === 11) await new Promise(requestAnimationFrame);
  }
  check('Fixed-step capture covers all frames', harness.frame === 2112 && serial === frameCount, { frames: serial });
  let elapsed = 0, previous = 0;
  const clock = transport(new Audio(), () => elapsed, reason => { throw reason; });
  // An irregular silent presentation skips most captures and still lands on the same poses.
  for (const [i, expected] of captures) {
    while (previous < i) {
      previous = Math.min(i, previous + 1 + (serial * 17) % 31);
      elapsed = frameTime(previous) * 1000;
      draw(clock.position(), serial++ * 1000 / fps);
    }
    if (!i) draw(clock.position(), serial++ * 1000 / fps);
    const diff = diffImages(expected, readCanvas(canvas), canvas.width);
    check('Replay matches captured frame ' + i, diff.pixels === 0, { pixels: diff.pixels, maxChannel: diff.maxDiff });
    await new Promise(requestAnimationFrame);
  }
  clock.destroy();
  finishChecks();
}
