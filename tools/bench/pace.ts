// Pacing for a page whose card time is measured without a frame limit (tools/shot.ts --timed). The engine reads its
// timestamps back through a few buffers and shows the latest; unpaced frames outrun that, and a run of 20 s gets a
// few dozen timings. This runs in the page before its scripts and holds each animation frame back until the card has
// finished all but the frame before it. By then the readbacks asked for earlier have arrived, so every frame finds a
// free buffer, and the card still has a frame queued, which keeps its clock up. The page and the engine are unchanged.

/** The frames drawn before `window` starts. */
const WARM = 30;

interface Card { queue: { onSubmittedWorkDone(): Promise<unknown> } }
type Request = (this: unknown, descriptor: unknown) => Promise<Card>;

/** The parts of a page that pacing replaces or writes. */
export interface Paced {
  requestAnimationFrame: (callback: (time: number) => void) => number;
  Date: { now(): number };
  GPUAdapter?: { prototype: { requestDevice: Request } };
  __zorzaWindow?: [first: number, latest: number];
}

/**
 * Installed over `scope`'s requestAnimationFrame and, to find the device, its GPUAdapter if it has one. `__zorzaWindow` then holds
 * the wall clock of the first frame after the warm-up and of the latest one.
 */
export function pace(scope: Paced, warm: number): void {
  const adapter = scope.GPUAdapter?.prototype;
  let device: Card | null = null;
  if (adapter) {
    const request = adapter.requestDevice;
    adapter.requestDevice = async function (descriptor) {
      return device = await request.call(this, descriptor);
    };
  }
  const frame = scope.requestAnimationFrame.bind(scope);
  const flight: Promise<unknown>[] = [];
  let at = -1, gate: Promise<unknown> = Promise.resolve(), frames = 0;
  scope.requestAnimationFrame = (callback: (time: number) => void): number => frame((time: number) => {
    // Once a frame, whatever the number of callbacks: all that was submitted before it. WebGL 2, with no device, keeps
    // its own timer queries and is not held back.
    if (time !== at) {
      at = time;
      if (device) flight.push(device.queue.onSubmittedWorkDone());
      if (flight.length > 1) gate = flight.shift()!;
      if (++frames > warm) {
        const now = scope.Date.now();
        (scope.__zorzaWindow ??= [now, now])[1] = now;
      }
    }
    // A lost device rejects: the page goes on and reports it.
    void gate.then(() => callback(time), () => callback(time));
  });
}

/** The script for Page.addScriptToEvaluateOnNewDocument. */
export const PACE_SCRIPT = `(${pace.toString()})(globalThis, ${WARM})`;
