// What a capture run keeps of a frame, taken from outside the engine: the scene colour the temporal resolve reads, the
// engine's own depth, the canvas, and the reference IDs and depth (truth.ts). No engine hook: on WebGPU the engine's
// 'scene colour' and 'depth' textures are noted as they are created and read by a compute pass after the frame; on
// WebGL 2 the scene colour is read just before the resolve is copied back over it (gl/taa.ts).
//
// Never imported by a timed run.

import type { Player } from './player.ts';
import { createTruthPass, type Truth, type TruthPass } from './truth.ts';
import { createGpuTruthPass } from './truth-webgpu.ts';

export interface Capture extends Truth {
  readonly frame: number;
  readonly width: number;
  readonly height: number;
  /** RGBA8 of the canvas. */
  readonly final: Uint8Array;
  /** Jittered scene-linear RGBA before the temporal resolve. */
  readonly preResolve: Float32Array;
  /** The engine's depth in metres, 0 where nothing was drawn; null on WebGL 2, which cannot read depth back. */
  readonly engineDepth: Float32Array | null;
  /** Every sample of the engine's depth buffer as stored (reverse-Z, 0 where empty), pixel by pixel; null on WebGL 2. */
  readonly engineSamples: Float32Array | null;
}

export interface Tap {
  /** Draws frame `index` through the player and returns it captured. */
  capture(player: Player, index: number): Promise<Capture>;
  close(): void;
}

const COLOR_SHADER = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> target_: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) p: vec3u) {
  let size = textureDimensions(source);
  if (p.x < size.x && p.y < size.y) { target_[p.y * size.x + p.x] = textureLoad(source, p.xy, 0); }
}`;

const DEPTH_SHADER = `
@group(0) @binding(0) var source: texture_depth_multisampled_2d;
@group(0) @binding(1) var<storage, read_write> target_: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) p: vec3u) {
  let size = textureDimensions(source);
  if (p.x < size.x && p.y < size.y) {
    let n = textureNumSamples(source);
    for (var s = 0u; s < n; s++) { target_[(p.y * size.x + p.x) * n + s] = textureLoad(source, p.xy, s); }
  }
}`;

const SINGLE_DEPTH_SHADER = `
@group(0) @binding(0) var source: texture_depth_2d;
@group(0) @binding(1) var<storage, read_write> target_: array<f32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) p: vec3u) {
  let size = textureDimensions(source);
  if (p.x < size.x && p.y < size.y) { target_[p.y * size.x + p.x] = textureLoad(source, p.xy, 0); }
}`;

/** Call before createEngine on WebGPU: it watches the textures the engine creates. */
export function installTap(backend: 'webgpu' | 'webgl2'): Tap {
  return backend === 'webgpu' ? webgpuTap() : webglTap();
}

/** The canvas as it is in this task, before the browser presents it. */
function canvasPixels(canvas: HTMLCanvasElement): Uint8Array {
  const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true })!;
  copy.drawImage(canvas, 0, 0);
  return new Uint8Array(copy.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
}

interface Raw {
  final: Uint8Array;
  preResolve: Float32Array;
  engineDepth: Float32Array | null;
  engineSamples: Float32Array | null;
}

function tap(read: (player: Player, index: number) => Promise<Raw>, reference: (player: Player) => TruthPass, close: () => void): Tap {
  // An occlusion comparison alternates between two devices. Keep each player's reference geometry across frames.
  const passes = new Map<Player, { width: number; height: number; pass: TruthPass }>();
  return {
    async capture(player, index) {
      const raw = await read(player, index);
      // The reference is taken with the very matrices and jitter the engine drew with.
      const s = player.engine.stats;
      if (s.renderWidth !== player.width || s.renderHeight !== player.height) throw new Error('capture needs native raster scale');
      let truth = passes.get(player);
      if (!truth || truth.width !== player.width || truth.height !== player.height) {
        truth?.pass.destroy();
        truth = { width: player.width, height: player.height, pass: reference(player) };
        passes.set(player, truth);
      }
      const t = await truth.pass.render(player.camera.proj, player.camera.view, [s.taa.jitterX, s.taa.jitterY], player.camera.near);
      return { frame: index, width: player.width, height: player.height, ...raw, depth: t.depth, id: t.id };
    },
    close() { for (const truth of passes.values()) truth.pass.destroy(); passes.clear(); close(); },
  };
}

function webgpuTap(): Tap {
  // By device as well as label: two players, each on its own device, can be captured side by side.
  const textures = new Map<GPUDevice, Map<string, GPUTexture>>();
  const deviceOf = (player: Player): GPUDevice => (player.canvas.getContext('webgpu') as GPUCanvasContext).getConfiguration()!.device;
  const original = GPUDevice.prototype.createTexture;
  GPUDevice.prototype.createTexture = function (descriptor) {
    const texture = original.call(this, descriptor);
    if (descriptor.label === 'scene colour' || descriptor.label === 'depth') {
      let of = textures.get(this);
      if (!of) textures.set(this, of = new Map());
      // By size too: a view into a texture has targets of the same labels.
      of.set(`${descriptor.label} ${texture.width}x${texture.height}`, texture);
    }
    return texture;
  };
  const pipelines = new Map<GPUDevice, Map<string, GPUComputePipeline>>();

  async function read(player: Player, index: number): Promise<Raw> {
    player.draw(index);
    const final = canvasPixels(player.canvas);
    const device = deviceOf(player), { width, height } = player;
    const size = `${width}x${height}`, color = textures.get(device)?.get(`scene colour ${size}`), depth = textures.get(device)?.get(`depth ${size}`);
    if (!color || !depth) throw new Error('capture did not see the engine create its scene targets');
    const encoder = device.createCommandEncoder();
    const outputs: GPUBuffer[] = [];
    const run = (source: GPUTexture, code: string, bytes: number): GPUBuffer => {
      let of = pipelines.get(device);
      if (!of) pipelines.set(device, of = new Map());
      let pipeline = of.get(code);
      if (!pipeline) of.set(code, pipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }) } }));
      const out = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      outputs.push(out);
      const map = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: source.createView() }, { binding: 1, resource: { buffer: out } }],
      });
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      pass.end();
      encoder.copyBufferToBuffer(out, 0, map, 0, bytes);
      return map;
    };
    const colorMap = run(color, COLOR_SHADER, width * height * 16);
    const samples = depth.sampleCount;
    const depthMap = run(depth, samples === 1 ? SINGLE_DEPTH_SHADER : DEPTH_SHADER, width * height * samples * 4);
    device.queue.submit([encoder.finish()]);
    for (const out of outputs) out.destroy();
    await Promise.all([colorMap.mapAsync(GPUMapMode.READ), depthMap.mapAsync(GPUMapMode.READ)]);
    const preResolve = new Float32Array(colorMap.getMappedRange().slice(0));
    const engineSamples = new Float32Array(depthMap.getMappedRange().slice(0));
    colorMap.destroy(); depthMap.destroy();
    // Infinite reverse-Z perspective: depth = near / metres. Per pixel the nearest sample, the largest.
    const near = player.camera.near, engineDepth = new Float32Array(width * height);
    for (let i = 0; i < engineDepth.length; i++) {
      let z = 0;
      for (let k = 0; k < samples; k++) z = Math.max(z, engineSamples[i * samples + k]);
      engineDepth[i] = z > 0 ? near / z : 0;
    }
    return { final, preResolve, engineDepth, engineSamples };
  }

  const reference = (player: Player): TruthPass =>
    createGpuTruthPass(deviceOf(player), player.track, player.arrays, player.width, player.height);
  return tap(read, reference, () => { GPUDevice.prototype.createTexture = original; });
}

function webglTap(): Tap {
  const hooked = new WeakSet<WebGL2RenderingContext>();
  let armed: { pixels: Float32Array | null; drawn: WebGLFramebuffer | null; source: WebGLFramebuffer | null } | null = null;

  function hook(gl: WebGL2RenderingContext, width: number, height: number): void {
    const original = gl.blitFramebuffer.bind(gl);
    gl.blitFramebuffer = (...args: Parameters<WebGL2RenderingContext['blitFramebuffer']>) => {
      if (armed && args[8] & gl.COLOR_BUFFER_BIT) {
        const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        const source = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        // The second colour copy into the same target from elsewhere is the resolve written back over the scene
        // colour (the first is the multisample resolve): read what is there before it.
        if (draw !== null && draw === armed.drawn && source !== armed.source) {
          armed.pixels = new Float32Array(width * height * 4);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, draw);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, armed.pixels);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
        }
        armed.drawn = draw; armed.source = source;
      }
      original(...args);
    };
  }

  async function read(player: Player, index: number): Promise<Raw> {
    const gl = player.canvas.getContext('webgl2')!, { width, height } = player;
    if (!hooked.has(gl)) { hook(gl, width, height); hooked.add(gl); }
    armed = { pixels: null, drawn: null, source: null };
    player.draw(index);
    const pixels = armed.pixels;
    armed = null;
    if (!pixels) throw new Error('capture did not see the temporal resolve write the scene colour back');
    const final = canvasPixels(player.canvas);
    const preResolve = new Float32Array(pixels.length);
    for (let y = 0; y < height; y++) preResolve.set(pixels.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
    return { final, preResolve, engineDepth: null, engineSamples: null };
  }

  return tap(read, player => createTruthPass(player.track, player.arrays, player.width, player.height), () => {});
}
