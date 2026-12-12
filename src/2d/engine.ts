import { fail } from '../core/assert.ts';
import { MAX_HANDLE_SLOTS } from '../core/handle.ts';
import { openBackend, type Backend, type BackendFailure, type BackendPreference } from '../gpu/backend.ts';
import { destroyGl } from '../gpu/gl.ts';
import type { GpuOptions } from '../gpu/gpu.ts';
import { createMemory, releaseScope } from '../gpu/resources.ts';
import { Camera2D, checkBounds, finite32, placeCameraOrigin, screenOffset,
  type CameraBounds2D, type CameraFitOptions2D, type CameraOptions2D, type Point2D } from './camera.ts';
import {
  checkTexturePixelLayout, checkTexturePixels, textureFormatInfo, textureFormats2D, type TextureFormat2D,
} from './texture-formats.ts';
import type { SceneHooks2D, SpriteHookDesc2D } from './sprite-hook-record.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
import { bloomConfig, checkBloomControls, type BloomMode2D, type BloomOptions2D } from './bloom-options.ts';
import { buildChunkedSurface, type ChunkedSurface2D, type ChunkedSurfaceOptions2D } from './chunked-surface.ts';
import { blendCode, SHAPE_BYTES, ShapeBatch } from './shapes.ts';
import { colorMapSamples, MAP_FLOAT, MAP_UINT } from './color-map.ts';
import { DrawScene, QUAD_BYTES, validColor, type Pixels2D, type Scene2D, type SceneOptions2D, type Texture2D,
  type Region2D, type TextureOptions2D, type TextureRecord } from './scene.ts';

export interface EngineOptions2D {
  /**
   * 'auto' (the default) starts WebGPU, a software adapter included, and falls back to WebGL 2 when WebGPU
   * cannot start before the canvas is bound. 'webgpu' and 'webgl2' start that backend or throw why not.
   */
  backend?: BackendPreference;
  powerPreference?: GpuOptions['powerPreference'];
  onError?: GpuOptions['onError'];
  /** Sample GPU render-pass time where timestamp queries are available. */
  timestamps?: boolean;
  /** Opt into a compiled bloom chain. The default engine has no bloom. */
  bloom?: BloomOptions2D;
  /** Portable sprite hook declarations, compiled at engine creation. */
  spriteHooks?: readonly SpriteHookDesc2D[];
  /** Opt into render targets and capture, whose pipelines then compile at engine creation. */
  renderTargets?: boolean;
}

export interface PixelLayout2D {
  /** Byte offset relative to the supplied typed array. Defaults to zero. */
  offset?: number;
  /** Stride in bytes. Defaults to four bytes per pixel across the region. */
  bytesPerRow?: number;
}

export interface CaptureOptions2D {
  width: number;
  height: number;
  /** Optional output storage with room for width × height × 4 bytes. */
  out?: Uint8Array;
}

export interface Stats2D {
  readonly frame: number;
  readonly drawCalls: number;
  readonly passCount: number;
  readonly visibleItems: number;
  readonly droppedShapes: number;
  readonly textureUploadBytes: number;
  readonly instanceUploadBytes: number;
  readonly cpuMs: number;
  readonly gpuPassMs: number | null;
  readonly gpuSamples: number;
  readonly gpuSampleFrame: number;
  readonly bufferBytes: number;
  readonly textureBytes: number;
  /** Render-target memory, including the WebGL 2 presentation target and any retained capture target. */
  readonly targetBytes: number;
  readonly lateCompiles: number;
  readonly gpuErrors: number;
  /** A software WebGPU adapter or WebGL 2 renderer: the game runs, slowly. */
  readonly fallbackAdapter: boolean;
}

export interface Engine2D {
  /** The backend this engine started. */
  readonly backend: Backend;
  /** Bloom path prepared at creation. */
  readonly bloomMode: BloomMode2D;
  setBloom(strength: number, radius?: number): void;
  /** The backends 'auto' passed over, with the stage that failed; empty when the first choice started. */
  readonly skippedBackends: readonly BackendFailure[];
  readonly stats: Stats2D;
  /** Core colour and linear data formats supported by the selected backend. */
  readonly textureFormats: Readonly<Record<TextureFormat2D, boolean>>;
  readonly lost: boolean;
  createScene(options?: SceneOptions2D): Scene2D;
  createChunkedSurface(scene: Scene2D, options: ChunkedSurfaceOptions2D): ChunkedSurface2D;
  createCamera(options?: CameraOptions2D): Camera2D;
  createTexture(options: TextureOptions2D): Texture2D;
  /** Creates an offscreen render target that can be sampled by sprites. */
  createRenderTarget(width: number, height: number): Texture2D;
  /** Replaces the backing of an existing target. Sprites retain their normalized texture coordinates. */
  resizeRenderTarget(target: Texture2D, width: number, height: number): void;
  /** Replaces every pixel in the texture. The caller can reuse data after this call. */
  writeTexture(texture: Texture2D, data: Pixels2D): void;
  /** Updates a rectangle from tightly packed pixels or an explicitly strided source. */
  writeTextureRegion(texture: Texture2D, region: Region2D, data: Pixels2D, layout?: PixelLayout2D): void;
  destroyTexture(texture: Texture2D): void;
  /** Sets the logical viewport and the physical canvas size. CSS layout is set by the caller. */
  resize(cssWidth: number, cssHeight: number, dpr?: number): void;
  /** Centers a world rectangle and scales it to fit the current viewport. */
  fitCamera(camera: Camera2D, bounds: CameraBounds2D, options?: CameraFitOptions2D): void;
  /** Keeps the viewport inside the world, centering axes smaller than the view. */
  clampCamera(camera: Camera2D, bounds: CameraBounds2D): void;
  /** Sets an absolute zoom (CSS pixels per world unit), holding the world point at a CSS pixel. */
  zoomCameraAt(camera: Camera2D, x: number, y: number, zoom: number): void;
  screenToWorld(camera: Camera2D, x: number, y: number, out: Point2D): Point2D;
  worldToScreen(camera: Camera2D, x: number, y: number, out: Point2D): Point2D;
  /** Draws to the canvas or a target. A target's dimensions define its viewport. */
  render(scene: Scene2D, camera: Camera2D, target?: Texture2D): void;
  /** Rerenders the current logical view and asynchronously returns top-row-first sRGB RGBA8 bytes. */
  capture(scene: Scene2D, camera: Camera2D, options: CaptureOptions2D): Promise<Uint8Array>;
  destroy(): void;
}

function checkPixelRegion(texture: Texture2D, x: number, y: number, width: number, height: number): void {
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height) ||
    x < 0 || y < 0 || width < 1 || height < 1 || x + width > texture.width || y + height > texture.height) {
    fail('2D texture: upload region lies outside the texture');
  }
}

export async function createEngine2D(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions2D = {}): Promise<Engine2D> {
  const declarations = options.spriteHooks;
  const hookChecks = declarations === undefined || (Array.isArray(declarations) && declarations.length === 0)
    ? undefined : await import('./sprite-hooks.ts');
  const definitions = hookChecks?.checkSpriteHooks(declarations!);
  const hooks = definitions && hookChecks!.sceneHooks(definitions);
  const renderTargets = options.renderTargets ?? false;
  if (typeof renderTargets !== 'boolean') fail('2D engine: renderTargets must be a boolean');
  const rendererOptions: RendererOptions2D = {
    timestamps: options.timestamps, spriteHookDefinitions: definitions, renderTargets,
    bloom: options.bloom === undefined ? undefined : bloomConfig(options.bloom),
  };
  const opened = await openBackend(canvas, 'createEngine2D', {
    backend: options.backend, powerPreference: options.powerPreference, onError: options.onError, srgbView: true,
    glAttributes: { alpha: false, depth: false, stencil: false, antialias: false, premultipliedAlpha: true, preserveDrawingBuffer: false },
  });
  // Only the selected renderer is loaded.
  try {
    if (opened.gpu) {
      return engineOn(canvas, await (await import('./webgpu.ts')).createWebGPURenderer2D(opened.gpu, rendererOptions), opened.skipped,
        renderTargets, hooks);
    }
    return engineOn(canvas, await (await import('./webgl2.ts')).createWebGL2Renderer2D(opened.gl, rendererOptions), opened.skipped,
      renderTargets, hooks);
  } catch (error) {
    // gpu.ts is loaded: it started the device.
    if (opened.gpu) (await import('../gpu/gpu.ts')).destroyGpu(opened.gpu);
    else destroyGl(opened.gl);
    throw error;
  }
}

/**
 * One bit per blend mode for plain quads, float maps, uint maps (with or without emission), and shapes.
 * All registered hooks follow the plain quad declaration, so they share its bits.
 */
function variantKeys(blends: number, emission: boolean, shapeBlends: number, maps: number): number {
  const quads = blends << (emission ? 3 : 0);
  return quads | (maps & MAP_FLOAT ? quads << 6 : 0) | (maps & MAP_UINT ? quads << 12 : 0) | shapeBlends << 18;
}

function engineOn<R extends TextureRecord, B>(
  canvas: HTMLCanvasElement | OffscreenCanvas, renderer: Renderer2D<R, B>, skipped: readonly BackendFailure[],
  renderTargets: boolean, hooks?: SceneHooks2D,
): Engine2D {
  const mem = renderer.mem, limit = renderer.maxTextureSize, canvasLimit = renderer.maxCanvasSize;
  const scenes = new Set<DrawScene<R, B>>();
  const textures = new Map<Texture2D, R>();
  const projection = new Float32Array(4);
  const last = { frame: 0, drawCalls: 0, passCount: 0, visibleItems: 0, droppedShapes: 0, textureUploadBytes: 0, instanceUploadBytes: 0, cpuMs: 0 };
  let textureUploadBytes = 0, destroyed = false;
  let cssWidth = canvas.width, cssHeight = canvas.height;
  let idleCapture: R | undefined;
  // The variants that engine creation compiled (alpha quads; each hook's alpha quads) or a scene declared, and the
  // readiness of scenes whose declarations are still compiling, by the keys each declared first.
  let declared = 1;
  const declaring = new Map<Promise<void>, number>();

  function checkOpen(): void {
    if (destroyed) fail('2D engine was destroyed');
    if (renderer.lost) fail(`2D engine lost its ${renderer.lostWhat}`);
  }

  // Three doubles (origin x, origin y, zoom) shared with the camera without boxing them across calls.
  const place = new Float64Array(3);

  function offsets(camera: Camera2D): Float64Array {
    return screenOffset(camera, cssWidth, cssHeight, canvas.width, canvas.height);
  }

  function constrainCamera(camera: Camera2D, bounds: CameraBounds2D, options: CameraFitOptions2D | undefined, fit: boolean): void {
    checkOpen();
    checkBounds(bounds);
    let zoom = camera.zoom;
    const padding = options?.padding ?? 0;
    const mode = options?.mode ?? 'contain';
    const pixelsX = canvas.width, pixelsY = canvas.height, snap = camera.pixelSnap;
    if (fit) {
      if (!(padding >= 0) || 2 * padding >= cssWidth || 2 * padding >= cssHeight ||
        (mode !== 'contain' && mode !== 'cover')) {
        fail('2D camera: fit needs a positive viewport after padding and a valid fit mode');
      }
      const scaleX = (cssWidth - 2 * padding) / bounds.width;
      const scaleY = (cssHeight - 2 * padding) / bounds.height;
      zoom = mode === 'cover' ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
      if (options?.integerZoom && pixelsX > 0 && pixelsY > 0) {
        const ratio = Math.min(pixelsX / cssWidth, pixelsY / cssHeight);
        const integer = Math.floor(zoom * ratio);
        if (integer >= 1) zoom = integer / ratio;
      }
    }
    const bx = bounds.x, by = bounds.y, right = bx + bounds.width, bottom = by + bounds.height;
    const origin = fit ? place : offsets(camera);
    const v = place;
    for (let axis = 0; axis < 2; axis++) {
      const css = axis ? cssHeight : cssWidth, pixels = axis ? pixelsY : pixelsX;
      const near = padding - (axis ? by : bx) * zoom;
      const far = css - padding - (axis ? bottom : right) * zoom;
      if (!fit && near <= far) {
        v[axis] = (near + far) * 0.5;
        continue;
      }
      const low = Math.min(near, far), high = Math.max(near, far);
      const offset = fit ? (near + far) * 0.5 : origin[axis];
      if (!fit && offset >= low && offset <= high) {
        v[axis] = offset;
        continue;
      }
      if (snap && css > 0 && pixels > 0) {
        const ratio = pixels / css;
        const min = Math.ceil(low * ratio), max = Math.floor(high * ratio);
        if (min <= max) {
          v[axis] = Math.max(min, Math.min(max, Math.round(offset * ratio))) / ratio;
          continue;
        }
      }
      v[axis] = Math.max(low, Math.min(high, offset));
    }
    v[2] = zoom;
    placeCameraOrigin(camera, v, cssWidth, cssHeight, pixelsX, pixelsY);
  }

  function mapPoint(camera: Camera2D, x: number, y: number, out: Point2D, inverse: boolean): Point2D {
    checkOpen();
    const zoom = camera.zoom, origin = offsets(camera), ox = origin[0], oy = origin[1];
    out.x = inverse ? (x - ox) / zoom : x * zoom + ox;
    out.y = inverse ? (y - oy) / zoom : y * zoom + oy;
    return out;
  }

  function checkTargets(): void {
    // On both backends, so a game that runs on one runs on the other: only WebGPU compiles target pipelines.
    if (!renderTargets) fail('2D render targets and capture were not declared at engine creation');
  }

  function onDestroy(scene: DrawScene<R, B>): void { scenes.delete(scene); }

  function write(
    record: R, data: Pixels2D, x = 0, y = 0, width = record.width, height = record.height,
    bytesPerTexel = 4, stride = width * bytesPerTexel, offset = 0,
  ): void {
    renderer.writeTexture(record, data, x, y, width, height, stride, offset);
    textureUploadBytes += width * height * bytesPerTexel;
  }

  function owned(texture: Texture2D): R {
    const record = textures.get(texture);
    if (!record) fail('2D texture is destroyed or belongs to another engine');
    return record;
  }

  function checkSize(width: number, height: number, maximum: number): void {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > maximum || height > maximum) {
      fail('2D texture: dimensions lie outside the GPU limits');
    }
  }

  function ownedTarget(target: Texture2D): R {
    const record = owned(target);
    if (!record.renderTarget) fail('2D texture: expected a render target');
    return record;
  }

  function ownedScene(scene: Scene2D): DrawScene<R, B> {
    if (!(scene instanceof DrawScene) || !scenes.has(scene as DrawScene<R, B>)) fail('2D scene is destroyed or belongs to another engine');
    return scene as DrawScene<R, B>;
  }

  function drawTo(
    scene: DrawScene<R, B>, camera: Camera2D, width: number, height: number, pixelsX: number, pixelsY: number, target?: R,
  ): number {
    const zoom = camera.zoom;
    const origin = screenOffset(camera, width, height, pixelsX, pixelsY);
    const x = origin[0], y = origin[1];
    projection[0] = 2 * zoom / width; projection[1] = -2 * zoom / height;
    projection[2] = 2 * x / width - 1; projection[3] = 1 - 2 * y / height;
    const changed = scene.prepare(-x / zoom, -y / zoom, (width - x) / zoom, (height - y) / zoom);
    const upload = changed ? scene.visible * QUAD_BYTES : 0;
    const pixelWorld = scene.shapeStream ? width / (pixelsX * zoom) : undefined;
    return upload + renderer.draw(scene, projection, upload, last.frame + 1, target, pixelWorld);
  }

  const engine: Engine2D = {
    backend: renderer.backend,
    bloomMode: renderer.bloomMode,
    setBloom(strength, radius = renderer.bloomRadius) {
      checkOpen();
      if (renderer.bloomMode === 'off') fail('2D bloom was not declared at engine creation');
      checkBloomControls(strength, radius);
      renderer.configureBloom(strength, radius);
    },
    textureFormats: textureFormats2D,
    skippedBackends: Object.freeze(skipped.slice()),
    stats: {
      get frame() { return last.frame; },
      get drawCalls() { return last.drawCalls; },
      get passCount() { return last.passCount; },
      get visibleItems() { return last.visibleItems; },
      get droppedShapes() { return last.droppedShapes; },
      get textureUploadBytes() { return last.textureUploadBytes; },
      get instanceUploadBytes() { return last.instanceUploadBytes; },
      get cpuMs() { return last.cpuMs; },
      get gpuPassMs() { return renderer.gpuPassMs; },
      get gpuSamples() { return renderer.gpuSamples; },
      get gpuSampleFrame() { return renderer.gpuSampleFrame; },
      get bufferBytes() { return mem.bufferBytes; },
      get textureBytes() { return mem.textureBytes; },
      get targetBytes() { return mem.targetBytes; },
      get lateCompiles() { return renderer.lateCompiles; },
      get gpuErrors() { return renderer.gpuErrors; },
      get fallbackAdapter() { return renderer.software; },
    },
    get lost() { return renderer.lost; },
    createCamera(cameraOptions) {
      checkOpen();
      return new Camera2D(cameraOptions);
    },
    createScene({
      spriteCapacity = 1024, lineCapacity = 128, clearColor = [0, 0, 0], blendModes, emission = false, shapeBatches, colorMaps,
    } = {}) {
      checkOpen();
      const maps = colorMapSamples(colorMaps);
      const capacity = spriteCapacity + lineCapacity;
      if (!Number.isInteger(spriteCapacity) || !Number.isInteger(lineCapacity) || spriteCapacity < 0 ||
        lineCapacity < 0 || (capacity < 1 && !shapeBatches?.length) ||
        capacity + (shapeBatches?.length ?? 0) > MAX_HANDLE_SLOTS || capacity * QUAD_BYTES > renderer.maxBufferBytes) {
        fail('2D scene: invalid sprite or line capacity');
      }
      const [r, g, b] = clearColor;
      if (!validColor(r, g, b, 1)) fail('2D clear color: expected RGB components in [0, 1]');
      let blendMask = 1, shapeBlendMask = 0, shapeBytes = 0;
      if (blendModes) for (const mode of blendModes) blendMask |= 1 << blendCode(mode);
      if (shapeBatches) {
        const maximum = Math.min(renderer.maxBufferBytes, 0x7fff_ffff);
        for (const { capacity } of shapeBatches) {
          shapeBytes += capacity * SHAPE_BYTES;
          if (!Number.isSafeInteger(capacity) || capacity < 0 || shapeBytes > maximum) fail('2D shape batches exceed the buffer limit');
        }
      }
      const sceneMem = createMemory(mem);
      try {
        const batches = shapeBatches?.length ? Object.freeze(shapeBatches.map(options => new ShapeBatch(options, emission))) : null;
        const offsets = batches && new Uint32Array(batches.length);
        if (batches && offsets) {
          let offset = 0;
          for (let i = 0; i < batches.length; i++) {
            offsets[i] = offset;
            offset += batches[i].capacity * SHAPE_BYTES;
            shapeBlendMask |= 1 << batches[i].code;
          }
        }
        const shapeStream = batches && offsets
          ? { batches, offsets, buffer: renderer.createQuadBuffer(sceneMem, Math.max(4, shapeBytes)) } : null;
        const buffer = renderer.createQuadBuffer(sceneMem, Math.max(4, capacity * QUAD_BYTES));
        const emissionBuffer = emission && capacity ? renderer.createQuadBuffer(sceneMem, capacity * 4) : null;
        const scene = new DrawScene(sceneMem, buffer, { r, g, b, a: 1 }, spriteCapacity, lineCapacity, textures, renderer.white, onDestroy,
          blendMask, emissionBuffer, shapeStream, renderer, hooks, maps ? Object.freeze(colorMaps!.slice()) : undefined);
        // Last, so a failed check above leaves no compilation behind. A scene whose variants were all declared by the
        // engine or by scenes that are ready is ready now; any other waits for them, on either backend, even where
        // the backend has nothing to compile (WebGL 2 blends by GL state).
        const keys = variantKeys(blendMask, emission, shapeBlendMask, maps), fresh = keys & ~declared;
        const waits: Promise<void>[] = [];
        declaring.forEach((first, done) => { if (first & keys) waits.push(done); });
        if (fresh) {
          // A driver can finish a pipeline after its engine was destroyed or its device was lost.
          const done = Promise.resolve(renderer.prepareStyles({ blends: blendMask, emission, shapeBlends: shapeBlendMask, maps })).then(checkOpen);
          declared |= fresh;
          declaring.set(done, fresh);
          // A failed compilation leaves its variants undeclared, for the next scene that needs them to try again.
          done.then(() => declaring.delete(done), () => { declaring.delete(done); declared &= ~fresh; });
          waits.push(done);
        }
        if (waits.length) scene.compileWith(waits.length === 1 ? waits[0] : Promise.all(waits).then(() => undefined));
        scenes.add(scene);
        return scene;
      } catch (error) {
        releaseScope(sceneMem);
        throw error;
      }
    },
    createChunkedSurface(scene, options) {
      checkOpen();
      const drawScene = ownedScene(scene);
      // Before any page texture exists; addSprite would fail too, after the surface had made its pages.
      if (options?.colorMap !== undefined) drawScene.checkColorMap(options.format ?? 'rgba8');
      return buildChunkedSurface(engine, drawScene, options, limit, () => destroyed || renderer.lost);
    },
    createTexture({ width, height, data, format = 'rgba8' }) {
      checkOpen();
      checkSize(width, height, limit);
      const info = textureFormatInfo(format);
      if (data !== undefined) checkTexturePixels(data, width, height, format);
      const record = renderer.makeTexture(width, height, false, format);
      try {
        if (data !== undefined) write(record, data, 0, 0, width, height, info.bytesPerTexel);
        const handle = Object.freeze({ width, height, format });
        textures.set(handle, record);
        return handle;
      } catch (error) {
        renderer.releaseTexture(record);
        throw error;
      }
    },
    createRenderTarget(width, height) {
      checkOpen();
      checkTargets();
      checkSize(width, height, canvasLimit);
      const record = renderer.makeTexture(width, height, true);
      const handle = Object.freeze({ get width() { return record.width; }, get height() { return record.height; }, format: 'rgba8' as const });
      textures.set(handle, record);
      return handle;
    },
    resizeRenderTarget(target, width, height) {
      checkOpen();
      const record = ownedTarget(target);
      checkSize(width, height, canvasLimit);
      if (record.width === width && record.height === height) return;
      const next = renderer.makeTexture(width, height, true);
      renderer.releaseTexture(record);
      next.users = record.users;
      Object.assign(record, next);
    },
    writeTexture(texture, data) {
      checkOpen();
      const record = owned(texture);
      const format = record.format ?? 'rgba8', bytes = textureFormatInfo(format).bytesPerTexel;
      checkTexturePixels(data, record.width, record.height, format);
      write(record, data, 0, 0, record.width, record.height, bytes);
    },
    writeTextureRegion(texture, { x, y, width, height }, data, layout) {
      checkOpen();
      const record = owned(texture), format = record.format ?? 'rgba8', bytes = textureFormatInfo(format).bytesPerTexel;
      const stride = layout?.bytesPerRow ?? width * bytes, offset = layout?.offset ?? 0;
      checkPixelRegion(record, x, y, width, height);
      checkTexturePixelLayout(data, width, height, format, stride, offset);
      write(record, data, x, y, width, height, bytes, stride, offset);
    },
    destroyTexture(texture) {
      checkOpen();
      const record = owned(texture);
      if (record.users > 0) fail('2D texture is still referenced by a scene item');
      textures.delete(texture);
      renderer.releaseTexture(record);
    },
    resize(width, height, dpr = 1) {
      checkOpen();
      const w = Math.round(width * dpr), h = Math.round(height * dpr);
      if (!finite32(width) || !finite32(height) || width < 0 || height < 0 ||
        !Number.isFinite(dpr) || dpr <= 0 || w > canvasLimit || h > canvasLimit) {
        fail('2D resize: invalid viewport size or device pixel ratio');
      }
      cssWidth = width; cssHeight = height;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    },
    fitCamera(camera, bounds, options) { constrainCamera(camera, bounds, options, true); },
    clampCamera(camera, bounds) { constrainCamera(camera, bounds, undefined, false); },
    zoomCameraAt(camera, x, y, zoom) {
      checkOpen();
      if (zoom === camera.zoom) return;
      const scale = zoom / camera.zoom;
      const pixelsX = canvas.width, pixelsY = canvas.height;
      const origin = screenOffset(camera, cssWidth, cssHeight, pixelsX, pixelsY), v = place;
      v[0] = x - (x - origin[0]) * scale;
      v[1] = y - (y - origin[1]) * scale;
      v[2] = zoom;
      placeCameraOrigin(camera, v, cssWidth, cssHeight, pixelsX, pixelsY);
    },
    screenToWorld(camera, x, y, out) { return mapPoint(camera, x, y, out, true); },
    worldToScreen(camera, x, y, out) { return mapPoint(camera, x, y, out, false); },
    render(scene, camera, target) {
      checkOpen();
      const drawScene = ownedScene(scene), destination = target ? ownedTarget(target) : undefined;
      drawScene.checkCompiled();
      if (destination && drawScene.referencesTexture(destination)) fail('2D render: the scene samples its destination');
      const pixelsX = destination?.width ?? canvas.width, pixelsY = destination?.height ?? canvas.height;
      if (pixelsX === 0 || pixelsY === 0) return;
      const started = performance.now();
      last.instanceUploadBytes = drawTo(drawScene, camera, destination?.width ?? cssWidth, destination?.height ?? cssHeight, pixelsX, pixelsY, destination);
      last.frame++;
      last.cpuMs = performance.now() - started;
      last.drawCalls = drawScene.drawCalls;
      last.passCount = renderer.passCount;
      last.visibleItems = drawScene.visible + drawScene.visibleShapes;
      last.droppedShapes = drawScene.droppedShapes;
      last.textureUploadBytes = textureUploadBytes;
      textureUploadBytes = 0;
    },
    async capture(scene, camera, { width, height, out }) {
      checkOpen();
      checkTargets();
      const drawScene = ownedScene(scene);
      drawScene.checkCompiled();
      checkSize(width, height, canvasLimit);
      if (Math.ceil(width / 64) * 256 * height > renderer.maxBufferBytes) fail('2D capture: readback exceeds the GPU buffer limit');
      const bytes = width * height * 4;
      if (out !== undefined && (!(out instanceof Uint8Array) || out.byteLength < bytes)) fail('2D capture: output buffer is too small');
      const result = out ?? new Uint8Array(bytes);
      let target = idleCapture;
      idleCapture = undefined;
      if (target && (target.width !== width || target.height !== height)) {
        renderer.releaseTexture(target);
        target = undefined;
      }
      target ??= renderer.makeTexture(width, height, true);
      let reusable = false;
      try {
        drawTo(drawScene, camera, cssWidth || width, cssHeight || height, width, height, target);
        await renderer.readTexture(target, result);
        reusable = true;
        return result;
      } finally {
        if (!destroyed) {
          if (reusable && idleCapture === undefined) idleCapture = target;
          else renderer.releaseTexture(target);
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const scene of scenes) scene.destroy();
      textures.clear();
      idleCapture = undefined;
      renderer.destroy();
    },
  };
  return engine;
}
