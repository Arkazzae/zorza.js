// Camera views on WebGL 2 (plan 0.6.0, camera views and destinations; views-webgpu.ts on WebGPU): one frame draws an
// ordered list of views of a scene, each a camera into the canvas or a view target (TextureDesc.target), inside a
// rectangle of output pixels. src/scene-contract/views.ts plans the list; this module keeps each view's state and draws the
// views in order through the GL renderer's frame (gl/renderer.ts renderView), which swaps the view's own targets,
// framebuffers and post state in for its frame. So each view has its camera's aspect, culling, shadow cascades and
// draw order, and its rectangle's sizes; the programs, samplers and the frame and post uniform buffers are the engine's
// (GL runs the views' commands in order, so each reads what was written for it).
//
// A canvas view runs its post chain and output pass into its rectangle (viewport and scissor), the frame's first canvas
// view clearing the canvas, later ones keeping what lies outside their rectangles. A view into a texture draws at its
// full size and blits its resolved scene colour, scene-linear, into its rectangle of the target before a later view
// samples it. Visibility bits: a view draws the instances whose bits its mask admits (statics are instances on WebGL 2).
// A view target needs float colour targets (EXT_color_buffer_float): without them the scene colour is range-compressed
// sRGB, which a material cannot sample as colour.
//
// The renderer loads this module with the first view list a scene prepares (gl/renderer.ts); a view target's texture
// is made by gl/view-target.ts, which a scene that declares one needs before any list.
//
// Particles move once a frame, with the first view drawn; each view culls, sorts and draws them for its own camera.

import { fail } from '../../core/assert.ts';
import { contextLost, type Gl } from '../../gpu/gl.ts';
import { createMemory, releaseScope, type GlRenderbuffer, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { watchView } from '../../gpu/view-watch.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import { enterView, leaveView, viewHistory, type ViewHistory } from '../temporal-view.ts';
import { planViews, setViewMask, sumParticles } from '../view-plan.ts';
import { ALL_VISIBILITY, CANVAS, type ViewPlan } from '../../scene-contract/views.ts';
import type { ViewBackend, ViewListCore, ViewSpec } from '../backend.ts';
import type { FrameTime } from '../renderer.ts';
import type { Stats } from '../stats.ts';
import type { GlRenderScene } from './scene.ts';

import type { GlTaa } from './taa.ts';
import { createViewRecord, type ViewRecordWriter } from '../taa-math.ts';
import type { GpuViewSample } from '../../gpu/gpu-sample.ts';
import type { GlTimer } from '../../gpu/gl-timer.ts';
import type { GlPrograms } from './programs.ts';
import type { PostSettings } from '../post-settings.ts';
import type { GlBloom } from './bloom.ts';
import type { GlDof } from './dof.ts';

export interface Targets {
  width: number;
  height: number;
  /** Single-sample scene colour, read by the output pass (the resolve target with MSAA). */
  color: GlTexture | null;
  /** Multisampled colour (null without MSAA). */
  colorMs: GlRenderbuffer | null;
  depth: GlRenderbuffer | null;
  /**
   * opaqueColor (docs/design/20-custom-shaders.md#frame-slots-and-split-main-pass): part A's colour on a frame that splits the main pass, resolved under
   * MSAA. Made by the first frame that splits, at the targets' size; a resize drops it and the next split remakes it.
   */
  opaque: GlTexture | null;
  /** A framebuffer on each of opaqueColor's levels past 0, which the glass mip chain draws (index level − 1). */
  opaqueLevels: WebGLFramebuffer[];
  /** opaqueColor's bytes, every level (0 while it is not allocated). */
  opaqueBytes: number;
  /** Part A's depth, single-sampled, for a part-B reader (a soft particle): made by the first frame one is in view. */
  opaqueDepth: GlTexture | null;
}

/**
 * What a camera view draws with of its own (gl/views-gl.ts): the frame's targets, framebuffers, post textures and
 * exposure state, and the scope they are allocated in; renderView swaps them with the engine's for the view's frame.
 */
export interface GlViewState {
  mem: GpuMemory;
  targets: Targets;
  drawFbo: WebGLFramebuffer;
  resolveFbo: WebGLFramebuffer;
  opaqueFbo: WebGLFramebuffer;
  opaqueDepthFbo: WebGLFramebuffer;
  /** The framebuffer on the view target a view into a texture copies its colour to (made by gl/views-gl.ts). */
  targetFbo: WebGLFramebuffer | null;
  bloom: GlBloom | null;
  dof: GlDof | null;
  exposureWasOn: boolean;
  /** The view's GPU span, or null with timing off (gl/renderer.ts). */
  timer: GlTimer | null;
}

/** Where one view of a multi-view frame draws (gl/renderer.ts renderFrame reads it while the view draws). */
export interface GlViewDestination {
  taa: GlTaa | null;
  readonly record: ViewRecordWriter;
  /** The view's size in output pixels: its camera's aspect and what its targets are sized for. */
  width: number;
  height: number;
  /** Where in its destination it draws, output pixels from the top left. */
  x: number;
  y: number;
  /** Its camera's visibility mask (src/scene-contract/views.ts). */
  mask: number;
  /** A view target to copy its scene colour into, or null: the canvas, through its post chain and output pass. */
  texture: GlTexture | null;
  /** The framebuffer on `texture` (the renderer makes it for the view's state the first time it draws into one). */
  targetFbo: WebGLFramebuffer | null;
  /** On the canvas: whether this view clears it (the frame's first canvas view) or keeps what earlier views drew. */
  clear: boolean;
  /** The view was cut, or made, this frame: a pass chain's history starts afresh. */
  fresh: boolean;
  /** Draw the bound output program into this view's canvas rectangle. */
  present(program: WebGLProgram, transparent: boolean): void;
}

/** What the GL renderer gives the views: its frame as a view draws it, and each view's state. */
export interface GlViewHost {
  readonly record: Gl;
  readonly stats: Stats;
  /** The engine's memory scope: the views' scopes are its children, and stats report it. */
  readonly mem: GpuMemory;
  /** Float colour targets: the scene colour is linear, so a view target can hold it. */
  readonly floatColor: boolean;
  readonly post: PostSettings;
  readonly programs: GlPrograms;
  notify(message: string): void;
  /** The renderer's 1×1 white texture. */
  readonly white: GlTexture;
  /** A span timer for view `index`, or null with timing off. */
  createTimer(index: number): GlTimer | null;
  bloom(): GlBloom | null;
  dof(): GlDof | null;
  /** Loads bloom for a view that asks for it while engine.post does not. */
  loadBloom(): Promise<void>;
  /** The single camera's temporal resolve, once made. */
  taa(): GlTaa | null;
  renderView(scene: GlRenderScene, camera: Camera, t: FrameTime, dest: GlViewDestination, state: GlViewState): void;
}

interface GlViewSlot {
  readonly state: GlViewState;
  readonly dest: GlViewDestination;
  readonly history: ViewHistory;
  /** ViewList.gpu; the same record as state.timer, which renderView swaps out while the view draws. */
  readonly gpu: GpuViewSample | null;
  /** ViewList.record, written by the view's frames (dest.record). */
  readonly record: ViewRecordWriter;
}

interface GlViews extends ViewListCore {
  scene: GlRenderScene | null;
  readonly specs: readonly ViewSpec[];
  plan: ViewPlan;
  readonly slots: readonly GlViewSlot[];
  readonly mem: GpuMemory;
  canvasWidth: number;
  canvasHeight: number;
  bitsVersion: number;
  released: boolean;
}

/** The plan's inputs: each target's size, and the union of the bits of its static and dynamic samplers. */
function planFor(record: Gl, scene: GlRenderScene, specs: readonly ViewSpec[]): ViewPlan {
  const targets = [...scene.viewTargets, ...specs.flatMap((v) => v.lent ?? [])].map((t) => ({ width: t.width, height: t.height }));
  const dyn = scene.dynamic.targetBits;
  const samplers = Uint32Array.from(scene.viewStaticBits, (b, t) => (b | (dyn[t] ?? 0)) >>> 0);
  return planViews(specs, { width: record.gl.drawingBufferWidth, height: record.gl.drawingBufferHeight }, targets, samplers);
}

function createViewState(record: Gl, mem: GpuMemory, timer: GlTimer | null): GlViewState {
  // Framebuffers live outside the memory scope. Only complete slots reach releaseViews.
  const gl = record.gl, made: WebGLFramebuffer[] = [];
  try {
    for (let i = 0; i < 4; i++) made.push(gl.createFramebuffer() ?? fail('WebGL could not create a view framebuffer (context lost?)'));
  } catch (error) {
    if (!record.lost) for (const f of made) gl.deleteFramebuffer(f);
    throw error;
  }
  return {
    mem, drawFbo: made[0], resolveFbo: made[1], opaqueFbo: made[2], opaqueDepthFbo: made[3], targetFbo: null, exposureWasOn: false,
    targets: { width: 0, height: 0, color: null, colorMs: null, depth: null, opaque: null, opaqueLevels: [], opaqueBytes: 0, opaqueDepth: null },
    bloom: null, dof: null, timer,
  };
}

/** A view's bloom and depth of field: the engine's programs with a chain of the view's own, made at its first frame. */
const viewBloom = (b: GlBloom): GlBloom => ({ ...b, levels: [], framebuffers: [], width: 0, height: 0, canvasWidth: 0, canvasHeight: 0, state: [], stateFramebuffers: [], current: 0 });
const viewDof = (d: GlDof): GlDof => ({ ...d, textures: [], framebuffers: [], canvasWidth: 0, canvasHeight: 0, depth: null, depthFramebuffer: null });

/** Deletes a view's framebuffers; its textures and renderbuffers go with its memory scope (gl/views-gl.ts). */
function deleteViewState(record: Gl, v: GlViewState): void {
  v.timer?.destroy();
  if (record.lost) return;
  const gl = record.gl;
  for (const f of [v.drawFbo, v.resolveFbo, v.opaqueFbo, v.opaqueDepthFbo, v.targetFbo, ...v.targets.opaqueLevels]) gl.deleteFramebuffer(f);
  if (v.bloom !== null) for (const f of [...v.bloom.framebuffers, ...v.bloom.stateFramebuffers]) gl.deleteFramebuffer(f);
  if (v.dof !== null) for (const f of [...v.dof.framebuffers, v.dof.depthFramebuffer]) gl.deleteFramebuffer(f);
  v.targets.opaqueLevels.length = 0;
}

/** The GL renderer's camera views (RenderBackend.views). */
export function createGlViews(host: GlViewHost): ViewBackend<GlRenderScene> {
  const origins = new Map<WebGLProgram, { origin: WebGLUniformLocation | null; top: WebGLUniformLocation | null }>();
  function present(this: GlViewDestination, program: WebGLProgram, transparent: boolean): void {
    const gl = host.record.gl;
    let u = origins.get(program);
    if (u === undefined) {
      u = { origin: gl.getUniformLocation(program, 'outputOrigin'), top: gl.getUniformLocation(program, 'outputTop') };
      origins.set(program, u);
    }
    if (this.clear) {
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0, 0, 0, transparent ? 0 : 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    // GL counts rows from the bottom. The output program reads texels relative to this rectangle.
    const y = gl.drawingBufferHeight - this.y - this.height;
    gl.viewport(this.x, y, this.width, this.height);
    gl.scissor(this.x, y, this.width, this.height);
    gl.enable(gl.SCISSOR_TEST);
    try {
      gl.uniform2i(u.origin, this.x, y);
      gl.uniform1f(u.top, gl.drawingBufferHeight);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } finally {
      // The next camera can draw the whole canvas with the same program.
      gl.disable(gl.SCISSOR_TEST);
      gl.uniform2i(u.origin, 0, 0);
      gl.uniform1f(u.top, 0);
    }
  }
  return {
    async prepare(scene, specs) {
      if (!Array.isArray(specs) || specs.length === 0) fail('views: give at least one view');
      specs.forEach((v, i) => {
        if (v === null || typeof v !== 'object' || v.camera === null || typeof v.camera !== 'object') fail(`view ${i}: needs a camera`);
      });
      const plan = planFor(host.record, scene, specs);
      if (specs.some((v) => v.destination !== CANVAS) && scene.fog?.space === 'srgb') {
        fail('views: a scene with display-space fog has no scene-linear colour to give a view target');
      }
      if (!host.floatColor && specs.some((v) => v.temporalScale !== undefined)) {
        fail('views: temporalScale requires floating-point colour targets (EXT_color_buffer_float)');
      }
      if (specs.some((v) => v.values?.bloom)) await host.loadBloom();
      const mem = createMemory(host.mem);
      const slots: GlViewSlot[] = [];
      const gl = host.record.gl;
      const views: GlViews = {
        scene, specs, plan, slots, mem, canvasWidth: gl.drawingBufferWidth, canvasHeight: gl.drawingBufferHeight,
        bitsVersion: scene.dynamic.targetBitsVersion, released: false,
        setMask(index, mask) { setViewMask(this, index, mask); },
      };
      try {
        specs.forEach((spec, i) => {
          watchView?.(mem, i);
          const timer = host.createTimer(i);
          const record = createViewRecord();
          slots.push({
            gpu: timer, record,
            state: createViewState(host.record, mem, timer),
            dest: {
              taa: null, record, width: plan.rects[i].width, height: plan.rects[i].height, x: plan.rects[i].x, y: plan.rects[i].y,
              mask: (spec.mask ?? ALL_VISIBILITY) >>> 0, texture: null, targetFbo: null, clear: false, fresh: false, present,
            },
            history: viewHistory(spec.temporalScale),
          });
        });
        for (let i = 0; i < slots.length; i++) {
          const scale = specs[i].temporalScale;
          if (scale === undefined) continue;
          const { createGlTaa } = await import('./taa.ts');
          watchView?.(mem, i);
          const taa = await createGlTaa(host.record, mem, host.post, host.programs, host.notify, () => mem.released || host.record.lost, host.white);
          // No history came: a lost context says so; the other way is a renderer destroyed meanwhile.
          if (!taa && !mem.released && host.record.lost) contextLost('prepareViews');
          if (!taa) fail('views: renderer closed while preparing temporal history');
          slots[i].dest.taa = taa;
          taa.viewScale = scale;
          await taa.forScene(scene);
        }
        watchView?.(mem, -1);
        // A list with a temporal view: the materials showing a view target sample it without the frame's jitter.
        if (scene.viewTargets.length > 0 && specs.some((v) => v.temporalScale !== undefined)) {
          await (await import('./view-unjitter-gl.ts')).unjitterGlScene(host.programs, scene);
        }
        return views;
      } catch (error) {
        releaseViews(host.record, views);
        throw error;
      }
    },

    render(list, t) {
      const views = list as GlViews;
      const scene = views.scene;
      if (scene === null) fail('frameViews: the view list was released');
      const gl = host.record.gl, dyn = scene.dynamic;
      const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
      if (width !== views.canvasWidth || height !== views.canvasHeight || dyn.targetBitsVersion !== views.bitsVersion) {
        const plan = planFor(host.record, scene, views.specs);
        views.plan = plan;
        views.canvasWidth = width; views.canvasHeight = height; views.bitsVersion = dyn.targetBitsVersion;
        for (let i = 0; i < views.slots.length; i++) {
          const d = views.slots[i].dest, rect = plan.rects[i];
          // A view whose rectangle changes size starts its history again.
          if (d.width !== rect.width || d.height !== rect.height) views.slots[i].history.frames = 0;
        }
      }
      // Copy every previous pose before the first view updates the shared scene tables; the single camera's resolve
      // keeps those it last drew.
      const own = host.taa();
      if (own !== null && host.post.taa && own.scene === scene) own.snapshot(scene, true);
      for (let i = 0; i < views.slots.length; i++) views.slots[i].dest.taa?.snapshot(scene);
      const stats = host.stats;
      let draws = 0, triangles = 0, dynamicDraws = 0, firstCanvas = true;
      let visible = 0, moved = 0, culled = 0, uploads = 0, dynamicTriangles = 0, particles = 0;
      for (let i = 0; i < views.slots.length; i++) {
        const slot = views.slots[i], spec = views.specs[i], rect = views.plan.rects[i], d = slot.dest;
        d.width = rect.width; d.height = rect.height; d.x = rect.x; d.y = rect.y;
        d.texture = spec.destination === CANVAS ? null : (spec.lent?.texture as GlTexture | undefined) ?? scene.viewTargets[spec.destination].texture;
        d.clear = spec.destination === CANVAS && firstCanvas;
        watchView?.(views.mem, i, t.frame);
        if (spec.destination === CANVAS) firstCanvas = false;
        d.fresh = slot.history.frames === 0;
        // A view below full scale resolves into its whole rectangle: its jitter sequence lengthens with the ratio.
        if (d.taa !== null) d.taa.outputWidth = d.taa.viewScale > 0 && d.taa.viewScale < 1 ? rect.width : 0;
        const state = slot.state, dest = d;
        // A view into a texture copies through a framebuffer on its target, made the first time it draws.
        if (dest.texture !== null && state.targetFbo === null) {
          state.targetFbo = gl.createFramebuffer() ?? fail('WebGL could not create a view target framebuffer (context lost?)');
          gl.bindFramebuffer(gl.FRAMEBUFFER, state.targetFbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dest.texture.handle, 0);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        dest.targetFbo = state.targetFbo;
        if (state.bloom === null) {
          const bloom = host.bloom();
          if (bloom !== null) state.bloom = viewBloom(bloom);
        }
        if (state.dof === null) {
          const dof = host.dof();
          if (dof !== null) state.dof = viewDof(dof);
        }
        if (scene.effects !== null) scene.effects.mask = d.mask;
        const saved = enterView(stats, slot.history);
        try {
          if (scene.volumes !== undefined) scene.volumes.hidden = spec.hideVolumes === true;
          spec.values?.enter();
          spec.clip?.enter();
          host.renderView(scene, spec.camera, t, d, slot.state);
          spec.pointerMatrix?.set(spec.camera.invViewProj);
        } finally {
          spec.clip?.leave();
          spec.values?.leave();
          if (scene.volumes !== undefined) scene.volumes.hidden = false;
          leaveView(stats, saved, slot.history);
        }
        if (views.released) return;
        slot.history.frames++;
        sumParticles(i, stats.particles);
        draws += stats.drawCalls; triangles += stats.triangles; dynamicDraws += stats.dynamicDraws;
        visible += stats.dynamicVisible; moved += stats.dynamicMoved; culled += stats.culled;
        particles += stats.cpuMs.particles; uploads += stats.uploadBytes; dynamicTriangles += stats.dynamicTriangles;
      }
      // The frame's counts are every view's; the sizes are the last view's, memory the engine's (its scope holds the views').
      stats.drawCalls = draws; stats.triangles = triangles; stats.dynamicDraws = dynamicDraws;
      stats.dynamicVisible = visible; stats.dynamicMoved = moved; stats.culled = culled;
      stats.instances = stats.staticInstances + visible;
      stats.uploadBytes = uploads; stats.dynamicTriangles = dynamicTriangles;
      stats.cpuMs.particles = particles;
      stats.textureBytes = host.mem.textureBytes; stats.targetBytes = host.mem.targetBytes; stats.bufferBytes = host.mem.bufferBytes;
    },

    release(list) {
      releaseViews(host.record, list as GlViews);
    },
  };
}

function releaseViews(record: Gl, views: GlViews): void {
  if (views.released) return;
  views.released = true;
  views.scene = null;
  for (const slot of views.slots) {
    slot.record.invalidate('released');
    slot.dest.taa?.destroy(record.lost);
    deleteViewState(record, slot.state);
  }
  releaseScope(views.mem);
}
