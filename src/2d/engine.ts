import { fail } from '../core/assert.ts';
import { MAX_HANDLE_SLOTS } from '../core/handle.ts';
import { createGpu, destroyGpu, srgbCanvasView, withErrorScope, type GpuOptions } from '../gpu/gpu.ts';
import { createPipelineCache, freeze } from '../gpu/pipeline-cache.ts';
import { createBuffer, createMemory, createTexture, releaseScope, releaseTexture } from '../gpu/resources.ts';
import { afterSubmitTimer, createGpuTimer, resolveTimer } from '../gpu/timestamps.ts';
import { Camera2D, finite32, screenOffset, type CameraOptions2D, type Point2D } from './camera.ts';
import { createQuadPipeline, QUAD_BYTES } from './quad.ts';
import { DrawScene, validColor, type Pixels2D, type Scene2D, type SceneOptions2D, type Texture2D,
  type Region2D, type TextureOptions2D, type TextureRecord } from './scene.ts';

export interface EngineOptions2D {
  powerPreference?: GpuOptions['powerPreference'];
  onError?: GpuOptions['onError'];
  /** Sample GPU color-pass time if the adapter supports timestamp queries. */
  timestamps?: boolean;
}

export interface PixelLayout2D {
  /** Byte offset relative to the supplied typed array. Defaults to zero. */
  offset?: number;
  /** Stride in bytes. Defaults to four bytes per pixel across the region. */
  bytesPerRow?: number;
}

export interface Stats2D {
  readonly frame: number;
  readonly drawCalls: number;
  readonly visibleItems: number;
  readonly textureUploadBytes: number;
  readonly instanceUploadBytes: number;
  readonly cpuMs: number;
  readonly gpuPassMs: number | null;
  readonly gpuSamples: number;
  readonly gpuSampleFrame: number;
  readonly bufferBytes: number;
  readonly textureBytes: number;
  readonly lateCompiles: number;
  readonly gpuErrors: number;
  readonly fallbackAdapter: boolean;
}

export interface Engine2D {
  readonly stats: Stats2D;
  readonly lost: boolean;
  createScene(options?: SceneOptions2D): Scene2D;
  createCamera(options?: CameraOptions2D): Camera2D;
  createTexture(options: TextureOptions2D): Texture2D;
  /** Replaces every pixel in the texture. The caller can reuse data after this call. */
  writeTexture(texture: Texture2D, data: Pixels2D): void;
  /** Updates a rectangle from tightly packed pixels or an explicitly strided source. */
  writeTextureRegion(texture: Texture2D, region: Region2D, data: Pixels2D, layout?: PixelLayout2D): void;
  destroyTexture(texture: Texture2D): void;
  /** Sets the logical viewport and the physical canvas size. CSS layout is set by the caller. */
  resize(cssWidth: number, cssHeight: number, dpr?: number): void;
  screenToWorld(camera: Camera2D, x: number, y: number, out: Point2D): Point2D;
  worldToScreen(camera: Camera2D, x: number, y: number, out: Point2D): Point2D;
  render(scene: Scene2D, camera: Camera2D): void;
  destroy(): void;
}

function checkPixels(data: Pixels2D, width: number, height: number): void {
  if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray) || data.byteLength !== width * height * 4) {
    fail('2D texture: expected tightly packed RGBA8 pixels for the full texture');
  }
}

function checkPixelRegion(
  texture: Texture2D, x: number, y: number, width: number, height: number, data: Pixels2D, stride: number, offset: number,
): void {
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height) ||
    x < 0 || y < 0 || width < 1 || height < 1 || x + width > texture.width || y + height > texture.height) {
    fail('2D texture: upload region lies outside the texture');
  }
  const row = width * 4;
  if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray) || !Number.isSafeInteger(offset) || offset < 0 ||
    !Number.isInteger(stride) || stride < row || stride > 0xffffffff ||
    offset + stride * (height - 1) + row > data.byteLength) {
    fail('2D texture: RGBA8 upload region exceeds its source layout');
  }
}

export async function createEngine2D(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions2D = {}): Promise<Engine2D> {
  const gpu = await createGpu(canvas, options, true);
  const { device, context } = gpu, queue = device.queue;
  const format = srgbCanvasView(gpu.format), mem = createMemory();
  const limit = device.limits.maxTextureDimension2D;
  const cache = createPipelineCache(device);
  const scenes = new Set<DrawScene>();
  const textures = new Map<Texture2D, TextureRecord>();
  const projection = new Float32Array(4);
  const viewDesc: GPUTextureViewDescriptor = { format };
  const attachment: GPURenderPassColorAttachment = { view: null!, loadOp: 'clear', storeOp: 'store' };
  const passDesc: GPURenderPassDescriptor = { label: '2d frame', colorAttachments: [attachment] };
  const commands: GPUCommandBuffer[] = [null!];
  const last = { frame: 0, drawCalls: 0, visibleItems: 0, textureUploadBytes: 0, instanceUploadBytes: 0, cpuMs: 0 };
  let textureUploadBytes = 0, destroyed = false;
  let cssWidth = canvas.width, cssHeight = canvas.height;

  function checkOpen(): void {
    if (destroyed) fail('2D engine was destroyed');
    if (gpu.lost) fail('2D engine lost its GPU device');
  }

  function onDestroy(scene: DrawScene): void { scenes.delete(scene); }

  try {
    const { pipeline, frameLayout, textureLayout } = await withErrorScope(device, '2D pipeline', () => createQuadPipeline(cache, format));
    const timer = options.timestamps && gpu.caps.timestampQuery ? createGpuTimer(device, mem, true, 1) : null;
    if (timer) passDesc.timestampWrites = timer.writes[0];
    const uniform = createBuffer(device, mem, '2d camera', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const sampler = device.createSampler({ label: '2d nearest' });
    const frameGroup = device.createBindGroup({
      layout: frameLayout, entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: sampler }],
    });

    function makeTexture(width: number, height: number): TextureRecord {
      const extent = { width, height }, origin = { x: 0, y: 0 };
      const texture = createTexture(device, mem, {
        size: extent, format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      try {
        const group = device.createBindGroup({ layout: textureLayout, entries: [{ binding: 0, resource: texture.createView() }] });
        return { width, height, texture, group, extent, origin, target: { texture, origin }, layout: { bytesPerRow: width * 4 }, users: 0 };
      } catch (error) {
        releaseTexture(mem, texture);
        throw error;
      }
    }

    function write(
      record: TextureRecord, data: Pixels2D, x = 0, y = 0, width = record.width, height = record.height, stride = width * 4, offset = 0,
    ): void {
      record.origin.x = x; record.origin.y = y;
      record.extent.width = width; record.extent.height = height;
      record.layout.bytesPerRow = stride; record.layout.offset = offset;
      queue.writeTexture(record.target, data as Pixels2D & ArrayBufferView<ArrayBuffer>, record.layout, record.extent);
      textureUploadBytes += width * height * 4;
    }

    function owned(texture: Texture2D): TextureRecord {
      const record = textures.get(texture);
      if (!record) fail('2D texture is destroyed or belongs to another engine');
      return record;
    }

    const white = makeTexture(1, 1);
    write(white, new Uint8Array([255, 255, 255, 255]));
    textureUploadBytes = 0;
    freeze(cache);

    return {
      stats: {
        get frame() { return last.frame; },
        get drawCalls() { return last.drawCalls; },
        get visibleItems() { return last.visibleItems; },
        get textureUploadBytes() { return last.textureUploadBytes; },
        get instanceUploadBytes() { return last.instanceUploadBytes; },
        get cpuMs() { return last.cpuMs; },
        get gpuPassMs() { return timer?.samples ? timer.spanMs : null; },
        get gpuSamples() { return timer?.samples ?? 0; },
        get gpuSampleFrame() { return timer?.sampleTag ?? 0; },
        get bufferBytes() { return mem.bufferBytes; },
        get textureBytes() { return mem.textureBytes; },
        get lateCompiles() { return cache.lateCreations; },
        get gpuErrors() { return gpu.errorCount; },
        get fallbackAdapter() { return gpu.caps.isFallbackAdapter; },
      },
      get lost() { return gpu.lost; },
      createCamera(cameraOptions) {
        checkOpen();
        return new Camera2D(cameraOptions);
      },
      createScene({ spriteCapacity = 1024, lineCapacity = 128, clearColor = [0, 0, 0] } = {}) {
        checkOpen();
        const capacity = spriteCapacity + lineCapacity;
        if (!Number.isInteger(spriteCapacity) || !Number.isInteger(lineCapacity) || spriteCapacity < 0 ||
          lineCapacity < 0 || capacity < 1 || capacity > MAX_HANDLE_SLOTS || capacity * QUAD_BYTES > device.limits.maxBufferSize) {
          fail('2D scene: invalid sprite or line capacity');
        }
        const [r, g, b] = clearColor;
        if (!validColor(r, g, b, 1)) fail('2D clear color: expected RGB components in [0, 1]');
        const sceneMem = createMemory(mem);
        try {
          const buffer = createBuffer(device, sceneMem, '2d instances', capacity * QUAD_BYTES, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
          const scene = new DrawScene(sceneMem, buffer, { r, g, b, a: 1 }, spriteCapacity, lineCapacity, textures, white, onDestroy);
          scenes.add(scene);
          return scene;
        } catch (error) {
          releaseScope(sceneMem);
          throw error;
        }
      },
      createTexture({ width, height, data }) {
        checkOpen();
        if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > limit || height > limit) {
          fail('2D texture: dimensions lie outside the GPU limits');
        }
        if (data !== undefined) checkPixels(data, width, height);
        const record = makeTexture(width, height);
        try {
          if (data !== undefined) write(record, data);
          const handle = Object.freeze({ width, height });
          textures.set(handle, record);
          return handle;
        } catch (error) {
          releaseTexture(mem, record.texture);
          throw error;
        }
      },
      writeTexture(texture, data) {
        checkOpen();
        const record = owned(texture);
        checkPixels(data, record.width, record.height);
        write(record, data);
      },
      writeTextureRegion(texture, { x, y, width, height }, data, layout) {
        checkOpen();
        const record = owned(texture), stride = layout?.bytesPerRow ?? width * 4, offset = layout?.offset ?? 0;
        checkPixelRegion(record, x, y, width, height, data, stride, offset);
        write(record, data, x, y, width, height, stride, offset);
      },
      destroyTexture(texture) {
        checkOpen();
        const record = owned(texture);
        if (record.users > 0) fail('2D texture is still referenced by a scene item');
        textures.delete(texture);
        releaseTexture(mem, record.texture);
      },
      resize(width, height, dpr = 1) {
        checkOpen();
        const w = Math.round(width * dpr), h = Math.round(height * dpr);
        if (!finite32(width) || !finite32(height) || width < 0 || height < 0 ||
          !Number.isFinite(dpr) || dpr <= 0 || w > limit || h > limit) {
          fail('2D resize: invalid viewport size or device pixel ratio');
        }
        cssWidth = width; cssHeight = height;
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
      },
      screenToWorld(camera, x, y, out) {
        checkOpen();
        const zoom = camera.zoom;
        out.x = (x - screenOffset(camera.x, zoom, cssWidth, canvas.width, camera.pixelSnap)) / zoom;
        out.y = (y - screenOffset(camera.y, zoom, cssHeight, canvas.height, camera.pixelSnap)) / zoom;
        return out;
      },
      worldToScreen(camera, x, y, out) {
        checkOpen();
        const zoom = camera.zoom;
        out.x = x * zoom + screenOffset(camera.x, zoom, cssWidth, canvas.width, camera.pixelSnap);
        out.y = y * zoom + screenOffset(camera.y, zoom, cssHeight, canvas.height, camera.pixelSnap);
        return out;
      },
      render(scene, camera) {
        checkOpen();
        if (!(scene instanceof DrawScene) || !scenes.has(scene)) fail('2D scene is destroyed or belongs to another engine');
        if (canvas.width === 0 || canvas.height === 0) return;
        const started = performance.now(), zoom = camera.zoom;
        const x = screenOffset(camera.x, zoom, cssWidth, canvas.width, camera.pixelSnap);
        const y = screenOffset(camera.y, zoom, cssHeight, canvas.height, camera.pixelSnap);
        projection[0] = 2 * zoom / cssWidth; projection[1] = -2 * zoom / cssHeight;
        projection[2] = 2 * x / cssWidth - 1; projection[3] = 1 - 2 * y / cssHeight;
        queue.writeBuffer(uniform, 0, projection);
        const changed = scene.prepare(-x / zoom, -y / zoom, (cssWidth - x) / zoom, (cssHeight - y) / zoom);
        const upload = changed ? scene.visible * QUAD_BYTES : 0;
        if (upload > 0) queue.writeBuffer(scene.buffer, 0, scene.upload.buffer, 0, upload);
        const encoder = device.createCommandEncoder();
        attachment.view = context.getCurrentTexture().createView(viewDesc);
        attachment.clearValue = scene.clear;
        const pass = encoder.beginRenderPass(passDesc);
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, frameGroup);
        pass.setVertexBuffer(0, scene.buffer);
        for (let i = 0; i < scene.batchCount; i++) {
          const start = scene.batchStart[i];
          const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
          pass.setBindGroup(1, scene.batchGroup[i]!);
          pass.draw(6, end - start, 0, start);
        }
        pass.end();
        if (timer) {
          timer.frameTag = last.frame + 1;
          resolveTimer(timer, encoder);
        }
        commands[0] = encoder.finish();
        queue.submit(commands);
        if (timer) afterSubmitTimer(timer);
        commands[0] = null!;
        attachment.view = null!;
        last.frame++;
        last.cpuMs = performance.now() - started;
        last.drawCalls = scene.batchCount;
        last.visibleItems = scene.visible;
        last.instanceUploadBytes = upload;
        last.textureUploadBytes = textureUploadBytes;
        textureUploadBytes = 0;
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        if (timer) timer.released = true;
        for (const scene of scenes) scene.destroy();
        textures.clear();
        releaseScope(mem);
        destroyGpu(gpu);
      },
    };
  } catch (error) {
    releaseScope(mem);
    destroyGpu(gpu);
    throw error;
  }
}
