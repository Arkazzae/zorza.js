// Shadow maps on the WebGL 2 renderer. shadow-views.ts decides everything that is not GPU work, as it does for the
// WebGPU renderer (shadow-maps.ts): which lights cast into which tiles, their poses and cascade fits, each view's
// casters and which views must be drawn again this frame. Here are the atlas, the casters' draw order table and
// the per-page framebuffers; gl/shadow-pass.ts draws the pass.
//
// Atlas: DEPTH_COMPONENT32F (WebGPU's depth32float), a 2D array of pages of side knobs.shadowMapSize, one
// framebuffer per page with its layer as the depth attachment. A WebGL 2 scene has no static chunks (its statics are
// in the dynamic set, gl/scene.ts), so every caster is culled per view from the dynamic set, and a view that must be
// drawn again (updateList: it moved, or a caster in its volume moved, appeared or went) is drawn alone under the
// scissor; the other tiles keep what they hold. Where movers stand over still casters, those are kept in a second
// array and copied in (shadow-cache.ts). The order table is the views' caster order ranges (ShadowViews.order), bound
// in place of the dynamic set's draw order while the pass draws.
//
// The cascades fit against the box of the statics (static-merge.ts fitGlStaticBounds), which is StaticWorld.bounds for the
// same content unless the WebGPU scene merged some statics (a merged mesh's box is that of its moved vertices).

import type { Gl } from '../../gpu/gl.ts';
import type { GlBuffer, GlTexture, GlTextureCounter, GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import type { DynamicSet } from '../dynamic-draws.ts';
import type { LightList } from '../lights.ts';
import type { MeshArena } from '../meshes.ts';
import type { QualityKnobs } from '../quality.ts';
import { createShadowViews, type ShadowViews } from '../shadow-views.ts';
import type { GlDynamicStores } from './dynamic-tables.ts';
import type { GlTable } from './tables.ts';

export interface GlShadows extends ShadowViews {
  readonly frame: typeof import('./shadow-pass.ts') | null;
  readonly gl: WebGL2RenderingContext;
  /** The sampled atlas (null without views: the renderer's empty one is bound instead). */
  readonly atlas: GlTexture | null;
  /** Per page: the framebuffer drawing into its layer. */
  readonly framebuffers: WebGLFramebuffer[];
  /** The views' caster order ranges, R32UI (null without views). */
  orderTable: GlTable | null;
  /** The atlas's bytes, and the static cache's once it is made. */
  bytes: number;
  /** The static cache (shadow-cache.ts), made with the caster buffers. */
  cache?: import('./shadow-cache.ts').GlShadowCache;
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
export function createGlShadows(record: Gl, mem: GpuMemory, knobs: QualityKnobs, lights: LightList, frame: GlShadows['frame']): GlShadows {
  const gl = record.gl;
  const views = createShadowViews(knobs, lights, frame);
  const framebuffers: WebGLFramebuffer[] = [];
  const atlas = frame?.createAtlas(record, mem, views, framebuffers) ?? null;
  const sh: GlShadows = {
    ...views, frame, gl, atlas, framebuffers, orderTable: null, bytes: atlas !== null ? views.pageSize * views.pageSize * views.pages * 4 : 0,
    uploadBytes: 0, dyn: null, arena: null,
  };
  return sh;
}
