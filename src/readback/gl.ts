// zorzajs/readback on WebGL 2: readPixels into a pixel pack buffer, a fence, and a poll of the fence that never waits;
// the bytes are fetched once it has passed. Buffers are kept for later reads.

import { fail } from '../core/assert.ts';
import type { Gl } from '../gpu/gl.ts';
import { release, type GlBuffer, type GlTexture } from '../gpu/resources.ts';
import { createGlBuffer } from '../gpu/resources-gl.ts';
import type { SceneCore } from '../render/backend.ts';
import type { ReadbackCopier, ReadbackRequest, ReadbackResult } from './types.ts';

/** Milliseconds between looks at a fence. */
const POLL = 2;

export function createGlCopier(owner: Gl, scene: SceneCore): ReadbackCopier {
  const { gl } = owner;
  const pool: GlBuffer[] = [];
  const syncs = new Set<WebGLSync>();
  let destroyed = false;
  // Restoration can make isContextLost() false again. The old engine never owns that context again.
  const lost = (): boolean => owner.lost || gl.isContextLost();

  /** Settles when the fence has passed, looking at it without waiting. */
  async function passed(sync: WebGLSync): Promise<void> {
    // Without a flush a fence may never pass while no frame follows.
    gl.flush();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, POLL));
      if (destroyed) fail('readback: its scene or engine was destroyed');
      if (lost()) fail('readback: the WebGL 2 context was lost');
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.WAIT_FAILED) fail('readback: waiting for the GPU failed');
      if (status !== gl.TIMEOUT_EXPIRED) return;
    }
  }

  function copy(request: ReadbackRequest): Promise<ReadbackResult> {
    if (lost()) fail('readback: the WebGL 2 context is lost');
    const target = request.target < 0 ? null : scene.viewTargets[request.target] as unknown as { readonly texture: GlTexture; readonly width: number; readonly height: number };
    const width = target === null ? gl.drawingBufferWidth : target.width;
    const height = target === null ? gl.drawingBufferHeight : target.height;
    const rect = request.rect ?? { x: 0, y: 0, width, height };
    if (rect.x + rect.width > width || rect.y + rect.height > height) {
      fail(`readback: rect ${rect.x}, ${rect.y}, ${rect.width} × ${rect.height} reaches outside the ${width} × ${height} picture`);
    }
    const { width: w, height: h } = rect;
    const texel = target === null ? 4 : 16, size = w * h * texel;
    const at = pool.findIndex((p) => p.size >= size);
    // One too small gives way to the larger one, so the pool holds no more buffers than reads were ever in flight.
    if (at < 0) release(scene.mem, pool.shift() ?? null);
    const pooled = at >= 0 ? pool.splice(at, 1)[0] : createGlBuffer(owner, scene.mem, 'readback', size, gl.PIXEL_PACK_BUFFER, gl.STREAM_READ);
    let framebuffer: WebGLFramebuffer | null = null;
    if (target !== null) {
      framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture.handle, 0);
    } else gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pooled.handle);
    // The canvas's rows count from the bottom; a view target's from its top, as its texture coordinates do.
    const y = target === null ? height - rect.y - h : rect.y;
    gl.readPixels(rect.x, y, w, h, gl.RGBA, target === null ? gl.UNSIGNED_BYTE : gl.FLOAT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    if (framebuffer !== null) gl.deleteFramebuffer(framebuffer);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
    return fetch(sync, pooled, target === null, w, h);
  }

  /** The bytes of a copy issued, once its fence has passed. */
  async function fetch(sync: WebGLSync, pooled: GlBuffer, canvas: boolean, w: number, h: number): Promise<ReadbackResult> {
    syncs.add(sync);
    try {
      await passed(sync);
    } catch (error) {
      // Nothing takes a buffer from a destroyed reader's pool.
      if (destroyed || lost()) release(scene.mem, pooled);
      else pool.push(pooled);
      throw error;
    } finally {
      if (syncs.delete(sync) && !lost()) gl.deleteSync(sync);
    }
    const data = canvas ? new Uint8Array(w * h * 4) : new Float32Array(w * h * 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pooled.handle);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    pool.push(pooled);
    const base = { width: w, height: h, rowOrder: 'top-down' } as const;
    if (!canvas) return { ...base, format: 'rgba32float', data: data as Float32Array };
    // Rows turned to run from the top.
    const flipped = new Uint8Array(data.length), row = w * 4;
    for (let i = 0; i < h; i++) flipped.set((data as Uint8Array).subarray((h - 1 - i) * row, (h - i) * row), i * row);
    return { ...base, format: 'rgba8unorm', data: flipped };
  }

  return {
    // Every request but depth, which is refused before it is queued, can be served by any frame.
    prepare: () => true,
    copy,
    destroy() {
      destroyed = true;
      for (const buffer of pool.splice(0)) release(scene.mem, buffer);
      if (!lost()) for (const sync of syncs) gl.deleteSync(sync);
      syncs.clear();
    },
  };
}
