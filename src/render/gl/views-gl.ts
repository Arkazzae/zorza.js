// Camera views on WebGL 2 (plan 0.6.0, camera views and destinations; views-webgpu.ts on WebGPU): one frame draws an
// ordered list of views of a scene, each a camera into the canvas or a view target (TextureDesc.target), inside a
// rectangle of output pixels. src/scene/views.ts plans the list; this module keeps each view's state and draws the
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
// Not yet: particles with more than one view (their simulation steps with each view), TAA history (each view keeps a
// slot for it: `history`).

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { createMemory, releaseScope, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import type { Camera } from '../../scene/camera.ts';
import { planViews } from '../view-plan.ts';
import { ALL_VISIBILITY, CANVAS, type ViewPlan } from '../../scene/views.ts';
import type { ViewBackend, ViewListCore, ViewSpec } from '../backend.ts';
import type { FrameTime } from '../renderer.ts';
import type { Stats } from '../stats.ts';
import type { GlRenderScene } from './scene.ts';

/** Where one view of a multi-view frame draws (gl/renderer.ts renderFrame reads it while the view draws). */
export interface GlViewDestination {
  /** The view's size in output pixels: its camera's aspect and what its targets are sized for. */
  width: number;
  height: number;
  /** Where in its destination it draws, output pixels from the top left. */
  x: number;
  y: number;
  /** Its camera's visibility mask (src/scene/views.ts). */
  mask: number;
  /** A view target to copy its scene colour into, or null: the canvas, through its post chain and output pass. */
  texture: GlTexture | null;
  /** The framebuffer on `texture` (the renderer makes it for the view's state the first time it draws into one). */
  targetFbo: WebGLFramebuffer | null;
  /** On the canvas: whether this view clears it (the frame's first canvas view) or keeps what earlier views drew. */
  clear: boolean;
}

/** What the GL renderer gives the views: its frame as a view draws it, and each view's state. */
export interface GlViewHost {
  readonly record: Gl;
  readonly stats: Stats;
  /** The engine's memory scope: the views' scopes are its children, and stats report it. */
  readonly mem: GpuMemory;
  /** Float colour targets: the scene colour is linear, so a view target can hold it. */
  readonly floatColor: boolean;
  createViewState(mem: GpuMemory): unknown;
  renderView(scene: GlRenderScene, camera: Camera, t: FrameTime, dest: GlViewDestination, state: unknown): void;
  deleteViewState(state: unknown): void;
}

interface GlViewSlot {
  readonly state: unknown;
  readonly dest: GlViewDestination;
  readonly history: { frames: number };
}

interface GlViews extends ViewListCore {
  readonly scene: GlRenderScene;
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
  const targets = scene.viewTargets.map((t) => ({ width: t.width, height: t.height }));
  const dyn = scene.dynamic.targetBits;
  const samplers = Uint32Array.from(scene.viewStaticBits, (b, t) => (b | (dyn[t] ?? 0)) >>> 0);
  return planViews(specs, { width: record.gl.drawingBufferWidth, height: record.gl.drawingBufferHeight }, targets, samplers);
}

/** The GL renderer's camera views (RenderBackend.views). */
export function createGlViews(host: GlViewHost): ViewBackend<GlRenderScene> {
  return {
    async prepare(scene, specs) {
      if (!Array.isArray(specs) || specs.length === 0) fail('views: give at least one view');
      specs.forEach((v, i) => {
        if (v === null || typeof v !== 'object' || v.camera === null || typeof v.camera !== 'object') fail(`view ${i}: needs a camera`);
      });
      if (specs.length > 1 && scene.effects !== null) fail('views: a scene with particles draws one view so far (their simulation steps with each view)');
      const plan = planFor(host.record, scene, specs);
      if (specs.some((v) => v.destination !== CANVAS) && scene.fog?.space === 'srgb') {
        fail('views: a scene with display-space fog has no scene-linear colour to give a view target');
      }
      const mem = createMemory(host.mem);
      const slots = specs.map((spec, i): GlViewSlot => ({
        state: host.createViewState(mem),
        dest: {
          width: plan.rects[i].width, height: plan.rects[i].height, x: plan.rects[i].x, y: plan.rects[i].y,
          mask: (spec.mask ?? ALL_VISIBILITY) >>> 0, texture: null, targetFbo: null, clear: false,
        },
        history: { frames: 0 },
      }));
      const gl = host.record.gl;
      const views: GlViews = {
        scene, specs, plan, slots, mem, canvasWidth: gl.drawingBufferWidth, canvasHeight: gl.drawingBufferHeight,
        bitsVersion: scene.dynamic.targetBitsVersion, released: false,
      };
      return views;
    },

    render(list, t) {
      const views = list as GlViews;
      if (views.released) fail('frameViews: the view list was released');
      const scene = views.scene, gl = host.record.gl, dyn = scene.dynamic;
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
      const stats = host.stats;
      let draws = 0, triangles = 0, dynamicDraws = 0, firstCanvas = true;
      for (let i = 0; i < views.slots.length; i++) {
        const slot = views.slots[i], spec = views.specs[i], rect = views.plan.rects[i], d = slot.dest;
        d.width = rect.width; d.height = rect.height; d.x = rect.x; d.y = rect.y;
        d.texture = spec.destination === CANVAS ? null : scene.viewTargets[spec.destination].texture;
        d.clear = spec.destination === CANVAS && firstCanvas;
        if (spec.destination === CANVAS) firstCanvas = false;
        host.renderView(scene, spec.camera, t, d, slot.state);
        if (views.released) return;
        slot.history.frames++;
        draws += stats.drawCalls; triangles += stats.triangles; dynamicDraws += stats.dynamicDraws;
      }
      // The frame's counts are every view's; the sizes are the last view's, memory the engine's (its scope holds the views').
      stats.drawCalls = draws; stats.triangles = triangles; stats.dynamicDraws = dynamicDraws;
      stats.textureBytes = host.mem.textureBytes; stats.targetBytes = host.mem.targetBytes; stats.bufferBytes = host.mem.bufferBytes;
    },

    release(list) {
      const views = list as GlViews;
      if (views.released) return;
      views.released = true;
      for (const slot of views.slots) host.deleteViewState(slot.state);
      releaseScope(views.mem);
    },
  };
}
