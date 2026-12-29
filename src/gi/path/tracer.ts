/**
 * The progressive camera image of zorzajs/gi/gpu: per-pixel sums of path samples that restart when the camera or the
 * scene changes, a bounded number of paths per step, an optional denoised copy and a tone-mapped presentation.
 */
import { pathCameraWgsl, pathGuideWgsl, PATH_DENOISE_WGSL, PATH_PRESENT_WGSL } from '../../../shaders/path-camera.wgsl.ts';
import { fail } from '../../core/assert.ts';
import { release } from '../../gpu/resources.ts';
import { createBuffer } from '../../gpu/resources-webgpu.ts';
import { checkShader } from '../../gpu/pipeline-compile.ts';
import { TONEMAP_ACES, TONEMAP_AGX, TONEMAP_LINEAR, TONEMAP_NEUTRAL } from '../../render/material-layout.ts';
import { PathCameraStruct, PathFilterStruct, PathPresentStruct, PATH_WORKGROUP } from './camera-records.ts';
import {
  bindBuffers, computePipeline, PathTransport, storageLayout, type PathSceneDescription, type PathSceneSetters,
} from './transport.ts';

/** The fields of an engine Camera the tracer reads. A perspective camera without a safe area. */
export interface PathTracerCamera {
  readonly position: ArrayLike<number>;
  readonly target: ArrayLike<number>;
  readonly up?: ArrayLike<number>;
  /** Vertical field of view in radians. */
  readonly fovY: number;
  readonly projection?: string;
  readonly safeArea?: unknown;
}

export interface PathTracerOptions {
  /** Image size in pixels. */
  readonly width: number;
  readonly height: number;
  /** Surfaces a path reflects from after the first one, 0 (direct light and the sky seen from it) to 16. @default 3 */
  readonly bounces?: number;
  /** Upper bound on the paths one step traces, 64 to 4,194,304. @default 262144 */
  readonly pathsPerStep?: number;
  /** Two seeds give independent images. @default 1 */
  readonly seed?: number;
  /** The canvas format present() draws to. Without it, present() is refused. */
  readonly format?: GPUTextureFormat;
  /** Exposure of present(). @default 1 */
  readonly exposure?: number;
  /** Tone mapping of present(). @default 'neutral' */
  readonly toneMapping?: 'neutral' | 'aces' | 'agx' | 'none';
}

export interface PathImage {
  readonly width: number;
  readonly height: number;
  /** Mean linear radiance, RGB per pixel, rows from the top. */
  readonly radiance: Float32Array;
  /** Samples per pixel. */
  readonly samples: Uint32Array;
  /** Per pixel, how many of its samples left the scene at once. */
  readonly escaped: Uint32Array;
}

export interface PathTracer extends PathSceneSetters {
  readonly width: number;
  readonly height: number;
  /** Full samples every pixel has since the last restart. */
  readonly samples: number;
  /**
   * Traces up to pathsPerStep more paths of the view, submits them and returns `samples`. A camera that moved or a
   * scene that changed since the last step restarts the image first. To stop accumulating, stop calling it.
   */
  step(camera: PathTracerCamera): number;
  /** Discards the accumulated samples. The next step repeats the first one bit for bit. */
  reset(): void;
  /** Steps until every pixel has `samples` samples, at most one step ahead of the GPU. Rejects when `signal` aborts. */
  accumulate(camera: PathTracerCamera, samples: number, signal?: { throwIfAborted(): void }): Promise<void>;
  /** Draws the image, or its denoised copy, into `view`, a view of a `format` texture of the image's size. */
  present(view: GPUTextureView, options?: { readonly denoise?: boolean }): void;
  /** Reads the image back. */
  read(options?: { readonly denoise?: boolean }): Promise<PathImage>;
  destroy(): void;
}

const MODES: Readonly<Record<string, number>> = { neutral: TONEMAP_NEUTRAL, aces: TONEMAP_ACES, agx: TONEMAP_AGX, none: TONEMAP_LINEAR };
/** À-trous passes, at steps 1, 2, 4, 8 and 16. */
const FILTER_PASSES = 5;

function integer(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) fail(`createPathTracer: ${name} must be an integer from ${min} to ${max}`);
  return value;
}

export async function createTracerHost(device: GPUDevice, description: PathSceneDescription,
  options: PathTracerOptions): Promise<PathTracer> {
  const width = integer(options.width, 1, 8192, 'width'), height = integer(options.height, 1, 8192, 'height');
  const pixels = width * height;
  // The guides, 64 bytes a pixel, are the largest buffer: it has to be created and bound whole.
  const { maxStorageBufferBindingSize: binding, maxBufferSize } = device.limits;
  if (pixels * 64 > binding) fail(`createPathTracer: ${width} × ${height} pixels take ${pixels * 64} bytes, above the device's storage binding limit of ${binding}`);
  if (pixels * 64 > maxBufferSize) fail(`createPathTracer: ${width} × ${height} pixels take ${pixels * 64} bytes, above the device's buffer size limit of ${maxBufferSize}`);
  const settings = {
    bounces: integer(options.bounces ?? 3, 0, 16, 'bounces'),
    pathsPerStep: integer(options.pathsPerStep ?? 262144, 64, 4194304, 'pathsPerStep'),
    seed: integer(options.seed ?? 1, 0, 0xffffffff, 'seed'),
    exposure: options.exposure ?? 1,
    mode: MODES[options.toneMapping ?? 'neutral'],
  };
  if (!(settings.exposure >= 0 && settings.exposure < Infinity)) fail('createPathTracer: exposure must be finite and nonnegative');
  if (settings.mode === undefined) fail(`createPathTracer: unknown tone mapping '${options.toneMapping}'`);
  const transport = await PathTransport.create(device, description);
  try {
    const sumLayout = storageLayout(device, 'path.camera', ['uniform', 'storage']);
    const layouts = [transport.rays.bindGroupLayout, transport.layout, sumLayout];
    const filterLayout = storageLayout(device, 'path.filter', ['uniform', 'read-only-storage', 'read-only-storage', 'storage']);
    const [sample, guide, prepare, filter, resolve] = await Promise.all([
      computePipeline(device, 'path.camera', pathCameraWgsl(), layouts, 'samplePaths'),
      computePipeline(device, 'path.guides', pathGuideWgsl(), layouts, 'guides'),
      ...['prepare', 'filterStep', 'resolve'].map(entry =>
        computePipeline(device, `path.${entry}`, PATH_DENOISE_WGSL, [filterLayout], entry)),
    ]);
    const present = options.format === undefined ? null : await presentPipeline(device, options.format);
    return new TracerHost(transport, width, height, settings, { sample, guide, prepare, filter, resolve, present }, sumLayout, filterLayout);
  } catch (error) {
    transport.destroy();
    throw error;
  }
}

async function presentPipeline(device: GPUDevice, format: GPUTextureFormat): Promise<GPURenderPipeline> {
  const module = device.createShaderModule({ label: 'path.present', code: PATH_PRESENT_WGSL });
  await checkShader(module, 'path.present', PATH_PRESENT_WGSL);
  return device.createRenderPipelineAsync({
    label: 'path.present', layout: 'auto',
    vertex: { module, entryPoint: 'fullscreen' },
    fragment: { module, entryPoint: 'show', targets: [{ format }] },
  });
}

interface Pipelines {
  sample: GPUComputePipeline; guide: GPUComputePipeline; prepare: GPUComputePipeline;
  filter: GPUComputePipeline; resolve: GPUComputePipeline; present: GPURenderPipeline | null;
}
interface Settings { bounces: number; pathsPerStep: number; seed: number; exposure: number; mode: number }

class TracerHost implements PathTracer {
  readonly width: number;
  readonly height: number;
  readonly #transport: PathTransport;
  readonly #settings: Settings;
  readonly #pipelines: Pipelines;
  readonly #camera = new ArrayBuffer(PathCameraStruct.size);
  readonly #cameraFloats = new Float32Array(this.#camera);
  readonly #cameraWords = new Uint32Array(this.#camera);
  /** Position, target, up and vertical field of view of the samples in the image. */
  readonly #view = new Float64Array(10).fill(NaN);
  readonly #cameraBuffer: GPUBuffer;
  readonly #sums: GPUBuffer;
  readonly #guides: GPUBuffer;
  /** Two working buffers of the denoiser; the result ends in the second. */
  readonly #filtered: readonly GPUBuffer[];
  readonly #sumGroup: GPUBindGroup;
  readonly #guideGroup: GPUBindGroup;
  readonly #filterGroups: GPUBindGroup[] = [];
  readonly #presentGroups: GPUBindGroup[] = [];
  /** Pixel the next step starts at, and samples traced since the restart. */
  #first = 0;
  #traced = 0;
  #version = -1;
  #restart = true;
  #guidesStale = true;
  #destroyed = false;

  constructor(transport: PathTransport, width: number, height: number, settings: Settings, pipelines: Pipelines,
    sumLayout: GPUBindGroupLayout, filterLayout: GPUBindGroupLayout) {
    this.#transport = transport;
    this.width = width;
    this.height = height;
    this.#settings = settings;
    this.#pipelines = pipelines;
    const device = transport.device, mem = transport.memory, pixels = width * height;
    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    this.#cameraBuffer = createBuffer(device, mem, 'path.camera', PathCameraStruct.size, uniform);
    this.#sums = createBuffer(device, mem, 'path.sums', pixels * 32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    this.#guides = createBuffer(device, mem, 'path.guides', pixels * 64, GPUBufferUsage.STORAGE);
    this.#filtered = [0, 1].map(() => createBuffer(device, mem, 'path.filtered', pixels * 16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC));
    this.#sumGroup = bindBuffers(device, 'path.camera', sumLayout, [this.#cameraBuffer, this.#sums]);
    this.#guideGroup = bindBuffers(device, 'path.guides', sumLayout, [this.#cameraBuffer, this.#guides]);
    // prepare reads the sums into working buffer 0, the passes alternate from there, resolve writes the other one.
    const [a, b] = this.#filtered;
    const steps: [number, GPUBuffer, GPUBuffer][] = [[0, this.#sums, a]];
    for (let pass = 0; pass < FILTER_PASSES; pass++) steps.push([1 << pass, pass % 2 ? b : a, pass % 2 ? a : b]);
    steps.push([0, FILTER_PASSES % 2 ? b : a, FILTER_PASSES % 2 ? a : b]);
    for (const [step, source, target] of steps) {
      const parameters = createBuffer(device, mem, 'path.filter', PathFilterStruct.size, uniform);
      device.queue.writeBuffer(parameters, 0, new Uint32Array([width, height, step, 0]));
      this.#filterGroups.push(bindBuffers(device, 'path.filter', filterLayout, [parameters, this.#guides, source, target]));
    }
    if (pipelines.present !== null) {
      const layout = pipelines.present.getBindGroupLayout(0);
      for (const [image, stride] of [[this.#sums, 2], [this.#denoised(), 1]] as const) {
        const parameters = createBuffer(device, mem, 'path.present', PathPresentStruct.size, uniform);
        const data = new ArrayBuffer(PathPresentStruct.size);
        new Uint32Array(data).set([width, stride]);
        new Float32Array(data)[2] = settings.exposure;
        new Uint32Array(data)[3] = settings.mode;
        device.queue.writeBuffer(parameters, 0, data);
        this.#presentGroups.push(bindBuffers(device, 'path.present', layout, [parameters, image]));
      }
    }
  }

  /** resolve's target: the filter passes end in buffer 1 after an odd count, so resolve writes buffer 0, and the reverse. */
  #denoised(): GPUBuffer {
    return this.#filtered[FILTER_PASSES % 2 ? 0 : 1];
  }

  get samples(): number {
    return this.#restart ? 0 : Math.floor(this.#traced / (this.width * this.height));
  }

  reset(): void {
    this.#restart = true;
  }

  step(camera: PathTracerCamera): number {
    return this.#step(camera, 0xffffff);
  }

  /** One step that takes no pixel past `target` samples, up to the rounding of a run of pixels. */
  #step(camera: PathTracerCamera, target: number): number {
    this.#check();
    this.#look(camera);
    const transport = this.#transport, device = transport.device, pixels = this.width * this.height;
    if (transport.version !== this.#version) {
      this.#version = transport.version;
      this.#restart = true;
    }
    transport.flush();
    // Nothing to add: accumulate(camera, n) of an image that already has n samples.
    if (!this.#restart && Math.floor(this.#traced / pixels) >= target) return this.samples;
    const encoder = device.createCommandEncoder({ label: 'path.step' });
    if (this.#restart) {
      this.#restart = false;
      this.#guidesStale = true;
      this.#first = 0;
      this.#traced = 0;
      encoder.clearBuffer(this.#sums);
    }
    // Every pixel the same number of times where the budget covers the image, else the next run of pixels.
    const count = Math.min(this.#settings.pathsPerStep, pixels);
    const left = target - Math.floor(this.#traced / pixels);
    const samples = Math.min(256, Math.max(1, Math.floor(this.#settings.pathsPerStep / pixels)), Math.max(1, left));
    const words = this.#cameraWords;
    words[16] = this.#first;
    words[17] = count;
    words[18] = samples;
    device.queue.writeBuffer(this.#cameraBuffer, 0, this.#camera);
    this.#dispatch(encoder, this.#pipelines.sample, this.#sumGroup, count);
    device.queue.submit([encoder.finish()]);
    this.#first = (this.#first + count) % pixels;
    this.#traced += count * samples;
    return this.samples;
  }

  async accumulate(camera: PathTracerCamera, samples: number, signal?: { throwIfAborted(): void }): Promise<void> {
    if (!Number.isInteger(samples) || samples < 1 || samples > 0xffffff) fail('PathTracer.accumulate: samples must be an integer from 1 to 16,777,215');
    let done = 0;
    do {
      signal?.throwIfAborted();
      this.#check();
      done = this.#step(camera, samples);
      // Wait for this step before queueing the next, so an abort leaves at most one in flight.
      await this.#transport.device.queue.onSubmittedWorkDone();
    } while (done < samples);
  }

  present(view: GPUTextureView, options: { readonly denoise?: boolean } = {}): void {
    this.#check();
    const pipeline = this.#pipelines.present;
    if (pipeline === null) fail('PathTracer.present needs PathTracerOptions.format');
    const device = this.#transport.device, encoder = device.createCommandEncoder({ label: 'path.present' });
    const denoise = options.denoise === true && !this.#restart;
    if (denoise) this.#denoise(encoder);
    const pass = encoder.beginRenderPass({
      label: 'path.present', colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.#presentGroups[denoise ? 1 : 0]);
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  async read(options: { readonly denoise?: boolean } = {}): Promise<PathImage> {
    this.#check();
    const device = this.#transport.device, pixels = this.width * this.height, denoise = options.denoise === true;
    if (this.#restart) fail('PathTracer.read: no samples yet; call step first');
    const sumBytes = pixels * 32, size = sumBytes + (denoise ? pixels * 16 : 0);
    const mem = this.#transport.memory;
    const staging = createBuffer(device, mem, 'path.read', size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const encoder = device.createCommandEncoder({ label: 'path.read' });
    if (denoise) this.#denoise(encoder);
    encoder.copyBufferToBuffer(this.#sums, 0, staging, 0, sumBytes);
    if (denoise) encoder.copyBufferToBuffer(this.#denoised(), 0, staging, sumBytes, pixels * 16);
    device.queue.submit([encoder.finish()]);
    try {
      await staging.mapAsync(GPUMapMode.READ);
      const data = new Float32Array(staging.getMappedRange());
      const image = {
        width: this.width, height: this.height, radiance: new Float32Array(pixels * 3),
        samples: new Uint32Array(pixels), escaped: new Uint32Array(pixels),
      };
      for (let p = 0; p < pixels; p++) {
        const n = data[p * 8 + 3];
        image.samples[p] = n;
        image.escaped[p] = data[p * 8 + 5];
        for (let c = 0; c < 3; c++) {
          image.radiance[p * 3 + c] = denoise ? data[pixels * 8 + p * 4 + c] : n > 0 ? data[p * 8 + c] / n : 0;
        }
      }
      return image;
    } finally {
      release(mem, staging);
    }
  }

  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void {
    this.#check();
    this.#transport.setMeshTransform(index, position, rotation);
  }

  setLight(index: number, light: Parameters<PathTracer['setLight']>[1]): void {
    this.#check();
    this.#transport.setLight(index, light);
  }

  setSky(radiance: ArrayLike<number>): void {
    this.#check();
    this.#transport.setSky(radiance);
  }

  setMeshEmission(index: number, emission: ArrayLike<number>): void {
    this.#check();
    this.#transport.setMeshEmission(index, emission);
  }

  readonly destroy = (): void => {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#transport.destroy();
  };

  /** Writes the camera's basis into the uniform, and restarts the image when the view differs from the last step's. */
  #look(camera: PathTracerCamera): void {
    if (camera.projection !== undefined && camera.projection !== 'perspective') fail('PathTracer: the camera must be a perspective camera');
    if (camera.safeArea !== undefined) fail('PathTracer: a camera safe area is not supported');
    const p = camera.position, t = camera.target, u = camera.up, view = this.#view, fovY = camera.fovY;
    const ux = u ? u[0] : 0, uy = u ? u[1] : 1, uz = u ? u[2] : 0;
    if (view[0] === p[0] && view[1] === p[1] && view[2] === p[2] && view[3] === t[0] && view[4] === t[1] && view[5] === t[2]
      && view[6] === ux && view[7] === uy && view[8] === uz && view[9] === fovY) return;
    let fx = t[0] - p[0], fy = t[1] - p[1], fz = t[2] - p[2];
    const forward = Math.sqrt(fx * fx + fy * fy + fz * fz);
    fx /= forward; fy /= forward; fz /= forward;
    let rx = fy * uz - fz * uy, ry = fz * ux - fx * uz, rz = fx * uy - fy * ux;
    const right = Math.sqrt(rx * rx + ry * ry + rz * rz);
    rx /= right; ry /= right; rz /= right;
    if (!(forward > 0 && right > 0 && fovY > 0 && fovY < Math.PI && Math.abs(p[0] + p[1] + p[2]) < 3e38)) {
      fail('PathTracer: the camera needs distinct position and target, an up vector across the view and fovY in (0, π)');
    }
    const tangent = Math.tan(fovY / 2), across = tangent * this.width / this.height;
    const floats = this.#cameraFloats, words = this.#cameraWords;
    floats[0] = p[0]; floats[1] = p[1]; floats[2] = p[2];
    words[3] = this.#settings.bounces + 1;
    floats[4] = rx * across; floats[5] = ry * across; floats[6] = rz * across;
    words[7] = this.width;
    floats[8] = (ry * fz - rz * fy) * tangent; floats[9] = (rz * fx - rx * fz) * tangent; floats[10] = (rx * fy - ry * fx) * tangent;
    words[11] = this.height;
    floats[12] = fx; floats[13] = fy; floats[14] = fz;
    words[15] = this.#settings.seed;
    view[0] = p[0]; view[1] = p[1]; view[2] = p[2]; view[3] = t[0]; view[4] = t[1]; view[5] = t[2];
    view[6] = ux; view[7] = uy; view[8] = uz; view[9] = fovY;
    this.#restart = true;
  }

  #denoise(encoder: GPUCommandEncoder): void {
    const pixels = this.width * this.height, pipelines = this.#pipelines;
    if (this.#guidesStale) {
      this.#guidesStale = false;
      this.#dispatch(encoder, pipelines.guide, this.#guideGroup, pixels);
    }
    this.#filterGroups.forEach((group, i) => {
      const pass = encoder.beginComputePass({ label: 'path.denoise' });
      pass.setPipeline(i === 0 ? pipelines.prepare : i === this.#filterGroups.length - 1 ? pipelines.resolve : pipelines.filter);
      pass.setBindGroup(0, group);
      this.#groups(pass, pixels);
      pass.end();
    });
  }

  #dispatch(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, group: GPUBindGroup, count: number): void {
    const pass = encoder.beginComputePass({ label: 'path.trace' });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.#transport.rays.bindGroup);
    pass.setBindGroup(1, this.#transport.bindGroup);
    pass.setBindGroup(2, group);
    this.#groups(pass, count);
    pass.end();
  }

  /**
   * One workgroup per 64 items, in rows where they pass the limit of one dimension: a large image and the largest
   * pathsPerStep both can. The kernels count along a row and then down (path-camera.wgsl.ts indexOf).
   */
  #groups(pass: GPUComputePassEncoder, items: number): void {
    const groups = Math.ceil(items / PATH_WORKGROUP);
    const row = Math.min(groups, this.#transport.device.limits.maxComputeWorkgroupsPerDimension);
    pass.dispatchWorkgroups(row, Math.ceil(groups / row));
  }

  #check(): void {
    if (this.#destroyed) fail('PathTracer was destroyed');
  }
}
