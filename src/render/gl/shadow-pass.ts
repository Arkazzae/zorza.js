// Loaded with the first WebGL 2 scene that casts shadows. No pass draws without an atlas.
import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { COUNT_NONE, record as own, type GlBuffer, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import { UNIT_BASE, UNIT_HOOK_TEXTURES, UNIT_INSTANCES, UNIT_JOINTS, UNIT_MATERIALS, UNIT_ORDER, UNIT_SHADOW, UNIT_TRANSFORMS } from '../../../shaders/gl/forward-units.glsl.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import { STORE_RECORDS, STORE_TRANSFORMS, type DynamicSet } from '../dynamic-draws.ts';
import { F_TIME } from '../material-layout.ts';
import type { LightList } from '../lights.ts';
import type { MeshArena } from '../meshes.ts';
import { fitCasterLists } from '../shadow-frame.ts';
import { SHADOW_CONSTANT_BIAS, type ShadowViews } from '../shadow-views.ts';
import type { GlDynamicStores } from './dynamic-tables.ts';
import type { GlDepthProgram, GlPrograms } from './programs.ts';
import type { GlRenderScene } from './scene.ts';
import { copyTile, createShadowCache, decideView, makeCache, splitCasters } from './shadow-cache.ts';
import { createDepthArray, type GlShadows } from './shadows.ts';
import { createGlTable, growGlTable, writeGlTable } from './tables.ts';
import { bindVao, pointVao } from './vertex.ts';

export * from '../shadow-frame.ts';
export { shadowDepthFragmentGlsl, shadowDepthVertexGlsl } from '../../../shaders/gl/shadow.glsl.ts';

export function createAtlas(record: Gl, mem: GpuMemory, views: ShadowViews, framebuffers: WebGLFramebuffer[]): GlTexture | null {
  const gl = record.gl;
  let atlas: GlTexture | null = null;
  if (views.viewCount > 0) {
    atlas = createDepthArray(record, mem, 'shadow atlas', views.pageSize, views.pages);
    for (let p = 0; p < views.pages; p++) {
      const fb = gl.createFramebuffer();
      if (fb === null) break;
      framebuffers.push(fb);
      own(mem, { gl, label: 'shadow framebuffer', destroy: () => { if (!record.lost) gl.deleteFramebuffer(fb); } }, COUNT_NONE, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, atlas.handle, 0, p);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) fail(`shadow atlas page ${p}: the framebuffer is incomplete (status 0x${status.toString(16)})`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }
  return atlas;
}

/** Connects the caster buffers after the scene has fitted its static bounds. */
export function bindGlShadows(record: Gl, mem: GpuMemory, sh: GlShadows, dyn: DynamicSet<GlDynamicStores>, arena: MeshArena<GlBuffer>, maxTableRows: number): void {
  sh.dyn = dyn; sh.arena = arena;
  if (sh.viewCount === 0) return;
  // Movement tracking: which instances moved since a view was drawn (dynamic-draws.ts, trackMoves).
  dyn.trackMoves = true;
  const cache = sh.cache = createShadowCache(record, mem, sh.viewCount);
  sh.hooks = {
    // The statics are casters of the dynamic set here: this only learns that the view's static depth went stale.
    cullStatic: (v) => {
      if (sh.staticValid[v] === 0) cache.fresh[v] = 1;
      return 0;
    },
    // The pass uploads a view's range when it draws it, in the order it draws it in.
    uploadOrder: () => {},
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
 * (shadow-frame.ts prepareShadowViews), their order ranges uploaded, the shadow fields of `f` written.
 * [jointFirst, jointEnd): the joints written this frame. Allocation-free.
 */
export function prepareGlShadows(
  record: Gl, mem: GpuMemory, sh: GlShadows, lights: LightList, camera: Camera, layers: Float32Array, jointFirst: number, jointEnd: number, f: Float32Array,
  maxTableRows: number,
): void {
  sh.uploadBytes = 0;
  if (sh.viewCount > 0) fitOrder(record, mem, sh, maxTableRows);
  sh.frame?.prepareShadowViews(sh, lights, camera, layers, jointFirst, jointEnd, f);
}

interface ShadowHost {
  programs: GlPrograms;
  frame: Float32Array;
  white: GlTexture;
  emptyAtlas: GlTexture;
  clearDepth: Float32Array<ArrayBuffer>;
  bindUnit(unit: number, texture: WebGLTexture): void;
  bindMaterialTexture(unit: number, texture: WebGLTexture, sampler: WebGLSampler, target?: GLenum): void;
  bindMorph(scene: GlRenderScene): void;
}

/** What of a view's caster list is drawn: all of it, or the entries' still or moving instances (splitCasters). */
const ALL = 0, STILL = 1, MOVING = 2;

/** Draws the casters of view v (`part` of each entry) into the bound framebuffer's tile. Returns the triangle count. */
function drawCasters(scene: GlRenderScene, host: ShadowHost, v: number, part: number): number {
  const { programs, frame, white, bindMaterialTexture } = host;
  const sh = scene.shadows, gl = sh.gl, g = scene.arena.geometry, variants = scene.variants, layouts = programs.layouts;
  const groups = scene.materials.bindGroups, stretchBase = scene.dynamic.capacity * 2;
  const list = sh.lists[v], d = list.data, viewProj = sh.viewProjOf[v], statics = sh.cache!.statics;
  // Uniforms belong to a program: each view sets its matrix again on the programs it uses.
  let pipeline = -1, group = -1, vaoKey = -1, first = -1, programBase = -1, stream = 0, triangles = 0;
  let program: GlDepthProgram | null = null;
  for (let k = 0; k < list.count; k++) {
    const o = k * DRAW_FIELDS;
    let start = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
    if (part === STILL) n = statics[k];
    else if (part === MOVING) { start += statics[k]; n -= statics[k]; }
    if (n === 0) continue;
    const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
    if (p !== pipeline) {
      pipeline = p;
      const depth = variants[p].depth!, hook = variants[p].hook;
      stream = hook !== null ? scene.hookSlot[hook.id] : 0;
      if (depth !== program) {
        program = depth;
        gl.useProgram(depth.program);
        gl.uniformMatrix4fv(depth.viewProj, false, viewProj);
        if (depth.stretchBase !== null) gl.uniform1ui(depth.stretchBase, stretchBase);
        // A casting vertex hook's time and material stride (gl/hooks.ts hookDepthGlsl; WebGPU's view uniform).
        if (depth.hook !== null) gl.uniform4f(depth.hook, frame[F_TIME], scene.materials.count, scene.fieldLayout?.vec4s ?? 0, 0);
        first = -1;
        programBase = -1;
      }
    }
    if (b !== group) {
      group = b;
      const mg = groups[b];
      gl.activeTexture(gl.TEXTURE0 + UNIT_BASE);
      gl.bindTexture(gl.TEXTURE_2D, mg.base !== null ? mg.base.handle : white.handle);
      gl.bindSampler(UNIT_BASE, mg.sampler);
      // A casting vertex hook samples its textures in the depth pass too (textureSampleLevel).
      for (let t = 0; t < mg.hookTextures.length; t++) {
        const h = mg.hookTextures[t] ?? white;
        bindMaterialTexture(UNIT_HOOK_TEXTURES + t, h.handle, mg.sampler, h.target);
      }
    }
    const l = g.layout[geo], f = g.indexFormat[geo], key = (stream * 2 + l) * 2 + f;
    if (key !== vaoKey) { vaoKey = key; bindVao(scene, gl, layouts, l, f, stream); }
    const base = g.baseVertex[geo];
    if (scene.vaoBase[key] !== base) {
      pointVao(scene, gl, layouts, l, base, stream);
      scene.vaoBase[key] = base;
    }
    if (program!.baseVertex !== null && base !== programBase) { programBase = base; gl.uniform1i(program!.baseVertex, base); }
    if (start !== first) { first = start; gl.uniform1ui(program!.firstInstance, start); }
    const count = list.ranges?.[2 * k + 1] ?? g.indexCount[geo], from = list.ranges?.[2 * k] ?? g.firstIndex[geo];
    gl.drawElementsInstanced(gl.TRIANGLES, count, f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, from * (f === 0 ? 2 : 4), n);
    triangles += (count / 3) * n;
    sh.draws++;
  }
  return triangles;
}

/**
 * The shadow pass: each view prepareGlShadows chose (updateList), its tile cleared under the scissor and its
 * casters drawn with the depth programs, or, for a view with movers whose static casters are cached, the cached
 * tile copied in and the movers drawn over it (shadow-cache.ts). Returns the triangle count. Allocation-free but
 * the first time the cache is needed.
 */
export function drawShadows(scene: GlRenderScene, host: ShadowHost): number {
  const { emptyAtlas, clearDepth, bindUnit, bindMorph } = host;
  const sh = scene.shadows, gl = sh.gl, cache = sh.cache!;
  sh.passes = 0;
  if (sh.updateCount === 0) return 0;
  const tables = scene.dynamic.stores.tables;
  // The atlas is not left on the unit the forward programs sample it from while the pass draws into it.
  gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, emptyAtlas.handle);
  bindUnit(UNIT_INSTANCES, tables[STORE_RECORDS].texture.handle);
  bindUnit(UNIT_TRANSFORMS, tables[STORE_TRANSFORMS].texture.handle);
  bindUnit(UNIT_ORDER, sh.orderTable!.texture.handle);
  bindUnit(UNIT_JOINTS, scene.jointTable.texture.handle);
  bindUnit(UNIT_MATERIALS, scene.materials.params.texture.handle);
  bindMorph(scene);
  gl.disable(gl.BLEND);
  gl.disable(gl.CULL_FACE);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.GEQUAL);
  gl.depthMask(true);
  gl.enable(gl.SCISSOR_TEST);
  // shadow-pipelines.ts DEPTH_STATE: no slope-scaled bias (GL's factor), as the receivers' offset towards the light
  // scales with their slope (shadow-sample.glsl.ts offsetLookup), and the constant one (units, 0).
  gl.enable(gl.POLYGON_OFFSET_FILL);
  gl.polygonOffset(0, SHADOW_CONSTANT_BIAS);
  // As on WebGPU, `cacheEnabled` false turns the cache off; hooked casters clear it too, and are movers here instead.
  const cached = cache.on && (sh.cacheEnabled || sh.animated);
  let bound = -1, triangles = 0, staticRenders = 0;
  for (let i = 0; i < sh.updateCount; i++) {
    const v = sh.updateList[i], page = sh.page[v], list = sh.lists[v];
    const x = sh.x[v], y = sh.y[v], size = sh.size[v];
    const fresh = cache.fresh[v] !== 0;
    cache.fresh[v] = 0;
    if (fresh || !cached) cache.held[v] = 0;
    let copy = false;
    const decide = cache.decided[v] !== sh.lightOf[v];
    if (cached && cache.on && (decide || (!fresh && (cache.force || cache.use[v] !== 0)))) {
      splitCasters(cache, scene, v);
      if (decide) {
        decideView(cache, sh, v);
        cache.decided[v] = sh.lightOf[v];
      }
      const use = cache.force || cache.use[v] !== 0;
      // Nothing to keep without still casters, nothing to gain without movers over them.
      copy = use && !fresh && cache.still > 0 && (cache.held[v] !== 0 || cache.moving > 0);
      // Made here, at the decision, so that no later frame allocates it.
      if (use && cache.still > 0 && cache.texture === null) {
        gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
        if (!makeCache(cache, sh)) copy = false;
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, emptyAtlas.handle);
        bound = -1;
      }
    }
    if (!cached || cache.use[v] === 0 && !cache.force) cache.held[v] = 0;
    if (list.count > 0) {
      const base = v * sh.itemCapacity, last = (list.count - 1) * DRAW_FIELDS;
      const n = list.data[last + D_FIRST_INSTANCE] + list.data[last + D_INSTANCE_COUNT] - base;
      // The upload binds the table on the active unit: the atlas's, whose 2D binding nothing samples.
      gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
      writeGlTable(gl, sh.orderTable!, base * 4, sh.order.buffer, base * 4, n * 4);
      sh.uploadBytes += n * 4;
    }
    gl.viewport(x, y, size, size);
    gl.scissor(x, y, size, size);
    sh.passes++;
    if (copy && cache.held[v] === 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, cache.framebuffers[page]);
      gl.clearBufferfv(gl.DEPTH, 0, clearDepth);
      triangles += drawCasters(scene, host, v, STILL);
      cache.held[v] = 1;
      staticRenders++;
      bound = -1;
    }
    if (copy) {
      if (copyTile(cache, sh, page, x, y, size)) {
        bound = page;
        triangles += drawCasters(scene, host, v, MOVING);
        continue;
      }
      bound = -1;
    }
    if (page !== bound) { bound = page; gl.bindFramebuffer(gl.FRAMEBUFFER, sh.framebuffers[page]); }
    gl.clearBufferfv(gl.DEPTH, 0, clearDepth);
    triangles += drawCasters(scene, host, v, ALL);
    staticRenders++;
  }
  sh.staticRenders = staticRenders;
  gl.disable(gl.POLYGON_OFFSET_FILL);
  gl.disable(gl.SCISSOR_TEST);
  return triangles;
}
