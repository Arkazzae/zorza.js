import { states, type RoomState, type Vec3 } from './rig.ts';

export const motionFrames = 60;

/** Queue a complete room frame before fencing, so deferred GPU work counts on both engines. */
export async function measureMotion(
  transition: (state: RoomState, previous: RoomState) => void,
  frame: (now: number) => void,
  fence: () => Promise<void>,
  pixels: () => readonly Vec3[],
) {
  const intervals: number[] = [];
  const transitions = [];
  for (let i = 1; i < states.length; i++) {
    let first = 0, prior = 0, submitAndCompleteMs = 0, firstFrameMs = 0;
    for (let n = 0; n < motionFrames; n++) {
      const now = await new Promise<number>(resolve => requestAnimationFrame(resolve));
      const started = performance.now();
      if (n === 0) {
        first = started;
        transition(states[i], states[i - 1]);
      } else {
        intervals.push(now - prior);
      }
      prior = now;
      frame(now);
      await fence();
      const elapsed = performance.now() - started;
      submitAndCompleteMs += elapsed;
      if (n === 0) firstFrameMs = elapsed;
    }
    const wallMs = performance.now() - first;
    // The canvas must be sampled in the same animation callback as its render.
    // Keep that extra validation frame, including the readback, outside timing.
    frame(await new Promise<number>(resolve => requestAnimationFrame(resolve)));
    transitions.push({ name: states[i].name, rgb: pixels(), submitAndCompleteMs, firstFrameMs, wallMs });
  }
  intervals.sort((a, b) => a - b);
  return {
    framesPerState: motionFrames,
    activeMs: transitions.reduce((sum, state) => sum + state.submitAndCompleteMs, 0),
    firstFrameMs: Math.max(...transitions.map(state => state.firstFrameMs)),
    frameP99Ms: intervals[Math.ceil(intervals.length * 0.99) - 1],
    transitions,
  };
}
