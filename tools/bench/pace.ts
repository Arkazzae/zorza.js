// Pacing for a page whose card time is measured without a frame limit (tools/shot.ts --timed). The engine reads its
// timings back through a few buffers or queries and shows the latest; unpaced frames outrun that, and a run of 20 s
// gets a few dozen timings. This runs in the page before its scripts and holds each animation frame back until the
// card has finished all but the two frames before it. By then the earlier timings have arrived, so every frame finds
// a free place for its own, and the card still has frames queued, which keeps its clock up. The page and the engine
// are unchanged.

/** The frames drawn before `window` starts. */
const WARM = 30;
/** The frames left queued: one more would leave the WebGPU engine no free readback buffer. */
const QUEUED = 2;

interface Card { queue: { onSubmittedWorkDone(): Promise<unknown> } }
interface Fences {
  readonly SYNC_GPU_COMMANDS_COMPLETE: number;
  readonly TIMEOUT_EXPIRED: number;
  fenceSync(condition: number, flags: number): object | null;
  clientWaitSync(sync: object, flags: number, timeout: number): number;
  deleteSync(sync: object): void;
  flush(): void;
  isContextLost(): boolean;
}
type Request = (this: unknown, descriptor: unknown) => Promise<Card>;

/** The parts of a page that pacing replaces or writes. */
export interface Paced {
  requestAnimationFrame: (callback: (time: number) => void) => number;
  Date: { now(): number };
  GPUAdapter?: { prototype: { requestDevice: Request } };
  HTMLCanvasElement?: { prototype: { getContext(type: string, options?: unknown): unknown } };
  /** To poll a fence once the event loop has turned, which is when WebGL updates it. */
  MessageChannel?: new () => { port1: { onmessage: (() => void) | null }; port2: { postMessage(message: null): void } };
  __zorzaWindow?: [first: number, latest: number];
}

/**
 * Installed over `scope`'s requestAnimationFrame and, to find the device or the context, its GPUAdapter and
 * HTMLCanvasElement if it has them. `__zorzaWindow` then holds
 * the wall clock of the first frame after the warm-up and of the latest one.
 */
export function pace(scope: Paced, warm: number, queued: number): void {
  const adapter = scope.GPUAdapter?.prototype;
  let device: Card | null = null;
  if (adapter) {
    const request = adapter.requestDevice;
    adapter.requestDevice = async function (descriptor) {
      return device = await request.call(this, descriptor);
    };
  }
  // The newest WebGL 2 context, for a page without a device.
  let gl: Fences | null = null;
  const canvas = scope.HTMLCanvasElement?.prototype;
  if (canvas && scope.MessageChannel) {
    const getContext = canvas.getContext;
    canvas.getContext = function (type, options) {
      const context = getContext.call(this, type, options);
      if (type === 'webgl2' && context) gl = context as Fences;
      return context;
    };
  }
  const waiting: (() => void)[] = [];
  const channel = scope.MessageChannel ? new scope.MessageChannel() : null;
  if (channel) channel.port1.onmessage = () => { for (const poll of waiting.splice(0)) poll(); };
  /** Resolves once the card has done what `context` was given before this call. A lost context never holds. */
  const fenced = (context: Fences): Promise<void> => new Promise(done => {
    const sync = context.fenceSync(context.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) return done();
    context.flush();
    const poll = (): void => {
      if (!context.isContextLost() && context.clientWaitSync(sync, 0, 0) === context.TIMEOUT_EXPIRED) {
        waiting.push(poll);
        channel!.port2.postMessage(null);
        return;
      }
      context.deleteSync(sync);
      done();
    };
    poll();
  });
  const frame = scope.requestAnimationFrame.bind(scope);
  const flight: Promise<unknown>[] = [];
  let at = -1, gate: Promise<unknown> = Promise.resolve(), frames = 0;
  scope.requestAnimationFrame = (callback: (time: number) => void): number => frame((time: number) => {
    // Once a frame, whatever the number of callbacks: all that was submitted before it.
    if (time !== at) {
      at = time;
      if (device) flight.push(device.queue.onSubmittedWorkDone());
      else if (gl) flight.push(fenced(gl));
      if (flight.length > queued) gate = flight.shift()!;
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
export const PACE_SCRIPT = `(${pace.toString()})(globalThis, ${WARM}, ${QUEUED})`;
