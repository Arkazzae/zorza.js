import { states, type RoomState } from './rig.ts';
import { motionFrames, observeRoom, type ReceiverPatches } from './observation.ts';

/** Queue a complete room frame before fencing, so deferred GPU work counts on both engines. */
export async function measureMotion(
  transition: (state: RoomState, previous: RoomState) => void,
  frame: (now: number) => void,
  fence: () => Promise<void>,
  pixels: () => ReceiverPatches,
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
    const observation = await observeRoom(frame, pixels);
    transitions.push({ name: states[i].name, rgb: observation.rgb, observation, submitAndCompleteMs, firstFrameMs, wallMs });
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
