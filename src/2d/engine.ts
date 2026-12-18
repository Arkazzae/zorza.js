import { fail } from '../core/assert.ts';
import { MAX_HANDLE_SLOTS } from '../core/handle.ts';
import { openBackend, type Backend, type BackendFailure, type BackendPreference } from '../gpu/backend.ts';
import type { GpuOptions } from '../gpu/gpu.ts';
import { createMemory, releaseScope } from '../gpu/resources.ts';
import { Camera2D, checkBounds, finite32, placeCameraOrigin, screenOffset,
  type CameraBounds2D, type CameraOptions2D, type Point2D } from './camera.ts';
import {
  checkTexturePixelLayout, checkTexturePixels, linearFilter, textureFormatInfo, textureFormats2D, type TextureFormat2D,
} from './texture-formats.ts';
import type { Optional2D } from './optional.ts';
import type { SpriteHookDesc2D } from './sprite-hook-record.ts';
import type { Renderer2D } from './renderer.ts';
import type { BloomMode2D, BloomOptions2D } from './bloom-options.ts';
import { blendCode, SHAPE_BYTES, type ShapeBatch } from './shapes.ts';
import { colorMapSamples, MAP_FLOAT, MAP_UINT } from './color-map.ts';
import { DrawScene, QUAD_BYTES, type EngineLink2D, validColor, validRegion, type Pixels2D, type Scene2D, type SceneOptions2D, type Texture2D,
  type Region2D, type TextureOptions2D, type TextureRecord } from './scene.ts';
import type { TextEngine2D, TextSceneOptions2D } from './text-types.ts';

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
  /** Opt into fonts and text items (`createFont`, a scene's `textCapacity`), whose code then loads at engine creation. */
  text?: boolean;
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
  /**
   * Loads an image file and resolves to a new RGBA8 texture holding its pixels: sRGB colour and the file's straight
   * alpha, as the file stores them. The decoding code downloads with the first call.
   * @param source The image: an address (a string or a `URL`, relative ones resolve against the page) or a `Blob`. A
   *   `data:` address is decoded without a request; a `Blob` is read directly. Both work inside a strict sandbox, which
   *   may refuse to fetch a `blob:` address.
   * @param options.filter How sprites sample the texture between texels. `'nearest'` keeps hard pixel edges. `'linear'` smooths them within the region.
   * @default options.filter 'nearest'
   * @throws Rejects when the request fails (the error names the address and the HTTP status), when a `data:` address
   *   is malformed, when the browser cannot decode the file, when either side exceeds the GPU texture limit, or when the
   *   engine is destroyed before the texture is made.
   * @example
   * const hero = await engine.loadTexture('hero.png');
   */
  loadTexture(source: string | URL | Blob, options?: { filter?: 'nearest' | 'linear' }): Promise<Texture2D>;
  /** Sets the logical viewport and the physical canvas size. CSS layout is set by the caller. */
  resize(cssWidth: number, cssHeight: number, dpr?: number): void;
  /** Keeps the viewport inside the world, centering axes smaller than the view. */
  clampCamera(camera: Camera2D, bounds: CameraBounds2D): void;
  /** Sets an absolute zoom (CSS pixels per world unit), holding the world point at a CSS pixel. */
  zoomCameraAt(camera: Camera2D, x: number, y: number, zoom: number): void;
  screenToWorld(camera: Camera2D, x: number, y: number, out: Point2D): Point2D;
  worldToScreen(camera: Camera2D, x: number, y: number, out: Point2D): Point2D;
  /** Run an update before each draw. Both the step and elapsed time are in seconds. */
  start(scene: Scene2D, camera: Camera2D, update?: (dt: number, time: number) => void): void;
  /** Stop the current animation loop. */
  stop(): void;
  /** Draws to the canvas or a target. A target's dimensions define its viewport. */
  render(scene: Scene2D, camera: Camera2D, target?: Texture2D): void;
  /** Rerenders the current logical view and asynchronously returns top-row-first sRGB RGBA8 bytes. */
  capture(scene: Scene2D, camera: Camera2D, options: CaptureOptions2D): Promise<Uint8Array>;
  destroy(): void;
}

export function createEngine2D(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions2D & { text: true }): Promise<TextEngine2D>;
export function createEngine2D(canvas: HTMLCanvasElement | OffscreenCanvas, options?: EngineOptions2D): Promise<Engine2D>;
export async function createEngine2D(canvas: HTMLCanvasElement | OffscreenCanvas, options: EngineOptions2D = {}): Promise<Engine2D> {
  const { text = false, renderTargets = false, spriteHooks, bloom } = options;
  const optional = text !== false || renderTargets !== false || spriteHooks !== undefined || bloom !== undefined
    ? await (await import('./optional.ts')).loadOptions(options) : undefined;
  const rendererOptions = optional?.rendererOptions ?? { timestamps: options.timestamps };
  // The WebGL 2 renderer's module brings the context's record (gl.ts) with it.
  const opened = await openBackend(canvas, 'createEngine2D', async () => (await import('./webgl2.ts')).glStart2D, {
    backend: options.backend, powerPreference: options.powerPreference, onError: options.onError, srgbView: true,
    glAttributes: { alpha: false, depth: false, stencil: false, antialias: false, premultipliedAlpha: true, preserveDrawingBuffer: false },
  });
  // Only the selected renderer is loaded.
  try {
    if (opened.gpu) {
      return engineOn(canvas, await (await import('./webgpu.ts')).createWebGPURenderer2D(opened.gpu, rendererOptions), opened.skipped, optional);
    }
    return engineOn(canvas, await opened.glModule.createWebGL2Renderer2D(opened.gl, rendererOptions), opened.skipped, optional);
  } catch (error) {
    // gpu.ts is loaded: it started the device.
    if (opened.gpu) (await import('../gpu/gpu.ts')).destroyGpu(opened.gpu);
    else opened.glModule.destroyGl(opened.gl);
    throw error;
  }
}

/**
 * One bit per blend mode for plain quads, float maps, uint maps (with or without emission), and shapes.
 * All registered hooks follow the plain quad declaration, so they share its bits.
 */
/**
 * What a function imported beside the engine (fitCamera, the render targets) reads of it, so that the engine carries
 * no method for it: the viewport in CSS pixels, the canvas in backing pixels, and the frame count.
 */
export interface EngineView2D {
  readonly frame: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly pixelsX: number;
  readonly pixelsY: number;
  /** Fails unless the engine is open. */
  check(): void;
}

/** Each engine's view, set when it starts. */
export const engineViews = new WeakMap<object, EngineView2D>();

function variantKeys(blends: number, emission: boolean, shapeBlends: number, maps: number): number {
  const quads = blends << (emission ? 3 : 0);
  return quads | (maps & MAP_FLOAT ? quads << 6 : 0) | (maps & MAP_UINT ? quads << 12 : 0) | shapeBlends << 18;
}

function engineOn<R extends TextureRecord, B>(
  canvas: HTMLCanvasElement | OffscreenCanvas, renderer: Renderer2D<R, B>, skipped: readonly BackendFailure[],
  { targets, bloom, hooks, textModule }: Partial<Optional2D> = {},
): Engine2D {
  const mem = renderer.mem, limit = renderer.maxTextureSize, canvasLimit = renderer.maxCanvasSize;
  const scenes = new Set<DrawScene<R, B>>();
  const textures = new Map<Texture2D, R>();
  const projection = new Float32Array(4);
  const last = { frame: 0, drawCalls: 0, passCount: 0, visibleItems: 0, droppedShapes: 0, textureUploadBytes: 0, instanceUploadBytes: 0, cpuMs: 0 };
  let textureUploadBytes = 0, destroyed = false;
  let cssWidth = canvas.width, cssHeight = canvas.height;
  // The stock alpha pipeline is ready. Bits 21 to 26 cover texture batches by blend and emission.
  let declared = 1;
  const declaring = new Map<Promise<void>, number>();
  let attachFeatures = hooks?.attachFeatures;

  function checkOpen(): void {
    if (destroyed) fail('2D engine was destroyed');
    if (renderer.lost) fail(`2D engine lost its ${renderer.lostWhat}`);
  }

  // Three doubles (origin x, origin y, zoom) shared with the camera without boxing them across calls.
  const place = new Float64Array(3);

  function offsets(camera: Camera2D): Float64Array {
    return screenOffset(camera, cssWidth, cssHeight, canvas.width, canvas.height);
  }

  /** Keeps the view inside bounds at the camera's zoom (fitCamera, camera-fit.ts, picks the zoom and centres). */
  function clampCamera(camera: Camera2D, bounds: CameraBounds2D): void {
    checkOpen();
    checkBounds(bounds);
    const zoom = camera.zoom, pixelsX = canvas.width, pixelsY = canvas.height, snap = camera.pixelSnap;
    const bx = bounds.x, by = bounds.y, right = bx + bounds.width, bottom = by + bounds.height;
    const origin = offsets(camera), v = place;
    for (let axis = 0; axis < 2; axis++) {
      const css = axis ? cssHeight : cssWidth, pixels = axis ? pixelsY : pixelsX;
      const near = -(axis ? by : bx) * zoom, far = css - (axis ? bottom : right) * zoom;
      if (near <= far) {
        v[axis] = (near + far) * 0.5;
        continue;
      }
      const low = far, high = near, offset = origin[axis];
      if (offset >= low && offset <= high) {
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

  function missingTargets(): never {
    checkOpen();
    // On both backends, so a game that runs on one runs on the other: only WebGPU compiles target pipelines.
    fail('2D render targets and capture were not declared at engine creation');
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

  const stats = {
    get gpuPassMs() { return renderer.gpuPassMs; },
    get gpuSamples() { return renderer.gpuSamples; },
    get gpuSampleFrame() { return renderer.gpuSampleFrame; },
    get bufferBytes() { return mem.bufferBytes; },
    get textureBytes() { return mem.textureBytes; },
    get targetBytes() { return mem.targetBytes; },
    get lateCompiles() { return renderer.lateCompiles; },
    get gpuErrors() { return renderer.gpuErrors; },
    get fallbackAdapter() { return renderer.software; },
  } as Stats2D;
  // Expose the mutable frame counters as live, read-only properties.
  for (const key of Object.keys(last) as (keyof typeof last)[]) {
    Object.defineProperty(stats, key, { enumerable: true, get: () => last[key] });
  }

  const engine: Engine2D = {
    backend: renderer.backend,
    bloomMode: renderer.bloomMode,
    setBloom(strength, radius = renderer.bloomRadius) {
      checkOpen();
      if (renderer.bloomMode === 'off') fail('2D bloom was not declared at engine creation');
      bloom!.checkBloomControls(strength, radius);
      renderer.configureBloom(strength, radius);
    },
    textureFormats: textureFormats2D,
    skippedBackends: Object.freeze(skipped.slice()),
    stats,
    get lost() { return renderer.lost; },
    createCamera(cameraOptions) {
      checkOpen();
      return new Camera2D(cameraOptions);
    },
    createScene({
      spriteCapacity = 1024, lineCapacity = 128, clearColor = [0, 0, 0], blendModes, emission = false, shapes, colorMaps,
      batchTextures = false, picking = false, textCapacity = textSystem ? 32 : undefined, glyphCapacity,
    }: TextSceneOptions2D = {}) {
      checkOpen();
      if (typeof batchTextures !== 'boolean') fail('2D scene: batchTextures must be a boolean');
      if (typeof picking !== 'boolean') fail('2D scene: picking must be a boolean');
      if (!textSystem && (textCapacity ?? glyphCapacity) !== undefined) fail('2D text was not declared at engine creation');
      const glyphs = textSystem?.glyphs(textCapacity, glyphCapacity) ?? 0;
      const maps = colorMapSamples(colorMaps);
      const capacity = spriteCapacity + lineCapacity + glyphs;
      if (!Number.isInteger(spriteCapacity) || !Number.isInteger(lineCapacity) || spriteCapacity < 0 ||
        lineCapacity < 0 || (capacity < 1 && !shapes?.length) ||
        capacity + (shapes?.length ?? 0) > MAX_HANDLE_SLOTS || capacity * QUAD_BYTES > renderer.maxBufferBytes) {
        fail('2D scene: invalid sprite or line capacity');
      }
      const [r, g, b] = clearColor;
      if (!validColor(r, g, b, 1)) fail('2D clear color: expected RGB components in [0, 1]');
      let blendMask = 1, shapeBlendMask = 0, shapeBytes = 0;
      if (blendModes) for (const mode of blendModes) blendMask |= 1 << blendCode(mode);
      const offsets = shapes?.length ? new Uint32Array(shapes.length) : null;
      const batches = offsets && Object.freeze(shapes!.slice() as ShapeBatch[]);
      if (batches && offsets) {
        const maximum = Math.min(renderer.maxBufferBytes, 0x7fff_ffff);
        for (let i = 0; i < batches.length; i++) {
          const batch = batches[i];
          // Batches come from createShapes; the engine does not import the class, so that a game without shapes does not load it.
          if (typeof batch?.adopt !== 'function' || batch.adopted || batches.indexOf(batch) !== i) {
            fail('2D scene: shapes must be distinct batches from createShapes, each drawn by one scene');
          }
          offsets[i] = shapeBytes;
          shapeBytes += batch.capacity * SHAPE_BYTES;
          if (shapeBytes > maximum) fail('2D shape batches exceed the buffer limit');
          shapeBlendMask |= 1 << batch.code;
        }
      }
      const sceneMem = createMemory(mem);
      try {
        const shapeStream = batches && offsets
          ? { batches, offsets, buffer: renderer.createQuadBuffer(sceneMem, Math.max(4, shapeBytes)) } : null;
        const buffer = renderer.createQuadBuffer(sceneMem, Math.max(4, capacity * QUAD_BYTES));
        const emissionBuffer = emission && capacity ? renderer.createQuadBuffer(sceneMem, capacity * 4) : null;
        const scene = new (glyphs ? textSystem!.Scene : DrawScene)(sceneMem, buffer, { r, g, b, a: 1 }, spriteCapacity + glyphs, lineCapacity,
          textures, renderer.white, onDestroy, blendMask, emissionBuffer, shapeStream, renderer, hooks,
          maps ? Object.freeze(colorMaps!.slice()) : undefined);
        if (batches) for (const batch of batches) batch.adopt(emission);
        if (glyphs) textSystem!.attach(scene, spriteCapacity, textCapacity!, glyphs);
        // Last, so a failed check above leaves no compilation behind. A scene whose variants were all declared by the
        // engine or by scenes that are ready is ready now; any other waits for them, on either backend, even where
        // the backend has nothing to compile (WebGL 2 blends by GL state).
        const keys = variantKeys(blendMask, emission, shapeBlendMask, maps) |
          (batchTextures ? blendMask << (emission ? 24 : 21) : 0);
        const fresh = keys & ~declared, waits: Promise<void>[] = [];
        if (picking) waits.push(import('./pick-index.ts').then(m => { if (!scene.destroyed) m.attachPicking(scene); }));
        declaring.forEach((first, done) => { if (first & keys) waits.push(done); });
        if (fresh) {
          const done = Promise.resolve(renderer.prepareStyles({
            blends: blendMask, emission, shapeBlends: shapeBlendMask, maps, features: Number(batchTextures),
          })).then(checkOpen);
          declared |= fresh;
          declaring.set(done, fresh);
          done.then(() => declaring.delete(done), () => { declaring.delete(done); declared &= ~fresh; });
          waits.push(done);
        }
        if (keys !== 1 || hooks) {
          // The scene's features load once per engine, and attach to each scene that declares them.
          const attach = (): void => {
            if (!scene.destroyed) attachFeatures!(scene, renderer, { textures: batchTextures });
          };
          if (attachFeatures) attach();
          else waits.push(import('./scene-features.ts').then(module => {
            checkOpen();
            attachFeatures = module.attachFeatures;
            attach();
          }));
        }
        if (waits.length) scene.compileWith(waits.length === 1 ? waits[0] : Promise.all(waits).then(() => undefined));
        scene.link = link;
        scene.labelHost.canvas = canvas;
        scenes.add(scene);
        return scene;
      } catch (error) {
        releaseScope(sceneMem);
        throw error;
      }
    },
    createTexture({ width, height, data, format = 'rgba8', filter }) {
      checkOpen();
      checkSize(width, height, limit);
      const info = textureFormatInfo(format);
      if (data !== undefined) checkTexturePixels(data, width, height, format);
      const linear = linearFilter(filter, format);
      const record = renderer.makeTexture(width, height, false, format);
      record.linear = linear;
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
    createRenderTarget: missingTargets,
    resizeRenderTarget: missingTargets,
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
      if (!validRegion(record, x, y, width, height)) fail('2D texture: upload region lies outside the texture');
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
    loadTexture(source, options) {
      return import('./load-texture.ts').then(module => module.loadTexture(source, options, {
        renderer, textures, checkOpen, uploaded(bytes: number) { textureUploadBytes += bytes; },
      }));
    },
    resize(width, height, dpr = 1) {
      checkOpen();
      const w = Math.round(width * dpr), h = Math.round(height * dpr);
      if (!finite32(width) || !finite32(height) || width < 0 || height < 0 ||
        !Number.isFinite(dpr) || dpr <= 0 || w > canvasLimit || h > canvasLimit) {
        fail('2D resize: invalid viewport size or device pixel ratio');
      }
      following?.disconnect();
      following = undefined;
      cssWidth = width; cssHeight = height;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    },
    clampCamera,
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
    start(scene, camera, update) {
      checkOpen();
      ownedScene(scene);
      engine.stop();
      let first = -1, previous = 0;
      const tick = (now: number): void => {
        if (destroyed || renderer.lost || scene.destroyed) return;
        if (first < 0) first = previous = now;
        update?.((now - previous) / 1000, (now - first) / 1000);
        previous = now;
        if (loop !== tick || scene.destroyed) return;
        engine.render(scene, camera);
        frame = requestAnimationFrame(tick);
      };
      loop = tick;
      frame = requestAnimationFrame(tick);
    },
    stop() {
      if (loop) cancelAnimationFrame(frame);
      loop = undefined;
    },
    render(scene, camera, target) {
      checkOpen();
      const drawScene = ownedScene(scene), destination = target ? ownedTarget(target) : undefined;
      drawScene.checkCompiled();
      if (!destination) drawScene.camera = camera;
      if (destination && drawScene.referencesTexture(destination)) fail('2D render: the scene samples its destination');
      const pixelsX = destination?.width ?? canvas.width, pixelsY = destination?.height ?? canvas.height;
      if (pixelsX === 0 || pixelsY === 0) return;
      const started = performance.now();
      // The drawing stands here, not in a helper: render's own bytecode then stays over V8's limit for inlining one
      // function (460 bytes), so a game loop that calls render keeps its inlining budget for the setters it writes through.
      // Capture draws the same way in targets.ts.
      const width = destination?.width ?? cssWidth, height = destination?.height ?? cssHeight, zoom = camera.zoom;
      const origin = screenOffset(camera, width, height, pixelsX, pixelsY);
      const x = origin[0], y = origin[1];
      projection[0] = 2 * zoom / width; projection[1] = -2 * zoom / height;
      projection[2] = 2 * x / width - 1; projection[3] = 1 - 2 * y / height;
      const view = drawScene.view;
      view[0] = -x / zoom; view[1] = -y / zoom; view[2] = (width - x) / zoom; view[3] = (height - y) / zoom;
      view[4] = zoom; view[5] = pixelsX / width;
      const changed = drawScene.prepareView();
      const upload = changed ? drawScene.uploadCount * QUAD_BYTES : 0;
      const pixelWorld = drawScene.shapeStream ? width / (pixelsX * zoom) : undefined;
      last.instanceUploadBytes = upload + renderer.draw(drawScene, projection, upload, last.frame + 1, destination, pixelWorld);
      if (!destination) drawScene.labelHost.labels?.frame(zoom, x, y, width, height);
      last.frame++;
      last.cpuMs = performance.now() - started;
      last.drawCalls = drawScene.quadBatches;
      last.passCount = renderer.passCount;
      last.visibleItems = drawScene.visible;
      last.droppedShapes = 0;
      drawScene.styles?.countShapes(last);
      last.textureUploadBytes = textureUploadBytes;
      textureUploadBytes = 0;
    },
    async capture() { return missingTargets(); },
    destroy() {
      if (destroyed) return;
      engine.stop();
      following?.disconnect();
      destroyed = true;
      for (const scene of scenes) scene.destroy();
      textures.clear();
      clearTargets?.();
      renderer.destroy();
    },
  };
  // development only {
  // engine.fitCamera left the engine in 0.8.0: plain JavaScript that still calls it learns the new form.
  (engine as { fitCamera?: unknown }).fitCamera = () => fail('2D engine: fitCamera is now an import: fitCamera(engine, camera, bounds, options) from zorzajs/2d');
  // } development only
  const link: EngineLink2D = {
    engine, limit, canvas, viewport: { get width() { return cssWidth; }, get height() { return cssHeight; } },
    gone: () => destroyed || renderer.lost,
    check(scene) { checkOpen(); ownedScene(scene as Scene2D); },
  };
  const view: EngineView2D = {
    get frame() { return last.frame; }, get cssWidth() { return cssWidth; }, get cssHeight() { return cssHeight; },
    get pixelsX() { return canvas.width; }, get pixelsY() { return canvas.height; }, check: checkOpen,
  };
  engineViews.set(engine, view);
  let frame = 0, loop: FrameRequestCallback | undefined, following: ResizeObserver | undefined;
  if (typeof ResizeObserver === 'function' && typeof HTMLCanvasElement === 'function' && canvas instanceof HTMLCanvasElement) {
    const observer = new ResizeObserver(entries => {
      const entry = entries[entries.length - 1], box = entry.contentBoxSize[0], device = entry.devicePixelContentBoxSize?.[0];
      if (!following || destroyed || renderer.lost || !box || box.inlineSize <= 0 || box.blockSize <= 0) return;
      const ratio = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
      const w = Math.min(canvasLimit, device ? device.inlineSize : Math.round(box.inlineSize * ratio));
      const h = Math.min(canvasLimit, device ? device.blockSize : Math.round(box.blockSize * ratio));
      cssWidth = box.inlineSize; cssHeight = box.blockSize;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    });
    try {
      observer.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      observer.observe(canvas);
    }
    following = observer;
  }
  const clearTargets = targets?.installTargets(engine, renderer, textures, checkOpen, checkSize, ownedTarget, ownedScene, view);
  // Installs createFont and destroyFont.
  const textSystem = textModule?.attachText(engine as TextEngine2D, textures, limit, checkOpen);
  return engine;
}
