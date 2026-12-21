// The frame debugger of zorzajs/devtools: records one frame on request. Nothing in the engine knows of it. It
// replaces methods of this engine object, of its device or context, and takes the memory inspector's view watch, all
// for as long as it is attached or records, and puts every one of them back.
import { fail } from '../core/assert.ts';
import { viewports } from '../core/viewport.ts';
import type { Engine, Scene, ViewList } from '../engine.ts';
import { memoryInspector } from '../gpu/memory-inspector.ts';
import type { Gl } from '../gpu/gl.ts';
import type { Gpu } from '../gpu/gpu.ts';
import { setViewWatch, watchView } from '../gpu/view-watch.ts';
import { finishRecording, type FrameRecording, type FrameViewInfo } from './frame-record.ts';
import { override, type Session } from './frame-session.ts';
import { watchWebGl } from './frame-webgl.ts';
import { watchWebGpu } from './frame-webgpu.ts';

/** Which attachments to copy, and how much staging memory the copies may take. */
export interface CaptureRequest {
  /** Passes by index or label in the recording. @default 'all' */
  passes?: 'all' | readonly (number | string)[];
  /** Cap on the staging memory of the copies, in bytes. @default 64 MiB */
  maxBytes?: number;
}

/** A request with its cap filled in, as the recorders take it. */
export type CappedCapture = CaptureRequest & { maxBytes: number };

/** The pixels of one attachment as its pass left it. Rows run top down, tightly packed. */
export interface CapturedAttachment {
  /** Index of the pass in the recording. */
  pass: number;
  /** 'color0', 'color1' … or 'depth'. For a multisampled colour attachment the copy is of what it resolved into. */
  slot: string;
  label: string;
  format: string;
  width: number;
  height: number;
  bytesPerPixel: number;
  data: Uint8Array;
}

/** What one capture keeps and copies. */
export interface FrameCaptureOptions {
  /** Keep the passes of one view of a view list only. @default 'all' */
  view?: number | 'all';
  /** Copy attachments too. */
  attachments?: CaptureRequest;
}

/** One recorded frame. */
export interface FrameCapture {
  /** Plain JSON. */
  readonly recording: FrameRecording;
  /**
   * The attachments asked for, once the GPU has finished; empty when none were. Rejects, naming the bytes the copies
   * would take, when that is over the cap.
   */
  readonly attachments: Promise<CapturedAttachment[]>;
}

/** Options of `createFrameDebugger`. */
export interface FrameDebuggerOptions {
  /**
   * Make render targets and the canvas copyable, so their attachments can be captured. Attach before createScene and
   * the first frame: what was made before cannot be copied. @default false
   */
  attachments?: boolean;
}

/** A frame debugger attached to one engine. */
export interface FrameDebugger {
  /** Records the one frame `draw` draws through `engine.frame` or `engine.frameViews`. */
  capture(draw: () => void, options?: FrameCaptureOptions): FrameCapture;
  /** Records the next frame the game draws. Under `start`, attach before calling it. */
  next(options?: FrameCaptureOptions): Promise<FrameCapture>;
  /** Puts every replaced method back. A second call does nothing. */
  detach(): void;
}

const attached = new WeakSet<Engine>();
const DEFAULT_CAP = 64 * 1024 * 1024;

/**
 * Attaches a frame debugger to `engine`. Create it right after `createEngine`: WebGPU cannot be asked what a bind
 * group or a view holds, so whatever was made before is reported as unavailable.
 */
export function createFrameDebugger(engine: Engine, options: FrameDebuggerOptions = {}): FrameDebugger {
  if (engine.destroyed) fail('createFrameDebugger: the engine was destroyed');
  if (attached.has(engine)) fail('createFrameDebugger: a frame debugger is already attached');
  const device = viewports.get(engine)?.device;
  if (device === undefined) fail('createFrameDebugger: not a Zorza engine');
  const backend = engine.backend;
  const watch = backend === 'webgpu' ? watchWebGpu(device as unknown as Gpu, options.attachments === true) : watchWebGl(device as unknown as Gl);
  attached.add(engine);

  let live = true;
  let scene: Scene | null = null, list: ViewList | null = null;
  let session: Session | null = null;
  let pending: { options: FrameCaptureOptions; resolve(c: FrameCapture): void; reject(e: unknown): void }[] = [];

  /** Starts recording; the returned call ends it and gives the capture. */
  const begin = (request: FrameCaptureOptions): (() => FrameCapture) => {
    if (!live) fail('capture: the frame debugger was detached');
    if (session !== null) fail('capture: a frame is being recorded');
    const view = request.view ?? 'all';
    if (view !== 'all' && !(Number.isInteger(view) && view >= 0)) fail(`capture: view must be 'all' or a view index, not ${view}`);
    let asked: CappedCapture | undefined;
    if (request.attachments !== undefined) {
      const maxBytes = request.attachments.maxBytes ?? DEFAULT_CAP;
      if (!(maxBytes > 0)) fail(`capture: maxBytes must be a positive number of bytes, not ${maxBytes}`);
      asked = { passes: request.attachments.passes, maxBytes };
    }
    const recording: Session = session = {
      get scene() { return scene === null || scene.destroyed ? null : scene.internal; },
      view: 0, only: view, passes: [], scopes: new Set(), unavailable: new Set(), used: new Set(),
    };
    list = null;
    const before = engine.stats.frame;
    const previousWatch = watchView;
    setViewWatch((mem, index, frame) => {
      previousWatch?.(mem, index, frame);
      recording.scopes.add(mem);
      recording.view = Math.max(0, index);
    });
    const stop = watch.record(recording, asked);
    return () => {
      const attachments = stop();
      setViewWatch(previousWatch);
      session = null;
      // Refusals reach whoever reads the promise, and nobody else.
      attachments.catch(() => {});
      const stats = engine.stats;
      if (stats.frame === before) fail('capture: no frame was drawn');
      if (recording.scene === null) recording.unavailable.add('the scene: the frame was not drawn through this engine\'s frame methods');
      const views: FrameViewInfo[] = list === null ? [{ index: 0, record: null, gpu: null }] : list.views.map((_, i) => {
        const r = list!.record(i), g = list!.gpu(i);
        return {
          index: i,
          record: {
            frame: r.frame, raster: [...r.raster], output: [...r.output], jitter: [...r.jitter],
            colorValid: r.colorValid, visibilityValid: r.visibilityValid, reason: r.reason,
          },
          gpu: g === null || g.sampleFrame === 0 ? null : { sampleFrame: g.sampleFrame, spanMs: g.spanMs },
        };
      });
      memoryInspector()?.used(recording.used, stats.frame);
      return {
        recording: finishRecording(backend, stats.frame, recording.passes, views, stats.drawCalls, view, [...recording.unavailable]),
        attachments,
      };
    };
  };

  const capture = (draw: () => void, request: FrameCaptureOptions = {}): FrameCapture => {
    const end = begin(request);
    let drawn = false;
    try {
      draw();
      drawn = true;
    } finally {
      if (!drawn) try { end(); } catch { /* the error of draw() is the one to see */ }
    }
    return end();
  };

  /** Runs `draw`, recording it when a request waits. */
  const answering = (draw: () => void): void => {
    const request = session === null ? pending.shift() : undefined;
    if (request === undefined) { draw(); return; }
    try {
      request.resolve(capture(draw, request.options));
    } catch (error) {
      request.reject(error);
      throw error;
    }
  };

  const undo = [
    override(engine, 'frame', frame => (s, camera, now, update) => {
      scene = s;
      answering(() => frame(s, camera, now, update));
    }),
    override(engine, 'frameViews', frameViews => (s, views, now, update) => {
      scene = s;
      answering(() => { list = views; frameViews(s, views, now, update); });
    }),
    override(engine, 'start', start => (s, camera, update, after) => {
      scene = s;
      // The loop draws without the engine's public methods: its update opens the recording and `after` ends it.
      let end: (() => FrameCapture) | null = null, request: (typeof pending)[number] | undefined;
      start(s, camera, (dt, time) => {
        if (end === null && session === null && (request = pending.shift()) !== undefined) {
          scene = s;
          try { end = begin(request.options); } catch (error) { request.reject(error); }
        }
        update?.(dt, time);
      }, () => {
        if (end !== null) {
          const finish = end;
          end = null;
          try { request!.resolve(finish()); } catch (error) { request!.reject(error); }
        }
        after?.();
      });
    }),
  ];

  return {
    capture,
    next(request = {}) {
      if (!live) return Promise.reject(new Error('next: the frame debugger was detached'));
      return new Promise((resolve, reject) => pending.push({ options: request, resolve, reject }));
    },
    detach() {
      if (!live) return;
      if (session !== null) fail('detach: a frame is being recorded');
      live = false;
      attached.delete(engine);
      for (const off of undo) off();
      watch.detach();
      for (const p of pending) p.reject(new Error('next: the frame debugger was detached'));
      pending = [];
      scene = null;
      list = null;
    },
  };
}
