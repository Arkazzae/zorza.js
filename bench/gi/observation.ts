import { type Vec3 } from './rig.ts';

export const motionFrames = 60;
export const validationFrames = 60;
export type ReceiverPatches = readonly Vec3[];
export const linear = (code: number) => code <= 10.31475 ? code / 3294.6 : ((code / 255 + 0.055) / 1.055) ** 2.4;
const encode = (value: number) => 255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055);

/** Two equal consecutive windows separate residual drift from single-frame sampling noise. */
export function summarizeObservation(frames: readonly ReceiverPatches[]) {
  if (frames.length !== validationFrames) throw new Error('Expected the complete room observation window');
  const half = validationFrames / 2;
  const mean = (from: number, to: number) => frames[0].map((patch, j) => patch.map((_, k) => {
    let sum = 0;
    for (let frame = from; frame < to; frame++) sum += linear(frames[frame][j][k]);
    return sum / (to - from);
  }));
  const first = mean(0, half), second = mean(half, validationFrames);
  const changes = first.flatMap((patch, j) => patch.map((channel, k) => (channel - second[j][k]) ** 2));
  const rmsDrift = Math.sqrt(changes.reduce((sum, value) => sum + value, 0) / changes.length);
  const rgb = first.map((patch, j): Vec3 => [
    encode((patch[0] + second[j][0]) / 2), encode((patch[1] + second[j][1]) / 2), encode((patch[2] + second[j][2]) / 2),
  ]);
  const peak = rgb.map((_, j): Vec3 => [
    Math.max(...frames.map(frame => frame[j][0])), Math.max(...frames.map(frame => frame[j][1])), Math.max(...frames.map(frame => frame[j][2])),
  ]);
  return { firstFrame: motionFrames + 1, frames: validationFrames, rmsDrift, rgb, peak };
}

export type RoomObservation = ReturnType<typeof summarizeObservation>;

export async function observeRoom(frame: (now: number) => void, pixels: () => ReceiverPatches): Promise<RoomObservation> {
  const frames: ReceiverPatches[] = [];
  for (let i = 0; i < validationFrames; i++) {
    // Read the canvas in the same animation task as the submission.
    frame(await new Promise<number>(resolve => requestAnimationFrame(resolve)));
    frames.push(pixels());
  }
  return summarizeObservation(frames);
}
