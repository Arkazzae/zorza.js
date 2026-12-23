// The diagnostic views of zorzajs/devtools: one recorded frame, one question about its pixels. Nothing in the engine
// knows of them. Creating the object notes what the device makes; a backend's module and its shaders load when a view
// is first opened; with no view capturing, no draw, pass or shader of the engine differs.
import { fail } from '../core/assert.ts';
import { viewports } from '../core/viewport.ts';
import type { Engine } from '../engine.ts';
import { setViewWatch, watchView } from '../gpu/view-watch.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { Gpu } from '../gpu/gpu.ts';
import { TAA_INVALID_VELOCITY } from '../render/taa-math.ts';
import { DIAGNOSTICS, type DiagnosticImage, type DiagnosticKind, type DiagnosticOptions, type HistoryState } from './diag-types.ts';
import { captureMemory } from './capture-memory.ts';
import type { DiagnosticBackend, DiagnosticRecorder } from './diag-webgpu.ts';
import { noteBackend } from './diag-notes.ts';
import { override, type Session } from './frame-session.ts';
import { tapFrames } from './frame-tap.ts';

/** One open diagnostic view. */
export interface DiagnosticView {
  readonly kind: DiagnosticKind;
  /** Records the one frame `draw` draws; one picture per view drawn. */
  capture(draw: () => void): Promise<DiagnosticImage[]>;
  /** Records the next frame the game draws. */
  next(): Promise<DiagnosticImage[]>;
  /** Frees the view's pipelines. A second call does nothing. */
  close(): void;
}

/** The diagnostic views of one engine. */
export interface Diagnostics {
  /** Compiles what `kind` needs for everything the engine has made so far, and for what it makes later. */
  open(kind: DiagnosticKind, options?: DiagnosticOptions): Promise<DiagnosticView>;
  /** Closes every view and puts every replaced method back. A second call does nothing. */
  detach(): void;
}

const attached = new WeakSet<Engine>();

/** Triangles per pixel of each `tile` × `tile` square, from a picture of submitted points. */
export function densityOf(points: Float32Array, width: number, height: number, tile: number): { values: Float32Array; triangles: number } {
  const values = new Float32Array(width * height);
  let total = 0;
  for (let y = 0; y < height; y += tile) {
    for (let x = 0; x < width; x += tile) {
      const right = Math.min(x + tile, width), bottom = Math.min(y + tile, height);
      let sum = 0;
      for (let j = y; j < bottom; j++) for (let i = x; i < right; i++) sum += points[j * width + i];
      total += sum;
      const density = sum / 3 / ((right - x) * (bottom - y));
      for (let j = y; j < bottom; j++) values.fill(density, j * width + x, j * width + right);
    }
  }
  return { values, triangles: total / 3 };
}

/** The motion picture of a velocity target: lengths, vectors and where the resolve finds no history. */
export function motionOf(rgba: Float32Array, width: number, height: number, reset: boolean): { values: Float32Array; vectors: Float32Array; rejected: Uint8Array } {
  const values = new Float32Array(width * height), vectors = new Float32Array(width * height * 2), rejected = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x, vx = rgba[p * 4], vy = rgba[p * 4 + 1];
      const invalid = vx >= TAA_INVALID_VELOCITY;
      vectors[p * 2] = vx;
      vectors[p * 2 + 1] = vy;
      values[p] = invalid ? NaN : Math.hypot(vx, vy);
      // Where the pixel's centre was: outside the last frame there is nothing to reuse.
      const wasX = x + 0.5 - vx, wasY = y + 0.5 - vy;
      rejected[p] = reset || invalid || wasX < 0 || wasY < 0 || wasX > width || wasY > height ? 1 : 0;
    }
  }
  return { values, vectors, rejected };
}

/**
 * The diagnostic views of `engine`. Create it right after `createEngine`: a pipeline or a program made earlier cannot
 * be replaced, and its draws are reported as unavailable.
 */
export function createDiagnostics(engine: Engine): Diagnostics {
  if (engine.destroyed) fail('createDiagnostics: the engine was destroyed');
  if (attached.has(engine)) fail('createDiagnostics: diagnostics are already attached');
  const device = viewports.get(engine)?.device;
  if (device === undefined) fail('createDiagnostics: not a Zorza engine');
  const webgpu = engine.backend === 'webgpu';
  const notes = noteBackend(webgpu ? device as unknown as Gpu : device as unknown as Gl, webgpu);
  attached.add(engine);
  let live = true, backend: Promise<DiagnosticBackend> | null = null;
  /** `stats.frame` when `cut` was last called: the number of the frame before the one that loses its history. */
  let cutAfter = -1;
  const open = new Set<DiagnosticView>();
  const memory = captureMemory(engine);

  const offCut = override(engine, 'cut', original => () => { cutAfter = engine.stats.frame; original(); });

  interface Request {
    readonly kind: DiagnosticKind;
    readonly tile: number;
    readonly record: DiagnosticRecorder['record'];
  }

  const begin = ({ kind, tile, record }: Request): (() => Promise<DiagnosticImage[]>) => {
    const session: Session = { scene: null, view: 0, only: 'all', passes: [], scopes: new Set(), unavailable: new Set(), used: new Set(), uploaded: 0 };
    const before = engine.stats.frame, previousWatch = watchView;
    setViewWatch((mem, index, frame) => {
      previousWatch?.(mem, index, frame);
      session.view = Math.max(0, index);
    });
    // Opened when the first object is made: the renderer's own scope is only reachable through the drawn scene.
    let mem: GpuMemory | null = null;
    const scope = (): GpuMemory => mem ??= memory.open(tap.scene?.internal.mem.parent ?? null);
    const free = (): void => { if (mem !== null) memory.close(mem); };
    let stop: ReturnType<DiagnosticRecorder['record']>;
    try {
      stop = record(session, scope);
    } catch (error) {
      setViewWatch(previousWatch);
      free();
      throw error;
    }
    return () => {
      const images = stop();
      setViewWatch(previousWatch);
      images.then(free, free);
      if (engine.stats.frame === before) fail('capture: no frame was drawn');
      const list = tap.list, wasCut = cutAfter === before, frame = engine.stats.frame;
      const single = engine.stats.taa.historyFrames === 0;
      // The record is live, so it is read now and not when the pixels arrive.
      const histories: HistoryState[] = (list === null ? [null] : list.views.map((_, i) => list.record(i))).map((r) => {
        const reset = r === null ? single : r.frame === frame && !r.colorValid;
        const reason = !reset ? 'none' : r !== null ? r.reason : wasCut ? 'cut' : 'reset';
        return { reset, reason, reactive: null, depthRejected: null };
      });
      const done = images.then(raw => raw.map((image): DiagnosticImage => {
        const { view, width, height, rgba, unavailable, pipelines } = image;
        const out: DiagnosticImage = { kind, view, width, height, values: new Float32Array(width * height), ...DIAGNOSTICS[kind], unavailable };
        if (kind === 'motion') {
          const history = histories[view] ?? histories[0];
          Object.assign(out, motionOf(rgba, width, height, history.reset), { history });
          return out;
        }
        const covered = kind !== 'overdraw' && kind !== 'triangleDensity';
        for (let p = 0; p < out.values.length; p++) out.values[p] = covered && rgba[p * 4 + 3] === 0 ? NaN : rgba[p * 4];
        if (kind === 'triangleDensity') Object.assign(out, densityOf(out.values, width, height, tile));
        if (kind === 'shaderComplexity') out.pipelines = pipelines;
        return out;
      }));
      return done.then((all) => {
        if (all.length === 0) {
          fail(kind === 'motion' ? 'motion: the frame drew no velocity target; turn on post.taa' : `${kind}: the frame had no main scene pass`);
        }
        return all;
      });
    };
  };

  const tap = tapFrames<Request, Promise<DiagnosticImage[]>>(engine, begin, 'the diagnostics were detached');

  return {
    async open(kind, options = {}) {
      if (!live) fail('open: the diagnostics were detached');
      if (!(kind in DIAGNOSTICS)) fail(`open: unknown diagnostic '${kind}'`);
      const tile = options.tile ?? 16;
      if (!(Number.isInteger(tile) && tile >= 1)) fail(`open: tile must be a whole number of pixels from 1, not ${tile}`);
      backend ??= notes.load();
      const recorder = await (await backend).open(kind, options.hidden ?? true);
      if (!live) fail('open: the diagnostics were detached');
      let closed = false;
      const request = (): Request => {
        if (closed || !live) fail(`${kind}: the view was closed`);
        return { kind, tile, record: recorder.record };
      };
      const view: DiagnosticView = {
        kind,
        capture: draw => tap.capture(draw, request()),
        next: async () => tap.next(request()),
        close() {
          if (closed) return;
          closed = true;
          open.delete(view);
          // Before the recorder frees its programs: a queued or running recording would still use them.
          tap.drop(r => r.record === recorder.record, `${kind}: the view was closed`);
          recorder.close();
        },
      };
      open.add(view);
      return view;
    },
    detach() {
      if (!live) return;
      if (tap.busy) fail('detach: a frame is being recorded');
      live = false;
      attached.delete(engine);
      tap.detach();
      for (const view of open) view.close();
      offCut();
      notes.detach();
      memory.detach();
    },
  };
}
