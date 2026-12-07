// Shadow maps on the WebGL 2 renderer. shadow-views.ts decides everything that is not GPU work, as it does for the
// WebGPU renderer (shadow-maps.ts): which lights cast into which tiles, their poses and cascade fits, each view's
// casters and which views must be drawn again this frame. Here are the atlas, the casters' draw order table and
// the per-page framebuffers; gl/renderer.ts draws the pass.
//
// Atlas: DEPTH_COMPONENT32F (WebGPU's depth32float), a 2D array of pages of side knobs.shadowMapSize, one
// framebuffer per page with its layer as the depth attachment. It has no static cache: a WebGL 2 scene has no static
// chunks (its statics are in the dynamic set, gl/scene.ts), so every caster is culled per view from the dynamic set,
// and a view that must be drawn again (updateList: it moved, or a caster in its volume moved, appeared or went) is
// drawn alone: its tile cleared under the scissor, then its casters. The other tiles keep what they hold. The order
// table is the views' caster order ranges (ShadowViews.order), bound in place of the dynamic set's draw order while
// the pass draws.
//
// The cascades fit against the box of the statics (shadow-views.ts slotBounds), which is StaticWorld.bounds for the
// same content unless the WebGPU scene merged some statics (a merged mesh's box is that of its moved vertices).

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { createGlTexture, type GlBuffer, type GlTexture, type GlTextureCounter, type GpuMemory } from '../../gpu/resources.ts';
import type { Camera } from '../../scene/camera.ts';
import type { DynamicSet } from '../dynamic-draws.ts';
import type { LightList } from '../lights.ts';
import type { MeshArena } from '../meshes.ts';
import type { QualityKnobs } from '../quality.ts';
import { createShadowViews, fitCasterLists, prepareShadowViews, slotBounds, type ShadowViews } from '../shadow-views.ts';
import type { GlDynamicStores } from './dynamic-tables.ts';
import { createGlTable, growGlTable, writeGlTable, type GlTable } from './tables.ts';

export interface GlShadows extends ShadowViews {
  readonly gl: WebGL2RenderingContext;
  /** The sampled atlas (null without views: the renderer's empty one is bound instead). */
  readonly atlas: GlTexture | null;
  /** Per page: the framebuffer drawing into its layer. */
  readonly framebuffers: WebGLFramebuffer[];
  /** The views' caster order ranges, R32UI (null without views). */
  orderTable: GlTable | null;
  readonly bytes: number;
  /** Bytes the order ranges uploaded this frame. */
  uploadBytes: number;
  dyn: DynamicSet<GlDynamicStores> | null;
  arena: MeshArena<GlBuffer> | null;
}

/** A sampler for the atlas: linear filtering of the comparison, lit when the fragment's depth is ≥ the stored one (reverse-Z). */
export function createShadowSampler(gl: WebGL2RenderingContext): WebGLSampler | null {
  const s = gl.createSampler();
  if (s === null) return null;
  gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(s, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.samplerParameteri(s, gl.TEXTURE_COMPARE_FUNC, gl.GEQUAL);
  return s;
}

/**
 * A depth array texture of `pages` layers of side `size`, one level, left bound to TEXTURE_2D_ARRAY on the active
 * unit. An atlas counts as a render target, as the WebGPU one does; `counter` says otherwise (the empty atlas).
 */
export function createDepthArray(record: Gl, mem: GpuMemory, label: string, size: number, pages: number, counter: GlTextureCounter = 'target'): GlTexture {
  const gl = record.gl;
  return createGlTexture(record, mem, {
    label, width: size, height: size, layers: pages, internalFormat: gl.DEPTH_COMPONENT32F, bytesPerTexel: 4, target: gl.TEXTURE_2D_ARRAY,
  }, counter);
}

/**
 * Assigns the views of the lights that ask for shadows (shadow-views.ts createShadowViews) and creates the atlas and
 * its framebuffers. `knobs.shadowMapSize` 0 assigns none. Load time.
 */
export function createGlShadows(record: Gl, mem: GpuMemory, knobs: QualityKnobs, lights: LightList): GlShadows {
  const gl = record.gl;
  const views = createShadowViews(knobs, lights, knobs.shadowMapSize > 0);
  const framebuffers: WebGLFramebuffer[] = [];
  let atlas: GlTexture | null = null;
  if (views.viewCount > 0) {
    atlas = createDepthArray(record, mem, 'shadow atlas', views.pageSize, views.pages);
    for (let p = 0; p < views.pages; p++) {
      const fb = gl.createFramebuffer();
      if (fb === null) break;
      framebuffers.push(fb);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, atlas.handle, 0, p);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !record.lost) fail(`shadow atlas page ${p}: the framebuffer is incomplete (status 0x${status.toString(16)})`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }
  const sh: GlShadows = {
    ...views, gl, atlas, framebuffers, orderTable: null, bytes: atlas !== null ? views.pageSize * views.pageSize * views.pages * 4 : 0,
    uploadBytes: 0, dyn: null, arena: null,
  };
  return sh;
}

/**
 * Connects the scene's dynamic set, whose first `statics` slots are the content's statics, and sizes the casters'
 * order. Load time, after the statics are spawned.
 */
export function bindGlShadows(record: Gl, mem: GpuMemory, sh: GlShadows, dyn: DynamicSet<GlDynamicStores>, arena: MeshArena<GlBuffer>, statics: number, maxTableRows: number): void {
  sh.dyn = dyn; sh.arena = arena;
  if (sh.viewCount === 0) return;
  // Movement tracking: which instances moved since a view was drawn (dynamic-draws.ts, trackMoves).
  dyn.trackMoves = true;
  slotBounds(sh.bounds, dyn, arena, statics);
  const gl = record.gl;
  sh.hooks = {
    cullStatic: null,
    uploadOrder: (v, n) => {
      const base = v * sh.itemCapacity * 4;
      writeGlTable(gl, sh.orderTable!, base, sh.order.buffer, base, n * 4);
      sh.uploadBytes += n * 4;
    },
    // The pass sets each view's matrix as a uniform (shadowViewProj) from viewProjOf.
    uploadViews: () => {},
  };
  fitOrder(record, mem, sh, maxTableRows);
}

/** Sizes the caster lists and the order table to the dynamic set (load, or the first frame after spawning grew it). */
function fitOrder(record: Gl, mem: GpuMemory, sh: GlShadows, maxTableRows: number): void {
  if (!fitCasterLists(sh)) return;
  const texels = Math.max(1, sh.order.length);
  if (sh.orderTable === null) sh.orderTable = createGlTable(record, mem, 'shadow caster order', 'word', texels, maxTableRows);
  else growGlTable(record, mem, sh.orderTable, texels, maxTableRows);
}

/**
 * Per frame, after the dynamic set's prepare and before the frame uniform is uploaded: the views' fits and casters
 * (shadow-views.ts prepareShadowViews), their order ranges uploaded, the shadow fields of `f` written.
 * `jointsDirty`: joints were written this frame. Allocation-free.
 */
export function prepareGlShadows(
  record: Gl, mem: GpuMemory, sh: GlShadows, lights: LightList, camera: Camera, layers: Float32Array, jointsDirty: boolean, f: Float32Array,
  maxTableRows: number,
): void {
  sh.uploadBytes = 0;
  if (sh.viewCount > 0) fitOrder(record, mem, sh, maxTableRows);
  prepareShadowViews(sh, lights, camera, layers, jointsDirty, f);
}

/** Deletes the framebuffers (the atlas and the table go with the scene's memory scope). */
export function deleteGlShadows(sh: GlShadows, lost: boolean): void {
  if (!lost) for (const fb of sh.framebuffers) sh.gl.deleteFramebuffer(fb);
  sh.framebuffers.length = 0;
}
