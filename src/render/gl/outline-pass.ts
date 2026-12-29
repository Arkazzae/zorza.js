// The selected-object outline on WebGL 2: the twin of render/outline-pass.ts, which describes the passes. The mask is
// drawn with the shadow depth programs (hooks included) into a DEPTH24_STENCIL8 texture, the stencil holding the set's
// number. Loaded by the first createOutline.

import { fail } from '../../core/assert.ts';
import { finishProgram, startProgram, type Gl } from '../../gpu/gl.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { COUNT_NONE, record as own, release, type GlTexture, type GpuMemory, type OwnedGpuObject } from '../../gpu/resources.ts';
import { OUTLINE_GLSL, OUTLINE_ID_GLSL, OUTLINE_ROW_GLSL, OUTLINE_VERTEX_GLSL } from '../../../shaders/gl/outline.glsl.ts';
import {
  UNIT_BASE, UNIT_HOOK_TEXTURES, UNIT_INSTANCES, UNIT_JOINTS, UNIT_MATERIALS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_ORDER, UNIT_SHADOW,
  UNIT_TRANSFORMS,
} from '../../../shaders/gl/forward-units.glsl.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import { ALL_VISIBILITY } from '../../scene-contract/views.ts';
import type { FrameTime } from '../backend.ts';
import { resolveContent, type ResolvedStatic } from '../content-defaults.ts';
import type { SceneContent } from '../../scene-contract/content-types.ts';
import type { PickedContent } from '../outline-pass.ts';
import { D_BIND_GROUP, D_GEOMETRY, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import { enableDynamicMorphOn, prepareDynamicAt, spawnStatics, createDynamicSetOn, STORE_RECORDS, STORE_TRANSFORMS, type DynamicSet } from '../dynamic-draws.ts';
import {
  KEY_DOUBLE, KEY_HOOK, KEY_MASK, KEY_MIRROR, KEY_MORPH, KEY_SKINNED, KEY_STRETCH, MAX_OUTLINE_SETS, OutlineDraws,
  sceneMaskKeys, SOURCE_LIVE, SOURCE_STATIC, STYLE_WIDTH, variantMaskKey, type OutlineMesh, type OutlineModel, type OutlinePass,
} from '../outline-draws.ts';
import { createGlDynamicStores, type GlDynamicStores } from './dynamic-tables.ts';
import { finishDepth, startDepth, type GlDepthProgram, type GlPrograms } from './programs.ts';
import type { GlRenderScene } from './scene.ts';
import type { FeatureTable } from '../forward-variants.ts';
import { createGlTable, growGlTable, writeGlTable, type GlTable } from './tables.ts';
import { bindVao, pointVao } from './vertex.ts';

/** What the pass needs of the renderer. */
export interface GlOutlineHost {
  readonly record: Gl;
  readonly programs: GlPrograms;
  readonly maxTableRows: number;
  notify(message: string): void;
}

/** The pass a scene's frames call (GlRenderScene's `outline`), on the scene while something is selected. */
export interface GlOutline extends OutlinePass {
  /**
   * Draws the view's outline on the canvas, after the output pass, in `view`'s rectangle (the whole canvas without one).
   * `sceneFbo` is the main pass's framebuffer with the frame's depth in its `renderWidth` × `renderHeight` corner.
   */
  draw(
    key: object, camera: Camera, time: FrameTime,
    view: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly mask: number } | null,
    sceneFbo: WebGLFramebuffer, renderWidth: number, renderHeight: number,
  ): void;
}

export interface OutlineContent {
  /** By the arena's mesh index: the picking copies, for imported instanced copies. */
  readonly meshes: readonly (OutlineMesh | null)[];
  readonly statics: readonly ResolvedStatic[];
}

interface Screen {
  readonly program: WebGLProgram;
  readonly at: ReadonlyMap<string, WebGLUniformLocation>;
}

interface ViewState {
  readonly mem: GpuMemory;
  readonly width: number;
  readonly height: number;
  readonly textures: readonly GlTexture[];
  readonly framebuffers: readonly OwnedGpuObject[];
  readonly mask: WebGLFramebuffer;
  readonly ids: WebGLFramebuffer;
  readonly rows: WebGLFramebuffer;
  /** The scene's depth, single-sampled: the outline's own copy, so no target of the renderer's grows with it. */
  readonly copy: WebGLFramebuffer;
}

interface StaticSet {
  readonly set: DynamicSet<GlDynamicStores>;
  readonly blocks: GlTable | null;
}

interface MaskProgram {
  readonly depth: GlDepthProgram;
  readonly hook: number;
}

/**
 * What every outline of a scene draws with: linked for the first one and the scene's from then on, so that making and
 * destroying outlines links and allocates nothing new.
 */
interface Kept {
  readonly screens: readonly Screen[];
  readonly vao: WebGLVertexArrayObject;
  /** Stands in for a material without a base colour texture. Made at load: making a texture binds it to a unit in use. */
  readonly white: WebGLTexture;
  /** Depth programs by what differs in their text (culling is state): shared by keys, deleted with the scene. */
  readonly linked: Map<number, GlDepthProgram>;
}

/** By the scene's memory scope, which owns all of it. */
const keptBy = new WeakMap<GpuMemory, Kept>();

const holder = (record: Gl, destroy: () => void): OwnedGpuObject & { readonly gl: WebGL2RenderingContext; readonly label: string } =>
  ({ gl: record.gl, label: 'outline', destroy: () => { if (!record.lost) destroy(); } });

function makeKept(record: Gl, mem: GpuMemory): Kept {
  const gl = record.gl;
  const white = createGlTexture(record, mem, { label: 'outline white', width: 1, height: 1, internalFormat: gl.RGBA8, bytesPerTexel: 4 });
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  const screens: Screen[] = [];
  for (const fragment of [OUTLINE_ID_GLSL, OUTLINE_ROW_GLSL, OUTLINE_GLSL]) {
    const program = finishProgram(gl, startProgram(gl, 'outline', OUTLINE_VERTEX_GLSL, fragment));
    own(mem, holder(record, () => gl.deleteProgram(program)), COUNT_NONE, 0);
    const at = new Map<string, WebGLUniformLocation>();
    for (const name of ['setId', 'info', 'margin', 'origin', 'line[0]', 'tint[0]', 'ids', 'maskDepth', 'sceneDepth', 'rows']) {
      const location = gl.getUniformLocation(program, name);
      if (location !== null) at.set(name, location);
    }
    gl.useProgram(program);
    for (const [name, unit] of [['ids', 0], ['maskDepth', 1], ['sceneDepth', 2], ['rows', 1]] as const) {
      const location = at.get(name);
      if (location !== undefined) gl.uniform1i(location, unit);
    }
    screens.push({ program, at });
  }
  const vao = gl.createVertexArray() ?? fail('outline: WebGL could not create a vertex array (context lost?)');
  own(mem, holder(record, () => gl.deleteVertexArray(vao)), COUNT_NONE, 0);
  gl.useProgram(null);
  return { screens, vao, white: white.handle, linked: new Map() };
}

const ALL_PLANES = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
const NO_EYE = new Float64Array(6);

class Outline implements GlOutline {
  private readonly programs = new Map<number, MaskProgram>();
  private readonly draws = new OutlineDraws();
  private views = new WeakMap<object, ViewState>();
  private readonly states = new Set<ViewState>();
  private readonly order: (GlTable | null)[] = [null, null];
  private statics: StaticSet | null = null;
  private staticsVersion = 0;
  private readonly staticSlots = new Map<number, number>();
  private readonly reported = new Set<number>();
  private readonly clearZero = new Float32Array(4);
  private readonly margin = new Float32Array(4);
  private readonly setIds = Float32Array.from({ length: MAX_OUTLINE_SETS }, (_, i) => (i + 1) / 255);
  private destroyed = false;
  private readonly kept: Kept;

  private readonly host: GlOutlineHost;
  private readonly scene: GlRenderScene;
  private readonly model: OutlineModel;
  private readonly content: OutlineContent;

  constructor(host: GlOutlineHost, scene: GlRenderScene, model: OutlineModel, content: OutlineContent) {
    this.host = host; this.scene = scene; this.model = model; this.content = content;
    let kept = keptBy.get(scene.mem);
    if (kept === undefined) keptBy.set(scene.mem, kept = makeKept(host.record, scene.mem));
    this.kept = kept;
  }

  private get features(): FeatureTable {
    // The scene's dynamic set is made with the renderer's table (gl/scene.ts).
    return this.scene.dynamic.features!;
  }

  sync(): void {
    const scene = this.scene as GlOutlined;
    if (!this.destroyed && this.model.active) {
      scene.outline = this;
      return;
    }
    if (scene.outline === this) scene.outline = null;
    this.releaseViews();
    this.releaseStatics();
  }

  async prepare(): Promise<void> {
    const programs = this.host.programs, scene = this.scene;
    programs.shadowCode ??= await import('./shadow-pass.ts');
    if (scene.mem.released || this.destroyed) return;
    const gl = this.host.record.gl;
    for (const key of sceneMaskKeys(scene.arena.geometry, scene.materials)) {
      if (this.programs.has(key)) continue;
      const hookId = Math.floor(key / KEY_HOOK);
      const def = hookId === 0 ? null : programs.hooks.list[hookId] ?? fail(`outline: hook ${hookId} is not registered`);
      const hook = def !== null && def.vertex ? def : null;
      const options = {
        skinned: (key & KEY_SKINNED) !== 0, stretch: (key & KEY_STRETCH) !== 0, mask: (key & KEY_MASK) !== 0, morph: (key & KEY_MORPH) !== 0,
      };
      const text = (key & (KEY_SKINNED | KEY_STRETCH | KEY_MASK | KEY_MORPH)) + (hook !== null ? hook.id * KEY_HOOK : 0);
      let depth = this.kept.linked.get(text);
      if (depth === undefined) {
        depth = finishDepth(programs, startDepth(programs, options, hook), hook);
        this.kept.linked.set(text, depth);
        const program = depth.program;
        own(scene.mem, holder(this.host.record, () => gl.deleteProgram(program)), COUNT_NONE, 0);
      }
      this.programs.set(key, { depth, hook: hook === null ? 0 : hook.id });
    }
    gl.useProgram(null);
    this.reported.clear();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.sync();
    const mem = this.scene.mem;
    for (let i = 0; i < 2; i++) { const t = this.order[i]; if (t !== null) release(mem, t.texture); this.order[i] = null; }
    // The programs, the vertex array and the white texture stay with the scene (Kept).
  }

  private releaseStatics(): void {
    const s = this.statics, mem = this.scene.mem;
    if (s !== null) {
      for (const table of s.set.stores.tables) release(mem, table.texture);
      if (s.blocks !== null) release(mem, s.blocks.texture);
    }
    this.statics = null;
    this.staticSlots.clear();
  }

  /** As outline-pass.ts syncStatics. */
  private syncStatics(): void {
    if (this.staticsVersion !== this.model.staticsVersion) this.remakeStatics();
  }

  /** Apart from syncStatics: a function with closures makes their context on entry, and a steady frame allocates none. */
  private remakeStatics(): void {
    this.staticsVersion = this.model.staticsVersion;
    this.releaseStatics();
    const indices = this.model.selectedStatics();
    if (indices.length === 0) return;
    const scene = this.scene, host = this.host, arena = scene.arena, mem = scene.mem, gl = host.record.gl;
    let items = 0;
    for (const i of indices) items += arena.submeshCount[this.content.statics[i].mesh];
    const listed = new Uint8Array(arena.submeshCount.length);
    let twins = false;
    for (let m = 0; m < listed.length; m++) if (arena.twinGeometry[m] >= 0) { listed[m] = 1; twins = true; }
    const set = createDynamicSetOn(
      (records, transforms, order) => createGlDynamicStores(host.record, mem, host.maxTableRows, records, transforms, order),
      indices.length, items, indices.length, this.features, twins ? { arena, listed } : null, 0, scene.fieldLayout,
    );
    // Held from here, so that a failure below releases what it made.
    const held: { readonly set: DynamicSet<GlDynamicStores>; blocks: GlTable | null } = { set, blocks: null };
    this.statics = held;
    try {
      const morph = scene.dynamic.morph;
      if (morph !== null) {
        enableDynamicMorphOn(set, morph.meshes, (bytes) => {
          const table = held.blocks = createGlTable(host.record, mem, 'outline morph blocks', 'uint', bytes / 16, host.maxTableRows);
          writeGlTable(gl, table, 0, new Uint32Array(bytes / 4).buffer, 0, bytes);
          return {
            grow(size, data, keep) { growGlTable(host.record, mem, table, size / 16, host.maxTableRows); writeGlTable(gl, table, 0, data.buffer, 0, keep); },
            write(offset, data, size) { writeGlTable(gl, table, offset, data.buffer, offset, size); },
          };
        });
      }
      const slots = spawnStatics(set, arena, scene.materials, this.content.statics, indices);
      indices.forEach((index, k) => this.staticSlots.set(index, slots[k]));
      set.centred = scene.dynamic.centred?.twin();
      set.centred?.place(set, arena, scene.materials, slots);
      prepareDynamicAt(set, arena, ALL_PLANES, NO_EYE, false, ALL_VISIBILITY);
    } catch (error) {
      this.releaseStatics();
      throw error;
    }
  }

  /** Every view's targets: nothing is selected, or the outline is destroyed. */
  private releaseViews(): void {
    for (const state of this.states) this.releaseState(state);
    this.states.clear();
    this.views = new WeakMap();
  }

  private releaseState(v: ViewState): void {
    for (const t of v.textures) release(v.mem, t);
    for (const f of v.framebuffers) release(v.mem, f);
  }

  private stateFor(key: object, mem: GpuMemory, width: number, height: number): ViewState {
    const v = this.views.get(key);
    if (v !== undefined && v.width === width && v.height === height && !v.mem.released) return v;
    if (v !== undefined) this.drop(key, v);
    return this.makeState(key, mem, width, height);
  }

  private makeState(key: object, mem: GpuMemory, width: number, height: number): ViewState {
    const record = this.host.record, gl = record.gl, textures: GlTexture[] = [], framebuffers: OwnedGpuObject[] = [];
    const texture = (label: string, internalFormat: GLenum): GlTexture => {
      const t = createGlTexture(record, mem, { label, width, height, internalFormat, bytesPerTexel: 4 }, 'target');
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      textures.push(t);
      return t;
    };
    const framebuffer = (color: GlTexture | null, stencil: GlTexture | null, only: GlTexture | null = null): WebGLFramebuffer => {
      const fb = gl.createFramebuffer() ?? fail('outline: WebGL could not create a framebuffer (context lost?)');
      framebuffers.push(own(mem, holder(this.host.record, () => gl.deleteFramebuffer(fb)), COUNT_NONE, 0));
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      if (color !== null) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color.handle, 0);
      else gl.drawBuffers([gl.NONE]);
      if (stencil !== null) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, stencil.handle, 0);
      if (only !== null) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, only.handle, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !record.lost) fail(`outline: a ${width}×${height} target is incomplete (status 0x${status.toString(16)})`);
      return fb;
    };
    let v: ViewState;
    try {
      const depth = texture('outline mask', gl.DEPTH24_STENCIL8), ids = texture('outline ids', gl.R8), rows = texture('outline rows', gl.RGBA8);
      const scene = texture('outline depth', gl.DEPTH_COMPONENT32F);
      v = {
        mem, width, height, textures, framebuffers, mask: framebuffer(null, depth), ids: framebuffer(ids, depth), rows: framebuffer(rows, null),
        copy: framebuffer(null, null, scene),
      };
    } catch (error) {
      for (const t of textures) release(mem, t);
      for (const f of framebuffers) release(mem, f);
      throw error;
    }
    this.views.set(key, v);
    this.states.add(v);
    return v;
  }

  private drop(key: object, v: ViewState): void {
    this.releaseState(v);
    this.states.delete(v);
    this.views.delete(key);
  }

  private bindTexture(unit: number, texture: WebGLTexture, sampler: WebGLSampler | null = null, target: GLenum = this.host.record.gl.TEXTURE_2D): void {
    const gl = this.host.record.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, texture);
    gl.bindSampler(unit, sampler);
  }

  draw(
    key: object, camera: Camera, time: FrameTime,
    view: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly mask: number } | null,
    sceneFbo: WebGLFramebuffer, renderWidth: number, renderHeight: number,
  ): void {
    const scene = this.scene, gl = this.host.record.gl, dynamic = scene.dynamic;
    const width = view === null ? gl.drawingBufferWidth : view.width, height = view === null ? gl.drawingBufferHeight : view.height;
    const x = view === null ? 0 : view.x, y = view === null ? 0 : gl.drawingBufferHeight - view.y - height;
    const mask = view === null ? camera.mask | 0 : view.mask;
    this.syncStatics();
    const statics = this.statics?.set ?? null;
    const count = this.draws.collect(this.model, dynamic, statics, this.staticSlots, scene.arena, this.features, this.content.meshes, mask);
    if (count === 0) {
      if (!this.model.active) this.sync();
      return;
    }
    const v = this.stateFor(key, scene.mem, width, height);

    // The mask.
    gl.bindFramebuffer(gl.FRAMEBUFFER, v.mask);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.depthMask(true);
    gl.stencilMask(0xff);
    gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 0, 0);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    gl.cullFace(gl.BACK);
    // The depth programs may read no shadow atlas, but its sampler must not meet the targets drawn into.
    gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    for (let source = SOURCE_LIVE; source <= SOURCE_STATIC; source++) {
      if (this.draws.orderCount[source] === 0) continue;
      this.drawSource(source, source === SOURCE_LIVE ? dynamic : statics!, camera, time);
    }
    gl.disable(gl.CULL_FACE);
    gl.frontFace(gl.CCW);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);

    // The stencil's numbers as a texture.
    const ids = this.kept.screens[0], rows = this.kept.screens[1], final = this.kept.screens[2];
    gl.bindVertexArray(this.kept.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, v.ids);
    gl.clearBufferfv(gl.COLOR, 0, this.clearZero);
    gl.useProgram(ids.program);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    for (let s = 0; s < MAX_OUTLINE_SETS; s++) {
      if (this.draws.end(SOURCE_LIVE, s) === this.draws.start(SOURCE_LIVE, s) && this.draws.end(SOURCE_STATIC, s) === this.draws.start(SOURCE_STATIC, s)) continue;
      gl.stencilFunc(gl.EQUAL, s + 1, 0xff);
      // From an array: a computed fraction passed by itself is boxed for the call.
      gl.uniform1fv(ids.at.get('setId')!, this.setIds, s, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.STENCIL_TEST);
    gl.depthMask(true);

    // Where hidden parts are told apart: the frame's depth, resolved into the outline's copy.
    const sceneDepth = this.model.needsDepth ? v.textures[3].handle : null;
    if (sceneDepth !== null) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sceneFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, v.copy);
      gl.blitFramebuffer(0, 0, renderWidth, renderHeight, 0, 0, renderWidth, renderHeight, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    }
    const style = this.model.style, ortho = camera.projection === 'orthographic';
    let widest = 0;
    for (let i = 0; i < MAX_OUTLINE_SETS; i++) if (style[STYLE_WIDTH + i * 4] > widest) widest = style[STYLE_WIDTH + i * 4];
    const radius = Math.floor(widest + 0.5);
    gl.bindFramebuffer(gl.FRAMEBUFFER, v.rows);
    gl.useProgram(rows.program);
    gl.uniform4f(rows.at.get('info')!, radius, width, height, sceneDepth === null ? 0 : 1);
    // Through an array, for the same reason as the set numbers: the margins are fractions.
    const margin = this.margin;
    margin[0] = sceneDepth === null ? width : renderWidth;
    margin[1] = sceneDepth === null ? height : renderHeight;
    margin[2] = ortho ? 0 : 0.01;
    margin[3] = ortho ? 0.0005 : 2e-7;
    gl.uniform4fv(rows.at.get('margin')!, margin);
    gl.uniform4fv(rows.at.get('line[0]')!, style, STYLE_WIDTH, MAX_OUTLINE_SETS * 4);
    this.bindTexture(0, v.textures[1].handle);
    this.bindTexture(1, v.textures[0].handle);
    this.bindTexture(2, sceneDepth ?? v.textures[0].handle);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(x, y, width, height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(final.program);
    gl.uniform4f(final.at.get('info')!, radius, width, height, 0);
    gl.uniform2f(final.at.get('origin')!, x, y + height);
    gl.uniform4fv(final.at.get('tint[0]')!, style, 0, MAX_OUTLINE_SETS * 4);
    gl.uniform4fv(final.at.get('line[0]')!, style, STYLE_WIDTH, MAX_OUTLINE_SETS * 4);
    this.bindTexture(1, v.textures[2].handle);
    this.bindTexture(2, v.textures[1].handle);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  private drawSource(which: number, set: DynamicSet<GlDynamicStores>, camera: Camera, time: FrameTime): void {
    const scene = this.scene, host = this.host, gl = host.record.gl, mem = scene.mem;
    const order = this.draws.order[which], texels = order.length;
    let table = this.order[which];
    if (table === null) table = this.order[which] = createGlTable(host.record, mem, 'outline order', 'word', texels, host.maxTableRows);
    else if (table.capacity < texels) growGlTable(host.record, mem, table, texels, host.maxTableRows);
    writeGlTable(gl, table, 0, order.buffer, 0, this.draws.orderCount[which] * 4);
    // Bound only now: making, growing and writing a table use whichever texture unit is active.
    this.bindTexture(UNIT_JOINTS, scene.jointTable.texture.handle);
    this.bindTexture(UNIT_MATERIALS, scene.materials.params.texture.handle);
    const tables = set.stores.tables;
    this.bindTexture(UNIT_INSTANCES, tables[STORE_RECORDS].texture.handle);
    this.bindTexture(UNIT_TRANSFORMS, tables[STORE_TRANSFORMS].texture.handle);
    this.bindTexture(UNIT_ORDER, table.texture.handle);
    if (scene.morph !== null) {
      const blocks = which === SOURCE_LIVE ? scene.morph.blocks : this.statics!.blocks!;
      this.bindTexture(UNIT_MORPH_DELTAS, scene.morph.deltas.texture.handle);
      this.bindTexture(UNIT_MORPH_BLOCKS, blocks.texture.handle);
    }
    const stretchBase = set.capacity * 2;
    for (let s = 0; s < MAX_OUTLINE_SETS; s++) {
      const begin = this.draws.start(which, s), end = this.draws.end(which, s);
      if (end === begin) continue;
      gl.stencilFunc(gl.ALWAYS, s + 1, 0xff);
      this.drawRange(begin, end, camera, time, stretchBase);
    }
  }

  private drawRange(begin: number, end: number, camera: Camera, time: FrameTime, stretchBase: number): void {
    const scene = this.scene, host = this.host, gl = host.record.gl, programs = host.programs;
    const g = scene.arena.geometry, list = this.draws.list, d = list.data, ranges = list.ranges;
    const groups = scene.materials.bindGroups;
    let program: GlDepthProgram | null = null, key = -1;
    for (let k = begin; k < end; k++) {
      const o = k * DRAW_FIELDS, p = d[o + D_PIPELINE], geo = d[o + D_GEOMETRY];
      const next = variantMaskKey(this.features, p);
      const made = this.programs.get(next);
      if (made === undefined) {
        if (!this.reported.has(next)) {
          this.reported.add(next);
          this.host.notify('outline: a mesh or material added after createOutline has no mask program; await outline.prepare()');
        }
        continue;
      }
      const stream = made.hook !== 0 ? scene.hookSlot[made.hook] : 0;
      if (next !== key || program !== made.depth) {
        key = next;
        if ((key & KEY_DOUBLE) !== 0) gl.disable(gl.CULL_FACE);
        else gl.enable(gl.CULL_FACE);
        // Clip y is negated, which turns the winding over.
        gl.frontFace((key & KEY_MIRROR) !== 0 ? gl.CCW : gl.CW);
        program = made.depth;
        gl.useProgram(program.program);
        gl.uniformMatrix4fv(program.viewProj, false, camera.viewProj);
        if (program.stretchBase !== null) gl.uniform1ui(program.stretchBase, stretchBase);
        if (program.hook !== null) gl.uniform4f(program.hook, time.time, scene.materials.count, scene.fieldLayout?.vec4s ?? 0, 0);
      }
      const group = groups[d[o + D_BIND_GROUP]];
      // A material without a base colour texture keeps the alpha test's sample opaque (a white texel).
      this.bindTexture(UNIT_BASE, group.base !== null ? group.base.handle : this.kept.white, group.sampler);
      for (let t = 0; t < group.hookTextures.length; t++) this.bindTexture(UNIT_HOOK_TEXTURES + t, group.hookTextures[t]?.handle ?? this.kept.white, group.sampler, group.hookTextures[t]?.target);
      const l = g.layout[geo], f = g.indexFormat[geo], vao = (stream * 2 + l) * 2 + f;
      bindVao(scene, gl, programs.layouts, l, f, stream);
      const base = g.baseVertex[geo];
      if (scene.vaoBase[vao] !== base) {
        pointVao(scene, gl, programs.layouts, l, base, stream);
        scene.vaoBase[vao] = base;
      }
      if (program!.baseVertex !== null) gl.uniform1i(program!.baseVertex, base);
      gl.uniform1ui(program!.firstInstance, d[o + 3]);
      gl.drawElementsInstanced(gl.TRIANGLES, ranges[k * 2 + 1], f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, ranges[k * 2] * (f === 0 ? 2 : 4), 1);
    }
  }

}

/** The scene's field for its outline (gl/scene.ts's records do not name it). */
export type GlOutlined = GlRenderScene & { outline?: GlOutline | null };

/** Makes the scene's outline pass and links its programs (load time). */
export async function createGlOutline(
  host: GlOutlineHost, scene: GlRenderScene, model: OutlineModel, picker: PickedContent | null,
): Promise<GlOutline> {
  // The picking copies, and the statics with their defaults filled in, to be spawned into the mask's own set.
  const content: OutlineContent = {
    meshes: picker?.meshes ?? [],
    statics: picker === null ? [] : resolveContent({ meshes: [], statics: picker.statics as SceneContent['statics'] }).statics,
  };
  host.programs.shadowCode ??= await import('./shadow-pass.ts');
  if (scene.mem.released) fail('createOutline: the scene was destroyed');
  const outline = new Outline(host, scene, model, content);
  await outline.prepare();
  return outline;
}
