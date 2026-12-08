// Temporal antialiasing in the WebGPU renderer (plan-0.6.0; engine.post.taa), loaded by dynamic import the first time
// a scene or a frame turns it on, so a start without it fetches none of it. Per frame:
//   - the jitter (taa-math.ts taaJitter, indexed by frames since the last reset) goes into the frame uniform's
//     projection, view-projection and inverse only (taaJitterMatrices): the Camera stays unjittered, so culling,
//     cascade fits, clusters, particles, anchors and picking do not move;
//   - after the main pass and the depth resolve, the velocity target gets the camera's motion for every pixel from the
//     single-sample scene depth (shaders/taa-velocity.wgsl.ts);
//   - the resolve (taa.ts) reads the scene colour, depth, velocity and its history and writes the next history, which
//     a copy puts back into the scene colour in its format, where depth of field, bloom and the output pass read it.
// History starts afresh on the first frame after TAA turns on, a resize or a change of the render rectangle (render
// scale, dynamic resolution), another scene or camera, a switch between perspective and orthographic projection, and
// a cut (Engine.cut). Per frame nothing is allocated.

import velocityWgsl from '../../shaders/taa-velocity.wgsl.ts';
import * as mat4 from '../core/math/mat4.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, createTexture, release, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { encodeTaaPass, initTaaPass, releaseTaaPass, resizeTaaPass, taaJitter, type TaaPass } from './taa.ts';
import { TAA_JITTER_LENGTH } from './taa-math.ts';

const FRAGMENT = 2;
/** Velocity: pixels of the scene target, current minus previous, y down (taa-math.ts). */
export const TAA_VELOCITY_FORMAT: GPUTextureFormat = 'rg16float';
/** Floats of the velocity uniform: rect, inverse view-projection, previous view-projection. */
const VELOCITY_FLOATS = 4 + 16 + 16;

export interface TaaFrame {
  readonly device: GPUDevice;
  readonly pass: TaaPass;
  readonly velocityPipeline: GPURenderPipeline;
  readonly velocityLayout: GPUBindGroupLayout;
  readonly velocityParams: GPUBuffer;
  readonly velocityData: Float32Array;
  readonly copyLayout: GPUBindGroupLayout;
  readonly copyPipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  readonly copyModule: GPUShaderModule;
  readonly cache: PipelineCache;
  velocity: GPUTexture | null;
  velocityView: GPUTextureView | null;
  velocityDesc: GPURenderPassDescriptor | null;
  velocityGroup: GPUBindGroup | null;
  velocityDepth: GPUTextureView | null;
  readonly copyGroups: [GPUBindGroup | null, GPUBindGroup | null];
  readonly copyFrom: [GPUTextureView | null, GPUTextureView | null];
  copyDesc: GPURenderPassDescriptor | null;
  copyTarget: GPUTextureView | null;
  width: number;
  height: number;
  /** Frames since the history started afresh (0 on a reset frame); indexes the jitter. */
  frames: number;
  /** Start afresh at the next frame (Engine.cut, TAA turned back on). */
  reset: boolean;
  /** What the history was made of: a different scene, camera or projection starts afresh. */
  scene: object | null;
  camera: object | null;
  ortho: boolean;
  /** Last frame's render rectangle: another size (render scale, dynamic resolution, resize) starts afresh. */
  renderWidth: number;
  renderHeight: number;
  /** Last frame's unjittered view-projection, and this frame's resolve uniform's reprojection. */
  readonly prevViewProj: Float32Array;
  readonly reproject: Float32Array;
  readonly jitter: Float32Array;
  /** This frame's jitter in pixels and in NDC. */
  jitterX: number;
  jitterY: number;
  readonly scratch: Float32Array;
}

/** Creates the passes (load time; the first scene or frame with TAA on). */
export async function createTaaFrame(cache: PipelineCache, mem: GpuMemory, alpha?: number): Promise<TaaFrame> {
  const device = cache.device;
  const module = shaderModule(cache, 'post.taa.velocity', velocityWgsl);
  const velocityLayout = bindGroupLayout(cache, 'post.taa.velocity', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d' } },
  ]);
  const copyLayout = bindGroupLayout(cache, 'post.taa.copy', [
    { binding: 2, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
  ]);
  const [pass, velocityPipeline] = await Promise.all([
    initTaaPass(cache, mem, alpha === undefined ? {} : { alpha }),
    renderPipeline(cache, 'post.taa.velocity', {
      layout: pipelineLayout(cache, 'post.taa.velocity', [velocityLayout]),
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_camera_velocity', targets: [{ format: TAA_VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]);
  return {
    device, pass, velocityPipeline, velocityLayout, copyLayout, copyModule: module, cache, copyPipelines: new Map(),
    velocityParams: createBuffer(device, mem, 'taa velocity params', VELOCITY_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
    velocityData: new Float32Array(VELOCITY_FLOATS),
    velocity: null, velocityView: null, velocityDesc: null, velocityGroup: null, velocityDepth: null,
    copyGroups: [null, null], copyFrom: [null, null], copyDesc: null, copyTarget: null,
    width: 0, height: 0, frames: 0, reset: true, scene: null, camera: null, ortho: false, renderWidth: 0, renderHeight: 0,
    prevViewProj: new Float32Array(16), reproject: new Float32Array(16), jitter: new Float32Array(2), jitterX: 0, jitterY: 0,
    scratch: new Float32Array(16),
  };
}

/** The copy into a scene colour format: made once per format, at the first frame that needs it (load-time cost). */
export async function prepareTaaCopy(tf: TaaFrame, format: GPUTextureFormat): Promise<void> {
  if (tf.copyPipelines.has(format)) return;
  tf.copyPipelines.set(format, await renderPipeline(tf.cache, `post.taa.copy.${format}`, {
    layout: pipelineLayout(tf.cache, 'post.taa.copy', [tf.copyLayout]),
    vertex: { module: tf.copyModule, entryPoint: 'vs_fullscreen' },
    fragment: { module: tf.copyModule, entryPoint: 'fs_copy', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  }));
}

/** (Re)allocates the history and velocity for the scene target's allocated size; the history starts afresh. */
export function resizeTaaFrame(device: GPUDevice, mem: GpuMemory, tf: TaaFrame, width: number, height: number): void {
  if (width === tf.width && height === tf.height && tf.velocity !== null) return;
  resizeTaaPass(device, mem, tf.pass, width, height);
  releaseTexture(mem, tf.velocity);
  tf.velocity = createTexture(device, mem, {
    label: 'taa velocity', size: [width, height], format: TAA_VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  }, true);
  tf.velocityView = tf.velocity.createView();
  tf.velocityDesc = { label: 'taa velocity', colorAttachments: [{ view: tf.velocityView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }] };
  tf.velocityGroup = null; tf.velocityDepth = null;
  tf.copyGroups[0] = null; tf.copyGroups[1] = null; tf.copyFrom[0] = null; tf.copyFrom[1] = null;
  tf.width = width; tf.height = height;
  tf.reset = true;
}

/** Frees the history and velocity (TAA turned off, the renderer released); the next use starts afresh. */
export function releaseTaaFrame(mem: GpuMemory, tf: TaaFrame): void {
  releaseTaaPass(mem, tf.pass);
  releaseTexture(mem, tf.velocity);
  tf.velocity = null; tf.velocityView = null; tf.velocityDesc = null; tf.velocityGroup = null; tf.velocityDepth = null;
  tf.copyGroups[0] = null; tf.copyGroups[1] = null; tf.copyFrom[0] = null; tf.copyFrom[1] = null; tf.copyDesc = null; tf.copyTarget = null;
  tf.width = 0; tf.height = 0; tf.reset = true;
}

/** Frees everything, the uniforms included (the renderer released). */
export function destroyTaaFrame(mem: GpuMemory, tf: TaaFrame): void {
  releaseTaaFrame(mem, tf);
  release(mem, tf.velocityParams);
  release(mem, tf.pass.params);
}

/**
 * Starts a frame: whether the history starts afresh, this frame's jitter, and the jittered projection, view-projection
 * and inverse (into the outputs) from the unjittered `proj`, `view` and `viewProj`, for a render rectangle of `rw` × `rh`.
 */
export function beginTaaFrame(
  tf: TaaFrame, scene: object, camera: object, ortho: boolean, proj: Float32Array, view: Float32Array, viewProj: Float32Array, rw: number, rh: number,
  outProj: Float32Array, outViewProj: Float32Array, outInvViewProj: Float32Array,
): void {
  if (tf.scene !== scene || tf.camera !== camera || tf.ortho !== ortho || tf.renderWidth !== rw || tf.renderHeight !== rh) {
    tf.reset = true; tf.scene = scene; tf.camera = camera; tf.ortho = ortho; tf.renderWidth = rw; tf.renderHeight = rh;
  }
  if (tf.reset) tf.frames = 0;
  taaJitter(tf.frames % TAA_JITTER_LENGTH, tf.jitter);
  tf.jitterX = tf.jitter[0]; tf.jitterY = tf.jitter[1];
  // A translation of NDC by the jitter, applied after the projection: row 0 += jx · row 3, row 1 += jy · row 3.
  const jx = 2 * tf.jitterX / rw, jy = -2 * tf.jitterY / rh;
  outProj.set(proj);
  for (let c = 0; c < 4; c++) { outProj[c * 4] += jx * proj[c * 4 + 3]; outProj[c * 4 + 1] += jy * proj[c * 4 + 3]; }
  mat4.mul(outViewProj, outProj, view);
  mat4.invert(outInvViewProj, outViewProj);
  // The resolve's and the velocity pass's reprojection: last frame's unjittered view-projection × this frame's inverse.
  mat4.invert(tf.scratch, viewProj);
  if (tf.reset) tf.prevViewProj.set(viewProj);
  mat4.mul(tf.reproject, tf.prevViewProj, tf.scratch);
  const d = tf.velocityData;
  d[0] = rw; d[1] = rh; d[2] = jx; d[3] = jy;
  d.set(tf.scratch, 4);
  d.set(tf.prevViewProj, 20);
  tf.prevViewProj.set(viewProj);
}

/**
 * Encodes the velocity pass, the resolve and the copy back into `scene` (the scene colour, of `format`). `depth`: the
 * single-sample scene depth. Allocation-free once the bind groups for these views are made.
 */
export function encodeTaaFrame(
  tf: TaaFrame, encoder: GPUCommandEncoder, scene: GPUTextureView, format: GPUTextureFormat, depth: GPUTextureView, rw: number, rh: number,
): void {
  const device = tf.device;
  device.queue.writeBuffer(tf.velocityParams, 0, tf.velocityData.buffer, tf.velocityData.byteOffset, tf.velocityData.byteLength);
  if (tf.velocityGroup === null || tf.velocityDepth !== depth) {
    tf.velocityGroup = device.createBindGroup({
      label: 'taa velocity', layout: tf.velocityLayout,
      entries: [{ binding: 0, resource: { buffer: tf.velocityParams } }, { binding: 1, resource: depth }],
    });
    tf.velocityDepth = depth;
  }
  const v = encoder.beginRenderPass(tf.velocityDesc!);
  v.setPipeline(tf.velocityPipeline);
  v.setBindGroup(0, tf.velocityGroup);
  v.setScissorRect(0, 0, Math.min(rw, tf.width), Math.min(rh, tf.height));
  v.draw(3);
  v.end();
  const resolved = encodeTaaPass(tf.pass, encoder, {
    color: scene, depth, velocity: tf.velocityView!, renderWidth: rw, renderHeight: rh, reproject: tf.reproject, reset: tf.reset,
  });
  tf.reset = false;
  tf.frames++;
  // Back into the scene colour: the bind group of whichever history texture was written.
  const w = tf.pass.views[0] === resolved ? 0 : 1;
  if (tf.copyGroups[w] === null || tf.copyFrom[w] !== resolved) {
    tf.copyGroups[w] = device.createBindGroup({ label: `taa copy ${w}`, layout: tf.copyLayout, entries: [{ binding: 2, resource: resolved }] });
    tf.copyFrom[w] = resolved;
  }
  if (tf.copyDesc === null || tf.copyTarget !== scene) {
    tf.copyDesc = { label: 'taa copy', colorAttachments: [{ view: scene, loadOp: 'load', storeOp: 'store' }] };
    tf.copyTarget = scene;
  }
  const c = encoder.beginRenderPass(tf.copyDesc);
  c.setPipeline(tf.copyPipelines.get(format)!);
  c.setBindGroup(0, tf.copyGroups[w]);
  c.setScissorRect(0, 0, Math.min(rw, tf.width), Math.min(rh, tf.height));
  c.draw(3);
  c.end();
}
