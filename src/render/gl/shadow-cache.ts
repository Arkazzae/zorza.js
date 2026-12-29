// The static shadow cache of the WebGL 2 renderer, loaded with gl/shadow-pass.ts. A view with movers over still
// casters keeps the depth of the still ones in a second array of the atlas's shape: its tile is copied into the atlas
// (blitFramebuffer of the depth, exact for one format and size) and only the movers are drawn over it. The array is
// made the first time a view needs it and stays until the scene is released.
//
// A copy costs by the tile's texels, a still caster by its triangles and draw calls, so a view uses the cache only
// while its still casters cost more than the copy (decideView). Each view is decided when it is first drawn, again
// after a scene edit changed casters and when it moved to another light, never otherwise: a cascade that scrolls
// keeps its decision. The array is made when the first view passes, and a scene where none does has none.
//
// Still casters are the scene's statics (DynamicSet.staticSlot) but those a vertex hook moves with time; everything
// else is a mover. What the cache holds is stale when the view's static depth is (ShadowViews.staticValid: the view
// was refit, or scene edits changed casters), which the cullStatic hook records. The frame a view is stale draws all
// its casters straight into the atlas, so a cascade that scrolls every frame costs what it did without a cache.

import type { Gl } from '../../gpu/gl.ts';
import { COUNT_NONE, record as own, release, type GlTexture, type GpuMemory, type OwnedGpuObject } from '../../gpu/resources.ts';
import { D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import type { GlRenderScene } from './scene.ts';
import { createDepthArray, type GlShadows } from './shadows.ts';

// The rule's weights, in still triangles: what one still draw call and one texel copied cost. Measured 2026-12-29 on
// an RTX 4070 SUPER (ANGLE on GL), EXT_disjoint_timer_query, each operation repeated in every frame of a plain WebGL 2
// page: a blit of a filled depth tile 0.017 ns a texel at 2048, 0.021 at 1024 and 0.033 at 512; a depth-only draw
// call 0.075 us of CPU; a triangle of a few texels 0.22 ns. In the engine's shadow pass, whose triangles are often
// smaller than a texel, 59 million fewer of them saved 4.3 ms, 0.07 ns each. So a texel is worth 0.1 to 0.3
// triangles and a draw call some 1,000 to 3,000. The texel weight is set above that, to leave the cache off where
// the gain would be too small to tell.
const DRAW_WEIGHT = 2000, TEXEL_WEIGHT = 0.55;
/** A view turns the cache on above the copy's cost and off below this share of it, so that it does not flip. */
const OFF_SHARE = 0.7;

export interface GlShadowCache {
  /** False: every view draws all its casters (the driver refused the depth copy, or a test turned the cache off). */
  on: boolean;
  readonly record: Gl;
  readonly mem: GpuMemory;
  /** True: every view with still casters uses the cache, whatever they cost (tests and check pages). */
  force: boolean;
  texture: GlTexture | null;
  /** Per page: the framebuffer of the cache's layer. */
  readonly framebuffers: WebGLFramebuffer[];
  readonly owned: OwnedGpuObject[];
  /** Per view: the cache tile holds the still casters as the view is now. */
  readonly held: Uint8Array;
  /** Per view: its still casters cost more than the copy (decideView). */
  readonly use: Uint8Array;
  /** Per view: the light it was decided for, -1 before the first decision and after an edit changed casters. */
  readonly decided: Int32Array;
  /** Per view: its static depth went stale since it was last drawn. */
  readonly fresh: Uint8Array;
  /** Per entry of the view being drawn: how many of its instances, first in its range, are still. */
  statics: Int32Array;
  /** The movers of one entry, while its range is sorted. */
  scratch: Uint32Array;
  /** The still and moving instances of the view splitCasters took last. */
  still: number;
  moving: number;
  /** The still triangles and draw calls of that view. */
  triangles: number;
  draws: number;
  /** The first copy was read back from the driver's error state. */
  checked: boolean;
}

export function createShadowCache(record: Gl, mem: GpuMemory, views: number): GlShadowCache {
  return {
    on: true, force: false, record, mem, texture: null, framebuffers: [], owned: [], held: new Uint8Array(views), use: new Uint8Array(views),
    decided: new Int32Array(views).fill(-1), fresh: new Uint8Array(views), statics: new Int32Array(0), scratch: new Uint32Array(0),
    still: 0, moving: 0, triangles: 0, draws: 0, checked: false,
  };
}

/**
 * Orders each entry of view v's caster list still casters first and records their number (cache.statics), and the
 * view's totals (cache.still, moving, triangles and draws). Allocation-free once sized.
 */
export function splitCasters(cache: GlShadowCache, scene: GlRenderScene, v: number): void {
  const sh = scene.shadows, dyn = scene.dynamic, variants = scene.variants;
  const list = sh.lists[v], d = list.data, order = sh.order;
  if (cache.scratch.length < sh.itemCapacity) {
    cache.scratch = new Uint32Array(sh.itemCapacity);
    cache.statics = new Int32Array(sh.itemCapacity);
  }
  const scratch = cache.scratch;
  const indices = scene.arena.geometry.indexCount;
  let still = 0, moving = 0, triangles = 0, draws = 0;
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
    if (n > first) {
      triangles += ((list.ranges?.[2 * k + 1] ?? indices[d[o + D_GEOMETRY]]) / 3) * (n - first);
      draws++;
    }
  }
  cache.still = still;
  cache.moving = moving;
  cache.triangles = triangles;
  cache.draws = draws;
}

/**
 * Whether view v uses the cache, from the still casters splitCasters counted last and the texels of its tile.
 * Between the two thresholds it stays as it was.
 */
export function decideView(cache: GlShadowCache, sh: GlShadows, v: number): void {
  const load = cache.triangles + DRAW_WEIGHT * cache.draws, copy = TEXEL_WEIGHT * sh.size[v] * sh.size[v];
  if (load > copy) cache.use[v] = 1;
  else if (load < OFF_SHARE * copy) cache.use[v] = 0;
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
