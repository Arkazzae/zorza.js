// Package entry of `zorzajs/readback`: the pixels of a scene's next frame, as a promise. Nothing of it is part of
// `zorzajs`. A read waits for a frame of the scene; the copy is issued when the task that drew the frame has run, while
// the canvas texture is still the frame's. Nothing waits for the GPU: WebGPU maps a buffer (webgpu.ts), WebGL 2 reads
// into a pixel pack buffer and polls a fence (gl.ts). This module keeps the queue: its limit, cancellation and what a
// destroyed scene does to requests.

import { EngineError, fail } from '../core/assert.ts';
import type { Engine, Scene } from '../engine.ts';
import { addFrameHook } from '../render/frame-hooks.ts';
import type { SceneCore } from '../render/backend.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { Renderer } from '../render/renderer.ts';
import { createGlCopier } from './gl.ts';
import type { ReadbackCopier, ReadbackOptions, ReadbackRequest, ReadbackResult } from './types.ts';
import { createCopier } from './webgpu.ts';

export type { ReadbackOptions, ReadbackResult } from './types.ts';

/** Reads that may wait or copy at once; each holds a buffer of the picture's size. */
const MAX_READS = 8;

/** Reads the frames of one scene. */
export interface Readback {
  /**
   * The pixels of the scene's next frame, drawn by Engine.frame, Engine.frameViews or the loop of Engine.start. No
   * frame waits for it; the promise settles some frames later, and not at all while no frame is drawn. Allocates.
   *
   * Rejects for a rect outside the picture, a texture that is not a view target, depth on WebGL 2 or of camera views,
   * more than 8 reads at once, `options.signal`, and a destroyed reader, scene or engine.
   */
  read(options?: ReadbackOptions): Promise<ReadbackResult>;
  /** Rejects what waits and frees the buffers. A second call does nothing; destroying the scene does it too. */
  destroy(): void;
}

interface Pending {
  readonly request: ReadbackRequest;
  /** The frame being drawn can serve it. */
  prepared: boolean;
  settle(error: unknown, result?: ReadbackResult): void;
}

/**
 * A reader of `scene`'s frames. Call it once and keep it: its buffers are reused from read to read.
 *
 * @example
 * const readback = createReadback(engine, scene);
 * const read = readback.read();
 * engine.frame(scene, camera, now);
 * const { data, width, height } = await read;
 */
export function createReadback(engine: Engine, scene: Scene): Readback {
  if (engine.destroyed) fail('createReadback: the engine was destroyed');
  if (scene.destroyed) fail('createReadback: the scene was destroyed');
  const core: SceneCore = scene.internal, webgl = engine.backend === 'webgl2';
  const owner = webgl ? (core.host![0] as GlBackend).gl : null;
  /** Waiting for a frame. */
  const queued: Pending[] = [];
  /** Waiting for a frame or for the GPU. */
  const live = new Set<Pending>();
  let copier: ReadbackCopier | null = null, scheduled = false, gone = false;

  /** The task that drew the frame has run. */
  const serve = (): void => {
    scheduled = false;
    for (let i = 0; i < queued.length;) {
      const p = queued[i];
      if (!p.prepared) { i++; continue; }
      p.prepared = false;
      try {
        const copy = copier!.copy(p.request);
        if (copy === null) { i++; continue; }
        copy.then((result) => p.settle(null, result), (error: unknown) => p.settle(error));
      } catch (error) {
        p.settle(error);
      }
      queued.splice(i, 1);
    }
  };

  const remove = addFrameHook(core, (backend, view) => {
    if (queued.length === 0) return false;
    copier ??= webgl ? createGlCopier(backend as Gl, core) : createCopier(backend as Renderer, core);
    let depth = false;
    for (let i = 0; i < queued.length;) {
      const p = queued[i];
      try {
        // A later view of the same frame leaves what an earlier one prepared.
        if (!p.prepared) p.prepared = copier.prepare(p.request, view);
        // Only the frame that serves a depth read keeps its depth: a camera view after it in the same task must not.
        if (view === undefined) depth ||= p.request.depth;
        i++;
      } catch (error) {
        queued.splice(i, 1);
        p.settle(error);
      }
    }
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(serve);
    }
    return depth;
  }, () => {
    gone = true;
    owner?.canvas.removeEventListener('webglcontextlost', remove);
    for (const p of [...live]) {
      p.settle(owner?.lost ? new EngineError('readback: the WebGL 2 context was lost')
        : new EngineError('readback: its reader, scene or engine was destroyed'));
    }
    queued.length = 0;
    copier?.destroy();
  });
  // A queued request may never get another frame after a loss. Release it and in-flight copies together.
  owner?.canvas.addEventListener('webglcontextlost', remove);

  /** The options as a copier takes them, checked. */
  function check(o: ReadbackOptions): ReadbackRequest {
    const { texture, rect, depth = false } = o;
    let target = -1;
    if (texture !== undefined) {
      target = core.viewTargets.findIndex((t) => t.index === texture);
      if (target < 0) fail(`readback: texture ${String(texture)} is not a view target of the scene`);
      if (depth) fail('readback: a view target has no depth; read depth from the canvas frame');
    }
    if (depth && webgl) fail('readback: depth cannot be read on WebGL 2; read it on WebGPU, or write it to a colour in a screen hook');
    if (rect !== undefined) {
      const { x, y, width, height } = rect;
      if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width < 1 || height < 1) {
        fail(`readback: rect must be whole pixels with x, y from 0 and width, height from 1, not ${x}, ${y}, ${width} × ${height}`);
      }
    }
    return { target, rect: rect === undefined ? undefined : { ...rect }, depth };
  }

  return {
    async read(options = {}) {
      const { signal } = options;
      signal?.throwIfAborted();
      if (owner?.lost) fail('readback: the WebGL 2 context was lost');
      if (gone) fail('readback: its reader, scene or engine was destroyed');
      const request = check(options);
      if (live.size >= MAX_READS) fail(`readback: ${MAX_READS} reads are waiting already; await one first`);
      return new Promise((resolve, reject) => {
        let done = false;
        const abort = (): void => {
          const at = queued.indexOf(pending);
          // One not copied yet leaves the queue; a copy under way keeps its place until the GPU is done with its buffer.
          if (at >= 0) { queued.splice(at, 1); live.delete(pending); }
          done = true;
          reject(signal!.reason);
        };
        const pending: Pending = {
          request,
          prepared: false,
          settle(error, result) {
            live.delete(pending);
            signal?.removeEventListener('abort', abort);
            if (done) return;
            done = true;
            if (result === undefined) reject(error as Error); else resolve(result);
          },
        };
        signal?.addEventListener('abort', abort, { once: true });
        live.add(pending);
        queued.push(pending);
      });
    },
    destroy: remove,
  };
}
