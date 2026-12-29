// The static shadow cache of the WebGL 2 renderer, loaded with gl/shadow-pass.ts. A view with movers over still
// casters keeps the depth of the still ones in a second array of the atlas's shape: its tile is copied into the atlas
// (blitFramebuffer of the depth, exact for one format and size) and only the movers are drawn over it. The array is
// made the first time a view needs it and stays until the scene is released.
//
// Still casters are the scene's statics (DynamicSet.staticSlot) but those a vertex hook moves with time; everything
// else is a mover. What the cache holds is stale when the view's static depth is (ShadowViews.staticValid: the view
// was refit, or scene edits changed casters), which the cullStatic hook records. The frame a view is stale draws all
// its casters straight into the atlas, so a cascade that scrolls every frame costs what it did without a cache.

import type { Gl } from '../../gpu/gl.ts';
import { COUNT_NONE, record as own, release, type GlTexture, type GpuMemory, type OwnedGpuObject } from '../../gpu/resources.ts';
import { D_FIRST_INSTANCE, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import type { GlRenderScene } from './scene.ts';
import { createDepthArray, type GlShadows } from './shadows.ts';

export interface GlShadowCache {
  /** False: every view draws all its casters (the driver refused the depth copy, or a test turned the cache off). */
  on: boolean;
  readonly record: Gl;
  readonly mem: GpuMemory;
  texture: GlTexture | null;
  /** Per page: the framebuffer of the cache's layer. */
  readonly framebuffers: WebGLFramebuffer[];
  readonly owned: OwnedGpuObject[];
  /** Per view: the cache tile holds the still casters as the view is now. */
  readonly held: Uint8Array;
  /** Per view: its static depth went stale since it was last drawn. */
  readonly fresh: Uint8Array;
  /** Per entry of the view being drawn: how many of its instances, first in its range, are still. */
  statics: Int32Array;
  /** The movers of one entry, while its range is sorted. */
  scratch: Uint32Array;
  /** The still and moving instances of the view splitCasters took last. */
  still: number;
  moving: number;
  /** The first copy was read back from the driver's error state. */
  checked: boolean;
}

export function createShadowCache(record: Gl, mem: GpuMemory, views: number): GlShadowCache {
  return {
    on: true, record, mem, texture: null, framebuffers: [], owned: [], held: new Uint8Array(views), fresh: new Uint8Array(views),
    statics: new Int32Array(0), scratch: new Uint32Array(0), still: 0, moving: 0, checked: false,
  };
}

/**
 * Orders each entry of view v's caster list still casters first and records their number (cache.statics), and the
 * view's totals (cache.still, cache.moving). Allocation-free once sized.
 */
export function splitCasters(cache: GlShadowCache, scene: GlRenderScene, v: number): void {
  const sh = scene.shadows, dyn = scene.dynamic, variants = scene.variants;
  const list = sh.lists[v], d = list.data, order = sh.order;
  if (cache.scratch.length < sh.itemCapacity) {
    cache.scratch = new Uint32Array(sh.itemCapacity);
    cache.statics = new Int32Array(sh.itemCapacity);
  }
  const scratch = cache.scratch;
  let still = 0, moving = 0;
  for (let k = 0; k < list.count; k++) {
    const o = k * DRAW_FIELDS, first = d[o + D_FIRST_INSTANCE], end = first + d[o + D_INSTANCE_COUNT];
    const hook = variants[d[o + D_PIPELINE]].hook, timed = hook !== null && hook.vertex && hook.castShadows;
    let n = first, m = 0;
    for (let i = first; i < end; i++) {
      const item = order[i];
      if (!timed && dyn.staticSlot[dyn.itemInstance[item]] === 1) order[n++] = item;
      else scratch[m++] = item;
    }
    for (let i = 0; i < m; i++) order[n + i] = scratch[i];
    cache.statics[k] = n - first;
    still += n - first;
    moving += m;
  }
  cache.still = still;
  cache.moving = moving;
}

/**
 * Makes the cache array and its framebuffers on the active texture unit, leaving the array bound there. False when
 * the driver refuses them; the cache is then off.
 */
export function makeCache(cache: GlShadowCache, sh: GlShadows): boolean {
  const { record, mem } = cache, gl = record.gl;
  cache.texture = createDepthArray(record, mem, 'shadow atlas (static cache)', sh.pageSize, sh.pages);
  sh.bytes += sh.pageSize * sh.pageSize * sh.pages * 4;
  for (let p = 0; p < sh.pages; p++) {
    const fb = gl.createFramebuffer();
    if (fb === null) return refuseCache(cache, sh, 'createFramebuffer failed');
    cache.framebuffers.push(fb);
    cache.owned.push(own(mem, { gl, label: 'shadow cache framebuffer', destroy: () => { if (!record.lost) gl.deleteFramebuffer(fb); } }, COUNT_NONE, 0));
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, cache.texture.handle, 0, p);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) return refuseCache(cache, sh, `framebuffer status 0x${status.toString(16)}`);
  }
  return true;
}

/**
 * Copies tile (x, y, size) of page from the cache into the atlas and leaves the atlas page as the draw framebuffer.
 * False when the driver refuses the copy (asked once: getError waits for the driver); the cache is then off.
 */
export function copyTile(cache: GlShadowCache, sh: GlShadows, page: number, x: number, y: number, size: number): boolean {
  const gl = cache.record.gl, check = !cache.checked;
  // Errors left by earlier calls are not the copy's.
  if (check) for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, cache.framebuffers[page]);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sh.framebuffers[page]);
  gl.blitFramebuffer(x, y, x + size, y + size, x, y, x + size, y + size, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  if (!check) return true;
  cache.checked = true;
  const error = gl.getError();
  return error === gl.NO_ERROR || gl.isContextLost() || refuseCache(cache, sh, `error 0x${error.toString(16)}`);
}

/** Turns the cache off for this scene and releases what it made. Returns false. */
function refuseCache(cache: GlShadowCache, sh: GlShadows, why: string): false {
  cache.on = false;
  for (const r of cache.owned) release(cache.mem, r);
  cache.owned.length = 0;
  cache.framebuffers.length = 0;
  if (cache.texture !== null) release(cache.mem, cache.texture);
  cache.texture = null;
  sh.bytes -= sh.pageSize * sh.pageSize * sh.pages * 4;
  // development only {
  console.warn(`[zorza] this driver refuses the copy of static shadow depth (${why}), so every shadow view draws its static casters again whenever a caster moves`);
  // } development only
  void why;
  return false;
}
