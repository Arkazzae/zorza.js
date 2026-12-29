// The first-person layer on WebGL 2 (zorzajs/first-person; the shared half is first-person-core.ts). The renderer asks
// it twice a frame: to take its instances out of the world's draw list before the main pass, and to draw them over that
// pass's result, with the scene's own forward programs, a frame block of their own and a narrow depth range. Where a
// later pass reads the depth, it is rewritten to what the world's projection gives. Temporal antialiasing draws their
// velocity with its movers' programs, over a depth of the layer's own.

import { fail } from '../../core/assert.ts';
import { GLSL_HEADER } from '../../../shaders/gl/common.glsl.ts';
import { dropProgram, finishProgram, programsSettled, startProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, record as own, release, type GlBuffer, type GlObject, type GlTexture } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import { checkSceneOpen } from '../backend.ts';
import { createDrawList, DRAW_FIELDS } from '../draw-list.ts';
import { STORE_ORDER } from '../dynamic-draws.ts';
import { variantHook } from '../forward-variants.ts';
import { LAYER_FROM, LayerCore, LayerList, layerViewProjection } from '../first-person-core.ts';
import { F_CAMERA, F_PROJ, F_VIEWPORT, FRAME_FLOATS } from '../material-layout.ts';
import { MV_CURRENT, MV_JITTERED, MV_PREVIOUS } from '../taa-math.ts';
import { FRAME_BINDING } from './program-store.ts';
import type { GlBackend } from './renderer.ts';
import type { GlRenderScene } from './scene.ts';
import type { GlLayerShadows } from './first-person-shadows.ts';

const LIFT_VERTEX = `${GLSL_HEADER}
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }
`;

/** shaders/first-person-depth.wgsl.ts's lift: WebGL 2 reads a resolved copy, so one pass writes the depth. */
const LIFT_FRAGMENT = `${GLSL_HEADER}
uniform highp sampler2D depth;
uniform vec2 layer;
void main() {
  float d = texelFetch(depth, ivec2(gl_FragCoord.xy), 0).r;
  if (d <= layer.x) discard;
  gl_FragDepth = min((d - layer.x) * layer.y, 1.0);
}
`;

/** What the renderer hands the layer's draw: its own pieces, allocated once. */
export interface GlLayerHost {
  drawList(scene: GlRenderScene, begin: number, end: number): number;
  readonly frameBuffer: GlBuffer;
  resolveOpaqueDepth(width: number, height: number): GlTexture;
  bindUnit(unit: number, texture: WebGLTexture, sampler?: WebGLSampler | null, target?: GLenum): void;
  /** Camera cuts so far. */
  cuts(): number;
}

/** gl/taa.ts drawMovers, as the layer calls it: draws [from, end) of the list into `fbo`, every vertex, writing depth. */
export type GlLayerMovers = (scene: GlRenderScene, width: number, height: number, from: number, end: number, fbo: WebGLFramebuffer, force: boolean) => void;

/** Every layer of one scene: they share these objects, as one view draws one of them at a time. */
export class GlLayer {
  readonly layers = new LayerList();
  /** The layer of the view being drawn, or of the last one that drew any. */
  core!: LayerCore;
  private readonly backend: GlBackend;
  private readonly record: GlBackend['gl'];
  private readonly scene: GlRenderScene;
  private readonly frameBuffer: GlBuffer;
  private readonly lift: WebGLProgram;
  private readonly liftLayer: WebGLUniformLocation | null;
  private readonly vao: WebGLVertexArrayObject;
  private readonly clear = new Float32Array(1);
  /** In place of the decals' data (zorzajs/decals): no decals, since a weapon takes none of the walls' marks. */
  private readonly noDecals: GlTexture;
  private fbo: WebGLFramebuffer | null = null;
  private depth: GlTexture | null = null;
  private velocityTarget: GlTexture | null = null;
  private released = false;
  /** The program, the vertex array and the framebuffer: deleted by remove() or with the scene. */
  private readonly handles: GlObject[] = [];

  constructor(backend: GlBackend, scene: GlRenderScene, lift: WebGLProgram) {
    const record = backend.particleHost.record;
    this.backend = backend;
    this.record = record;
    this.scene = scene;
    this.lift = lift;
    const gl = record.gl;
    this.liftLayer = gl.getUniformLocation(lift, 'layer');
    const vao = gl.createVertexArray();
    if (vao === null) fail('createFirstPersonLayer: WebGL could not create a vertex array (context lost?)');
    this.vao = vao;
    this.holds(() => gl.deleteProgram(lift));
    this.holds(() => gl.deleteVertexArray(vao));
    this.frameBuffer = createGlBuffer(record, scene.mem, 'first person frame', FRAME_FLOATS * 4, gl.UNIFORM_BUFFER);
    gl.activeTexture(gl.TEXTURE0);
    this.noDecals = createGlTexture(record, scene.mem, { label: 'first person no decals', width: 1, height: 1, internalFormat: gl.RGBA32F, bytesPerTexel: 16 }, 'buffer');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private holds(destroy: () => void): void {
    const record = this.record;
    this.handles.push(own(this.scene.mem, { gl: record.gl, label: 'first person', destroy: () => { if (!record.lost) destroy(); } }, COUNT_NONE, 0));
  }

  /** Adds a layer, which the views that hold its bits draw from the next frame. */
  add(core: LayerCore): void {
    // Every static of a WebGL 2 scene is in the set.
    core.refuseStatics(this.scene.dynamic, null);
    const { record, programs, features } = this.backend.particleHost;
    if (this.scene.readsDepth !== undefined) {
      core.refuseReaders((v) => {
        const hook = programs.hooks.list[variantHook(features, v)];
        return hook?.sceneDepth !== undefined ? hook.name : undefined;
      }, (message) => (record.onError ?? console.error)(message));
    }
    this.layers.add(core);
    this.core ??= core;
  }

  /** Takes a layer off: its instances are world objects again. */
  remove(core: LayerCore): void {
    core.shadows?.release();
    core.shadows = null;
    core.active = false;
    this.layers.remove(core);
  }

  /**
   * Before the main pass, the frame block `world` complete: takes the layer's instances out of the world's draw list and
   * puts their draws after its end, where draw and velocity find them.
   */
  begin(scene: GlRenderScene, world: Float32Array, mask: number): void {
    // The renderer counts the triangles whether or not a layer is drawn.
    this.core.active = false;
    this.core.triangles = 0;
    const core = world[F_PROJ + 15] === 0 ? this.layers.pick(mask) : null;
    if (core === null) return;
    this.core = core;
    const dyn = scene.dynamic;
    core.collect(dyn, scene.arena.geometry, world, mask);
    const empty = core.items === 0 && core.left === 0;
    // With one layer and nothing of it in view there is nothing to take out; another's instances may be in view, once an
    // instance has visibility bits of its own.
    if (empty && (this.layers.layers.length === 1 || dyn.visibility === null)) return;
    const count = core.strip(dyn, this.layers.owner);
    dyn.stores.write(STORE_ORDER, 0, dyn.drawOrder.buffer, 0, count * 4);
    if (empty) return;
    core.active = true;
    const layer = core.list, geometry = scene.arena.geometry;
    let list = dyn.list;
    // Cluster cuts make more draws than there are items and can fill the list: it grows to hold the layer's behind them.
    const end = list.count + layer.count;
    if (end > list.capacity) {
      const larger = createDrawList(2 * end);
      larger.data.set(list.data);
      larger.ranges = new Uint32Array(4 * end);
      larger.ranges.set(list.ranges!);
      larger.count = list.count;
      dyn.list = list = larger;
    }
    for (let i = 0; i < layer.count * DRAW_FIELDS; i++) list.data[list.count * DRAW_FIELDS + i] = layer.data[i];
    if (list.ranges !== undefined) {
      for (let i = 0; i < layer.count; i++) {
        const geo = layer.data[i * DRAW_FIELDS + 2], at = (list.count + i) * 2;
        list.ranges[at] = geometry.firstIndex[geo];
        list.ranges[at + 1] = geometry.indexCount[geo];
      }
    }
    core.buildFrame(world);
    scene.clusters.layer?.(core);
    const gl = this.record.gl;
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.frameBuffer.handle);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, core.frame);
  }

  /**
   * After the main pass, its framebuffer bound: the layer over it. Returns whether the depth was rewritten, which makes a
   * copy resolved before stale. `read`: the temporal resolve or depth of field reads the depth.
   */
  draw(host: GlLayerHost, scene: GlRenderScene, read: boolean): boolean {
    const core = this.core;
    if (!core.active) return false;
    const gl = this.record.gl, c = scene.dynamic.list.count, glass = c + core.glassStart;
    // Its own maps and lights table first, which also set the shadow fields of its frame block.
    const shadows = core.shadows as GlLayerShadows | null;
    if (shadows !== null) {
      shadows.draw(host, core);
      gl.bindBuffer(gl.UNIFORM_BUFFER, this.frameBuffer.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, core.frame);
    }
    gl.bindBufferBase(gl.UNIFORM_BUFFER, FRAME_BINDING, this.frameBuffer.handle);
    gl.depthRange(LAYER_FROM, 1);
    // The particles bound over units that decals and probes hold.
    scene.rebind?.();
    const decals = scene.decalData;
    if (decals !== undefined) host.bindUnit(decals.unit, this.noDecals.handle, null);
    shadows?.bind(host, false);
    host.drawList(scene, c, glass);
    if (!scene.split.skipBlended) host.drawList(scene, glass, c + core.list.count);
    gl.depthRange(0, 1);
    shadows?.bind(host, true);
    if (decals !== undefined) host.bindUnit(decals.unit, decals.texture, null);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, FRAME_BINDING, host.frameBuffer.handle);
    const passes = scene as { readonly chain?: unknown; readonly screen?: { readonly pass?: unknown } | null };
    if (!(read || passes.chain || passes.screen?.pass)) return false;
    const w = core.frame[F_VIEWPORT], h = core.frame[F_VIEWPORT + 1];
    core.cover(w, h);
    const s = core.scissor;
    if (s[2] === 0 || s[3] === 0) return false;
    const target = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer;
    const depth = host.resolveOpaqueDepth(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.useProgram(this.lift);
    gl.uniform2f(this.liftLayer, LAYER_FROM, core.frame[F_CAMERA + 3] / (core.near * (1 - LAYER_FROM)));
    host.bindUnit(0, depth.handle);
    gl.viewport(0, 0, w, h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(s[0], h - s[1] - s[3], s[2], s[3]);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.ALWAYS);
    gl.depthMask(true);
    gl.colorMask(false, false, false, false);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.colorMask(true, true, true, true);
    gl.depthFunc(gl.GEQUAL);
    gl.disable(gl.SCISSOR_TEST);
    return true;
  }

  /**
   * After temporal antialiasing's movers: the layer's velocity over the velocity target, `mv` being their uniform values,
   * turned into the layer's matrices of this frame and the last.
   */
  velocity(movers: GlLayerMovers, mv: Float32Array, width: number, height: number, velocity: GlTexture): void {
    const core = this.core, scene = this.scene;
    if (!core.active || core.glassStart === 0) return;
    const gl = this.record.gl, near = core.near, k = core.scale;
    layerViewProjection(mv, mv, k, near, MV_JITTERED, MV_JITTERED);
    layerViewProjection(mv, mv, k, near, MV_CURRENT, MV_CURRENT);
    // Last frame's with last frame's angle of view, so zooming moves the vectors too.
    layerViewProjection(mv, mv, core.scales.get(velocity) ?? k, near, MV_PREVIOUS, MV_PREVIOUS);
    core.scales.set(velocity, k);
    if (this.fbo === null) {
      const fbo = this.fbo = gl.createFramebuffer();
      this.holds(() => gl.deleteFramebuffer(fbo));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    // The depth grows to the largest target asked for: a framebuffer draws where its attachments overlap.
    const held = this.depth;
    if (held === null || held.width < velocity.width || held.height < velocity.height) {
      release(scene.mem, held);
      this.depth = createGlTexture(this.record, scene.mem, {
        label: 'first person velocity depth', width: Math.max(velocity.width, held?.width ?? 0), height: Math.max(velocity.height, held?.height ?? 0),
        internalFormat: gl.DEPTH_COMPONENT24, bytesPerTexel: 4,
      }, 'target');
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.depth.handle, 0);
    }
    if (this.velocityTarget !== velocity) {
      this.velocityTarget = velocity;
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, velocity.handle, 0);
    }
    gl.depthMask(true);
    gl.clearBufferfv(gl.DEPTH, 0, this.clear);
    const from = scene.dynamic.list.count;
    movers(scene, width, height, from, from + core.glassStart, this.fbo!, true);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    if (this.core !== undefined) this.core.active = false;
    const mem = this.scene.mem;
    for (const handle of this.handles) release(mem, handle);
    release(mem, this.frameBuffer);
    release(mem, this.noDecals);
    release(mem, this.depth);
  }
}

/** zorzajs/first-person on WebGL 2: what the layers of a scene share. A load step. */
export async function createGlLayer(backend: GlBackend, scene: GlRenderScene): Promise<GlLayer> {
  const { record, programs } = backend.particleHost, gl = record.gl;
  const started = startProgram(gl, 'first person depth', LIFT_VERTEX, LIFT_FRAGMENT);
  await programsSettled(gl, programs.parallel, [started], () => record.lost);
  if (record.lost) { dropProgram(gl, started); fail('createFirstPersonLayer: the WebGL context was lost'); }
  const lift = finishProgram(gl, started);
  // Nothing records the program yet.
  if (scene.mem.released) gl.deleteProgram(lift);
  checkSceneOpen(scene.mem, 'createFirstPersonLayer');
  return new GlLayer(backend, scene, lift);
}
