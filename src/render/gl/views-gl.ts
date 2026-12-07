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
// Not yet: particles with more than one view (their simulation steps with each view), TAA history (each view keeps a
// slot for it: `history`).

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { createGlTexture, createMemory, releaseScope, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import type { Camera } from '../../scene/camera.ts';
import { ALL_VISIBILITY, CANVAS, planViews, type ViewPlan } from '../../scene/views.ts';
import type { ViewBackend, ViewListCore, ViewSpec } from '../backend.ts';
import type { ResolvedTexture } from '../content-defaults.ts';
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

/** A view target's texture (TextureDesc.target) on WebGL 2: the scene colour's float format, one level, transparent black. */
export function createGlViewTarget(record: Gl, mem: GpuMemory, t: ResolvedTexture, floatColor: boolean): GlTexture {
  const size = t.target!;
  if (!floatColor) fail(`texture ${t.name}: a view target needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context lacks`);
  const limit = record.caps.maxTextureSize;
  if (!(Number.isInteger(size.width) && size.width >= 1 && size.width <= limit && Number.isInteger(size.height) && size.height >= 1 && size.height <= limit)) {
    fail(`texture ${t.name}: view target ${String(size.width)} × ${String(size.height)} is not 1 to ${limit} whole pixels a side`);
  }
  if (t.usage !== 'baseColor' && t.usage !== 'emissive') fail(`texture ${t.name}: a view target is sampled as baseColor or emissive colour, not ${t.usage}`);
  const gl = record.gl;
  const texture = createGlTexture(record, mem, { label: t.name, width: size.width, height: size.height, internalFormat: gl.RGBA16F, bytesPerTexel: 8 }, 'target');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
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
