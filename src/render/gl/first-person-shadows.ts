// A first-person layer's own shadows on WebGL 2 (render/first-person-shadow-core.ts decides; first-person-shadows.ts is
// WebGPU's). Before the layer draws, its casters go into small maps of its own with the scene's depth programs, and a
// fragment pass writes a copy of the lights table for the layer: its records, their colour times the world's shadow at
// the eye, and behind them the world table's own light grid. The layer's draw reads that table and those maps in place
// of the world's.

import { fail } from '../../core/assert.ts';
import { GLSL_HEADER, FRAME_GLSL } from '../../../shaders/gl/common.glsl.ts';
import { SHADOW_SAMPLE_GLSL } from '../../../shaders/gl/shadow-sample.glsl.ts';
import {
  UNIT_BASE, UNIT_HOOK_TEXTURES, UNIT_INSTANCES, UNIT_JOINTS, UNIT_LIGHTS, UNIT_MATERIALS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_ORDER,
  UNIT_SHADOW, UNIT_TRANSFORMS,
} from '../../../shaders/gl/forward-units.glsl.ts';
import { dropProgram, finishProgram, programsSettled, startProgram, type StartedProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, record as own, release, type GlObject, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { checkSceneOpen } from '../backend.ts';
import { createDrawList, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS, pushDraw } from '../draw-list.ts';
import { STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS } from '../dynamic-draws.ts';
import { claimShared, LayerShadowState, LayerShadowViews, LayerShapes, MAP_BORDER, type LayerShadowSettings, type SharedByScene } from '../first-person-shadow-core.ts';
import type { LayerCore } from '../first-person-core.ts';
import { LIGHT_DIRECTIONAL, LIGHT_FLOATS } from '../lights.ts';
import { F_CAMERA, F_TIME, F_VIEWPORT, FrameStruct } from '../material-layout.ts';
import { SHADOW_CONSTANT_BIAS } from '../shadow-views.ts';
import { depthKey, finishDepth, GL_CASTERS, planVariant, startDepth, type GlDepthProgram } from './programs.ts';
import { FRAME_BINDING } from './program-store.ts';
import type { GlBackend } from './renderer.ts';
import type { GlRenderScene } from './scene.ts';
import { createDepthArray, createShadowSampler } from './shadows.ts';
import { createGlTable, TABLE_WIDTH, writeGlTable, type GlTable } from './tables.ts';
import { bindRow } from './vertex.ts';

/** shaders/first-person-shadow.wgsl.ts SPREAD: not imported, as that module is WebGPU's text. */
const SPREAD = 0.15;
/** Texels of one light record (lights.ts): position and range, colour, direction, info. */
const RECORD_TEXELS = LIGHT_FLOATS / 4;

const VERTEX = `${GLSL_HEADER}
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }
`;

/** shaders/first-person-shadow.wgsl.ts, a texel of the layer's lights table at a time. */
const FRAGMENT = `${GLSL_HEADER}
precision highp sampler2DArrayShadow;
${FRAME_GLSL}
uniform highp usampler2D world;
uniform highp usampler2D records;
// xyz the place, w the lights whose world maps count.
uniform vec4 place;
uniform int recordTexels;
${SHADOW_SAMPLE_GLSL}
out uvec4 outTexel;
ivec2 at(int i) { return ivec2(i % ${TABLE_WIDTH}, i / ${TABLE_WIDTH}); }
float worldShadow(uvec4 info, vec4 posRange, vec3 dir, vec3 P) {
  if (info.x % 256u == ${LIGHT_DIRECTIONAL}u) {
    return cascadeShadow((info.z & 63u) - 1u, P, -dir, -dir, (frame.viewProj * vec4(P, 1.0)).w);
  }
  vec3 toLight = posRange.xyz - P;
  float dist = length(toLight);
  if (dist >= posRange.w || dist < 1e-4) { return 1.0; }
  vec3 L = toLight / dist;
  // A lamp of another decay has its header's place above the kind.
  info.x &= 255u;
  return localShadow(info, P, L, L, toLight, dist);
}
void main() {
  int i = int(gl_FragCoord.y) * ${TABLE_WIDTH} + int(gl_FragCoord.x);
  if (i >= recordTexels) { outTexel = texelFetch(world, at(i), 0); return; }
  outTexel = texelFetch(records, at(i), 0);
  int light = i / ${RECORD_TEXELS};
  if (i % ${RECORD_TEXELS} != 1 || light >= int(place.w)) { return; }
  uvec4 info = texelFetch(world, at(i + 2), 0);
  if (info.z == 0u) { return; }
  vec4 posRange = uintBitsToFloat(texelFetch(world, at(i - 1), 0));
  vec3 dir = uintBitsToFloat(texelFetch(world, at(i + 1), 0)).xyz;
  float sum = worldShadow(info, posRange, dir, place.xyz);
  for (int k = 0; k < 6; k++) {
    vec3 point = place.xyz;
    point[k / 2] += k % 2 == 0 ? ${SPREAD} : -${SPREAD};
    sum += worldShadow(info, posRange, dir, point);
  }
  vec4 color = uintBitsToFloat(outTexel);
  outTexel = floatBitsToUint(vec4(color.rgb * (sum / 7.0), color.w));
}
`;

/** What the layer's draw hands over. */
export interface GlLayerShadowHost {
  readonly frameBuffer: { readonly handle: WebGLBuffer };
  bindUnit(unit: number, texture: WebGLTexture, sampler?: WebGLSampler | null, target?: GLenum): void;
  /** Camera cuts so far. */
  cuts(): number;
}

/** What the layers with shadows of one scene share. */
class GlSharedShadows {
  private readonly backend: GlBackend;
  private readonly scene: GlRenderScene;
  private readonly world: WebGLProgram;
  private readonly place: WebGLUniformLocation | null;
  private readonly recordTexels: WebGLUniformLocation | null;
  private readonly sampler: WebGLSampler;
  private readonly staging: GlTable;
  private readonly table: GlTable;
  private readonly tableFbo: WebGLFramebuffer;
  private readonly vao: WebGLVertexArrayObject;
  private readonly white: GlTexture;
  private atlas: GlTexture | null = null;
  private framebuffers: WebGLFramebuffer[] = [];
  private side = 0;
  private maps = 0;
  private readonly views = new LayerShadowViews();
  private readonly shapes = new LayerShapes();
  private readonly recordFloats: Float32Array<ArrayBuffer>;
  private readonly recordWords: Uint32Array;
  private casters = createDrawList(16);
  /** The depth program of each variant seen, null for one whose items cast nothing. */
  private readonly depth = new Map<number, GlDepthProgram | null>();
  private preparing = false;
  /** Variants whose programs could not be made: not asked for again for their own sake, only along with a new kind. */
  private readonly failed = new Set<number>();
  private readonly wanting: number[] = [];
  private readonly clear = new Float32Array(1);
  private readonly handles: GlObject[] = [];

  constructor(backend: GlBackend, scene: GlRenderScene, world: WebGLProgram) {
    const { record, maxTableRows } = backend.particleHost, gl = record.gl, mem = scene.mem;
    this.backend = backend;
    this.scene = scene;
    this.world = world;
    gl.useProgram(world);
    gl.uniformBlockBinding(world, gl.getUniformBlockIndex(world, FrameStruct.name), FRAME_BINDING);
    // The unit the lights table is on anyway, and a material's, which the next draw binds anew: every other holds a table.
    gl.uniform1i(gl.getUniformLocation(world, 'world'), UNIT_LIGHTS);
    gl.uniform1i(gl.getUniformLocation(world, 'records'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(world, 'shadowAtlas'), UNIT_SHADOW);
    this.recordTexels = gl.getUniformLocation(world, 'recordTexels');
    this.place = gl.getUniformLocation(world, 'place');
    this.holds(() => gl.deleteProgram(world));
    const sampler = createShadowSampler(gl) ?? fail('createFirstPersonLayer: WebGL could not create a sampler (context lost?)');
    this.sampler = sampler;
    this.holds(() => gl.deleteSampler(sampler));
    const vao = gl.createVertexArray() ?? fail('createFirstPersonLayer: WebGL could not create a vertex array (context lost?)');
    this.vao = vao;
    this.holds(() => gl.deleteVertexArray(vao));
    gl.activeTexture(gl.TEXTURE0);
    this.staging = createGlTable(record, mem, 'first person lights staging', 'uint', scene.lights.capacity * RECORD_TEXELS, maxTableRows);
    this.table = createGlTable(record, mem, 'first person lights', 'uint', scene.lights.buffer.capacity, maxTableRows);
    this.white = createGlTexture(record, mem, { label: 'first person white', width: 1, height: 1, internalFormat: gl.RGBA8, bytesPerTexel: 4 }, 'texture');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fbo = gl.createFramebuffer() ?? fail('createFirstPersonLayer: WebGL could not create a framebuffer (context lost?)');
    this.tableFbo = fbo;
    this.holds(() => gl.deleteFramebuffer(fbo));
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.table.texture.handle, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.recordFloats = new Float32Array(scene.lights.f32.length);
    this.recordWords = new Uint32Array(this.recordFloats.buffer);
  }

  private holds(destroy: () => void, mem: GpuMemory = this.scene.mem): GlObject {
    const record = this.backend.particleHost.record;
    const handle = own(mem, { gl: record.gl, label: 'first person shadows', destroy: () => { if (!record.lost) destroy(); } }, COUNT_NONE, 0);
    this.handles.push(handle);
    return handle;
  }

  /** Makes the atlas hold `settings` as well as what it held. Load time. */
  grow(settings: LayerShadowSettings): void {
    // A tier without shadow maps draws into none.
    const side = this.backend.particleHost.programs.shadows ? Math.max(this.side, settings.size) : 1, maps = Math.max(this.maps, 1 + settings.lights);
    if (side === this.side && maps === this.maps) return;
    const { record } = this.backend.particleHost, gl = record.gl;
    release(this.scene.mem, this.atlas);
    this.side = side;
    this.maps = maps;
    gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
    this.atlas = createDepthArray(record, this.scene.mem, 'first person shadow atlas', side, maps);
    for (let m = 0; m < maps; m++) {
      let fbo = this.framebuffers[m];
      if (fbo === undefined) {
        const made = gl.createFramebuffer() ?? fail('createFirstPersonLayer: WebGL could not create a framebuffer (context lost?)');
        this.framebuffers[m] = fbo = made;
        this.holds(() => gl.deleteFramebuffer(made));
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, this.atlas.handle, 0, m);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }

  /** Makes the depth programs of the scene's variants that have none yet. */
  async casterPrograms(): Promise<void> {
    const { record, programs, features } = this.backend.particleHost, gl = record.gl, scene = this.scene;
    // A tier without shadow maps: nothing casts into the layer's maps, and only the world's shadow (none either) counts.
    if (!programs.shadows) {
      scene.variants.forEach((_, p) => this.depth.set(p, null));
      return;
    }
    programs.shadowCode ??= await import('./shadow-pass.ts');
    const started = new Map<number, { program: StartedProgram; hook: GlDepthHook; variants: number[] }>();
    for (let p = 0; p < scene.variants.length; p++) {
      const v = scene.variants[p];
      if (v === undefined || this.depth.has(p)) continue;
      if (v.depth !== null) { this.depth.set(p, v.depth); continue; }
      const plan = planVariant(programs, features, p, 'createFirstPersonLayer', false, scene.forwardMode | GL_CASTERS);
      if (plan.depth === null) { this.depth.set(p, null); continue; }
      // The key the world's programs are kept under (programs.ts), so that a later world variant finds this one.
      const key = depthKey(plan.depth) + (plan.depthHook !== null ? plan.depthHook.id * 2 ** 32 : 0);
      const known = programs.depth.get(key), waiting = started.get(key);
      if (known !== undefined) this.depth.set(p, known);
      else if (waiting !== undefined) waiting.variants.push(p);
      else started.set(key, { program: startDepth(programs, plan.depth, plan.depthHook), hook: plan.depthHook, variants: [p] });
    }
    const all = [...started.values()].map((s) => s.program);
    await programsSettled(gl, programs.parallel, all, () => record.lost);
    if (record.lost) { for (const s of all) dropProgram(gl, s); return; }
    // A failed caster can be asked for again alongside a new one. Finish every program we started
    // so the new one can cast even if the earlier one still fails.
    let failure: unknown;
    for (const [key, s] of started) {
      let program = programs.depth.get(key);
      if (program === undefined) {
        try {
          programs.depth.set(key, program = finishDepth(programs, s.program, s.hook));
        } catch (error) {
          failure ??= error;
          continue;
        }
      } else dropProgram(gl, s.program);
      for (const p of s.variants) this.depth.set(p, program);
    }
    if (failure !== undefined) throw failure;
  }

  /**
   * The layer of `core` about to draw: its maps, its lights table and its frame block's shadow fields. Leaves the
   * framebuffer and the state of the main pass as they were, and returns with the table and the atlas to bind.
   */
  draw(host: GlLayerShadowHost, core: LayerCore, state: LayerShadowState): void {
    const scene = this.scene, gl = this.backend.particleHost.record.gl, lights = scene.lights, frame = core.frame;
    const eye = this.eye;
    eye[0] = frame[F_CAMERA]; eye[1] = frame[F_CAMERA + 1]; eye[2] = frame[F_CAMERA + 2];
    // The records of the light slots in use. A shaped lamp's headers and data lie behind the slots and stay the world's.
    const floats = lights.count * LIGHT_FLOATS;
    for (let i = 0; i < floats; i++) this.recordFloats[i] = lights.f32[i];
    const list = core.list, d = list.data;
    if (this.casters.capacity < core.glassStart) this.casters = createDrawList(2 * core.glassStart);
    const casters = this.casters;
    casters.count = 0;
    let solids = 0;
    const wanting = this.wanting;
    wanting.length = 0;
    for (let i = 0; i < core.glassStart; i++) {
      const o = i * DRAW_FIELDS;
      let program = this.depth.get(d[o + D_PIPELINE]);
      // A variant made since (an edit's new pair): the world's depth program serves, where the scene has world maps.
      if (program === undefined) {
        const made = scene.variants[d[o + D_PIPELINE]].depth;
        if (made !== null) this.depth.set(d[o + D_PIPELINE], program = made);
        else if (!this.failed.has(d[o + D_PIPELINE])) wanting.push(d[o + D_PIPELINE]);
      }
      if (!program) continue;
      solids += d[o + D_INSTANCE_COUNT];
      pushDraw(casters, d[o + D_PIPELINE], d[o + D_BIND_GROUP], d[o + D_GEOMETRY], d[o + D_FIRST_INSTANCE], d[o + D_INSTANCE_COUNT]);
    }
    // A kind that came after the load: its casters join once their programs are made.
    if (wanting.length > 0 && !this.preparing) {
      this.preparing = true;
      const asked = wanting.slice();
      this.casterPrograms().catch((error: unknown) => {
        for (const p of asked) this.failed.add(p);
        if (!this.scene.mem.released) (this.backend.particleHost.record.onError ?? console.error)(`createFirstPersonLayer: could not prepare the layer's shadow casters (${String(error)})`);
      }).finally(() => { this.preparing = false; });
    }
    this.shapes.collect(scene.dynamic, scene.arena, core.order, this.backend.particleHost.programs.shadows ? solids : 0, eye, state.settings);
    state.choose(lights, scene.layers, eye, frame[F_TIME], host.cuts(), this.shapes);
    this.views.build(state, this.shapes, lights, core.bounds, this.side, frame, this.recordWords);
    const target = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer;
    // Uploads bind their texture on the active unit: the atlas's, whose 2D binding nothing samples.
    gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW);
    writeGlTable(gl, this.staging, 0, this.recordFloats.buffer, 0, floats * 4);
    this.maps_(host, state.settings.size, core);
    this.world_(host, state.point ?? eye);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, frame[F_VIEWPORT], frame[F_VIEWPORT + 1]);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.depthMask(true);
  }

  private readonly eye = new Float32Array(3);

  private maps_(host: GlLayerShadowHost, size: number, core: LayerCore): void {
    const scene = this.scene, gl = this.backend.particleHost.record.gl, tables = scene.dynamic.stores.tables, views = this.views;
    // The world's atlas or nothing on the unit the atlas being drawn is sampled from.
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, scene.shadows.atlas?.handle ?? null);
    host.bindUnit(UNIT_INSTANCES, tables[STORE_RECORDS].texture.handle);
    host.bindUnit(UNIT_TRANSFORMS, tables[STORE_TRANSFORMS].texture.handle);
    host.bindUnit(UNIT_ORDER, tables[STORE_ORDER].texture.handle);
    host.bindUnit(UNIT_JOINTS, scene.jointTable.texture.handle);
    host.bindUnit(UNIT_MATERIALS, scene.materials.params.texture.handle);
    if (scene.morph !== null) {
      host.bindUnit(UNIT_MORPH_DELTAS, scene.morph.deltas.texture.handle);
      host.bindUnit(UNIT_MORPH_BLOCKS, scene.morph.blocks.texture.handle);
    }
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.depthMask(true);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(0, SHADOW_CONSTANT_BIAS);
    for (let m = 0; m < this.maps; m++) {
      if (views.drawn[m] === 0) continue;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffers[m]);
      gl.viewport(0, 0, size, size);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearBufferfv(gl.DEPTH, 0, this.clear);
      // No caster in the border, which stays clear: outside reads lit.
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(MAP_BORDER, MAP_BORDER, size - 2 * MAP_BORDER, size - 2 * MAP_BORDER);
      this.drawCasters(host, views.viewProj[m], core.frame[F_TIME]);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.SCISSOR_TEST);
  }

  /** shadow-pass.ts drawCasters, over the layer's list. */
  private drawCasters(host: GlLayerShadowHost, viewProj: Float32Array, time: number): void {
    const scene = this.scene, gl = this.backend.particleHost.record.gl, layouts = this.backend.particleHost.programs.layouts;
    const g = scene.arena.geometry, variants = scene.variants, groups = scene.materials.bindGroups, list = this.casters, d = list.data;
    let pipeline = -1, group = -1, vaoKey = -1, first = -1, programBase = -1, stream = 0;
    let program: GlDepthProgram | null = null;
    for (let k = 0; k < list.count; k++) {
      const o = k * DRAW_FIELDS, p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
      if (p !== pipeline) {
        pipeline = p;
        const depth = this.depth.get(p)!, hook = variants[p].hook;
        stream = hook !== null ? scene.hookSlot[hook.id] : 0;
        if (depth !== program) {
          program = depth;
          gl.useProgram(depth.program);
          gl.uniformMatrix4fv(depth.viewProj, false, viewProj);
          if (depth.stretchBase !== null) gl.uniform1ui(depth.stretchBase, scene.dynamic.capacity * 2);
          if (depth.hook !== null) gl.uniform4f(depth.hook, time, scene.materials.count, scene.fieldLayout?.vec4s ?? 0, 0);
          first = -1;
          programBase = -1;
        }
      }
      if (b !== group) {
        group = b;
        const mg = groups[b];
        host.bindUnit(UNIT_BASE, mg.base !== null ? mg.base.handle : this.white.handle, mg.sampler);
        for (let t = 0; t < mg.hookTextures.length; t++) {
          const h = mg.hookTextures[t] ?? this.white;
          host.bindUnit(UNIT_HOOK_TEXTURES + t, h.handle, mg.sampler, h.target);
        }
      }
      const f = g.indexFormat[geo], base = g.baseVertex[geo];
      vaoKey = bindRow(scene, gl, layouts, geo, stream, vaoKey);
      if (program!.baseVertex !== null && base !== programBase) { programBase = base; gl.uniform1i(program!.baseVertex, base); }
      const start = d[o + D_FIRST_INSTANCE];
      if (start !== first) { first = start; gl.uniform1ui(program!.firstInstance, start); }
      gl.drawElementsInstanced(gl.TRIANGLES, g.indexCount[geo], f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, g.firstIndex[geo] * (f === 0 ? 2 : 4), d[o + D_INSTANCE_COUNT]);
    }
  }

  private world_(host: GlLayerShadowHost, at: ArrayLike<number>): void {
    const scene = this.scene, gl = this.backend.particleHost.record.gl, world = scene.lights.buffer.texture;
    const atlas = scene.shadows.atlas, table = this.table.texture;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.tableFbo);
    gl.viewport(0, 0, table.width, table.height);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.world);
    // The count is 0 in a scene without world maps: the pass then copies.
    gl.uniform4f(this.place, at[0], at[1], at[2], atlas === null ? 0 : scene.lights.count);
    gl.uniform1i(this.recordTexels, scene.lights.count * RECORD_TEXELS);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, FRAME_BINDING, host.frameBuffer.handle);
    host.bindUnit(UNIT_LIGHTS, world.handle);
    host.bindUnit(UNIT_BASE, this.staging.texture.handle);
    host.bindUnit(UNIT_SHADOW, (atlas ?? this.atlas!).handle, this.sampler, gl.TEXTURE_2D_ARRAY);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** The layer's lights table and maps in place of the world's, or with `back` the world's again. */
  bind(host: GlLayerShadowHost, back: boolean): void {
    const scene = this.scene, gl = this.backend.particleHost.record.gl;
    host.bindUnit(UNIT_LIGHTS, (back ? scene.lights.buffer : this.table).texture.handle);
    const atlas = back ? scene.shadows.atlas : this.atlas;
    if (atlas !== null) host.bindUnit(UNIT_SHADOW, atlas.handle, this.sampler, gl.TEXTURE_2D_ARRAY);
    // The world had no atlas: the next frame binds what it samples.
    else gl.bindSampler(UNIT_SHADOW, null);
  }

  release(): void {
    const mem = this.scene.mem;
    if (mem.released) return;
    for (const x of [...this.handles, this.staging.texture, this.table.texture, this.white, this.atlas]) release(mem, x);
  }
}

type GlDepthHook = NonNullable<ReturnType<typeof planVariant>['depthHook']> | null;

/** The shadows of one layer (LayerCore.shadows). */
export class GlLayerShadows {
  readonly state: LayerShadowState;
  private readonly shared: GlSharedShadows;
  private readonly done: () => void;

  constructor(state: LayerShadowState, shared: GlSharedShadows, done: () => void) {
    this.state = state;
    this.shared = shared;
    this.done = done;
  }

  draw(host: GlLayerShadowHost, core: LayerCore): void {
    this.shared.draw(host, core, this.state);
  }

  bind(host: GlLayerShadowHost, back: boolean): void {
    this.shared.bind(host, back);
  }

  /** The layer is removed: with the last one that has shadows, what they shared is released. */
  release(): void {
    this.done();
  }
}

const scenes = new WeakMap<GlRenderScene, SharedByScene<GlSharedShadows>>();

async function createShared(backend: GlBackend, scene: GlRenderScene): Promise<GlSharedShadows> {
  const { record, programs } = backend.particleHost, gl = record.gl;
  const started = startProgram(gl, 'first person world shadow', VERTEX, FRAGMENT);
  await programsSettled(gl, programs.parallel, [started], () => record.lost);
  if (record.lost) { dropProgram(gl, started); fail('createFirstPersonLayer: the WebGL context was lost'); }
  const world = finishProgram(gl, started);
  if (scene.mem.released) gl.deleteProgram(world);
  checkSceneOpen(scene.mem, 'createFirstPersonLayer');
  return new GlSharedShadows(backend, scene, world);
}

/** The shadows of a layer of `scene`, everything they need made. Load time. */
export async function createGlLayerShadows(backend: GlBackend, scene: GlRenderScene, settings: LayerShadowSettings): Promise<GlLayerShadows> {
  const { shared, done } = await claimShared(scenes, scene, () => createShared(backend, scene));
  try {
    shared.grow(settings);
    await shared.casterPrograms();
  } catch (error) {
    done();
    throw error;
  }
  return new GlLayerShadows(new LayerShadowState(settings), shared, done);
}
