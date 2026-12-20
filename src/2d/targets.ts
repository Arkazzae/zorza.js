import { effectTargets, layerDraws } from './group-layer-hook.ts';
import { fail } from '../core/assert.ts';
import { screenOffset, type Camera2D } from './camera.ts';
import type { Engine2D } from './engine.ts';
import type { Renderer2D } from './renderer.ts';
import { prepareProjection, QUAD_BYTES, type DrawScene, type Scene2D, type Texture2D, type TextureRecord } from './scene.ts';

/** What capture reads of its engine: the frames drawn so far and the logical viewport. */
export interface TargetView2D { readonly frame: number; readonly width: number; readonly height: number }

/** Loaded with the target variants only on engines declaring renderTargets. */
export function installTargets<R extends TextureRecord, B>(
  engine: Engine2D, renderer: Renderer2D<R, B>, textures: Map<Texture2D, R>, checkOpen: () => void,
  checkSize: (width: number, height: number, maximum: number) => void, owned: (target: Texture2D) => R,
  ownedScene: (scene: Scene2D) => DrawScene<R, B>,
  view: TargetView2D, scenes: Set<DrawScene<R, B>>,
) {
  function ownedTarget(target: Texture2D): R {
    const record = owned(target);
    // Transparent scene writes require a resolve surface. Masks store straight RGBA directly.
    if (!record.renderTarget || (renderer.base.options.transparent && !record.layer)) fail('2D texture: expected a render target');
    return record;
  }
  function destination(source: DrawScene<R, B>, target: Texture2D): R {
    const record = ownedTarget(target);
    source.checkCompiled();
    if (source.referencesTexture(record)) fail('2D render: the scene samples its destination');
    return record;
  }
  const projection = new Float32Array(4);
  /** Draws `scene` into `target` (pixelsX × pixelsY) framed as the logical viewport, as render draws the canvas. */
  function drawTo(scene: DrawScene<R, B>, camera: Camera2D, pixelsX: number, pixelsY: number, target: R): void {
    const width = view.width || pixelsX, height = view.height || pixelsY, zoom = camera.zoom;
    const origin = screenOffset(camera, width, height, pixelsX, pixelsY);
    scene.view[4] = zoom;
    const upload = prepareProjection(scene, projection, origin, width, height, pixelsX, pixelsY);
    renderer.draw(scene, projection, upload, view.frame + 1, target, scene.shapeStream ? width / (pixelsX * zoom) : undefined);
  }
  const canvasLimit = renderer.maxCanvasSize;
  let idleCapture: R | undefined, destroyed = false;
  // Slot words survive pose-only changes. Invalidate those words only on transitions, not every frame.
  function useScratch(this: import('./target-layer.ts').Layer, target: TextureRecord, enabled: boolean) {
    // A filter can reuse scratch for its intermediate image. Only the resolved
    // target contains the final colour, including for a single-pass filter.
    if (this.extraPasses !== undefined) enabled = false;
    if (!!this.source === enabled) return;
    this.source = enabled ? this.scratch : undefined;
    if (target.users) for (const scene of scenes) {
      if (scene.features && scene.referencesTexture(target as R)) scene.touch();
    }
  }
  function allocate(width: number, height: number, resolve?: import('./target-layer.ts').Resolve): R {
    const record = renderer.makeTexture(width, height, true);
    if (resolve) {
      try {
        const scratch = renderer.makeTexture(width, height, true);
        record.layer = { scratch, resolve, useScratch, release: () => renderer.releaseTexture(scratch) };
      } catch (error) {
        renderer.releaseTexture(record);
        throw error;
      }
    }
    return record;
  }
  function create(width: number, height: number, resolve?: import('./target-layer.ts').Resolve): Texture2D {
    checkOpen();
    checkSize(width, height, canvasLimit);
    const record = allocate(width, height, resolve);
    const handle = Object.freeze({ get width() { return record.width; }, get height() { return record.height; }, format: 'rgba8' as const });
    textures.set(handle, record);
    return handle;
  }
  const methods: Pick<Engine2D, 'createRenderTarget' | 'resizeRenderTarget' | 'capture'> = {
    createRenderTarget(width, height) { return create(width, height, renderer.base.options.resolveLayer); },
    resizeRenderTarget(target, width, height) {
      checkOpen();
      const record = ownedTarget(target);
      checkSize(width, height, canvasLimit);
      if (record.width === width && record.height === height) return;
      if (record.layer?.extraPasses !== undefined) fail('2D target: remove filters before resizing');
      const next = allocate(width, height, record.layer?.resolve);
      record.layer?.useScratch(record, false);
      renderer.releaseTexture(record);
      next.users = record.users;
      Object.assign(record, next);
      record.revision = (record.revision ?? 0) + 1;
    },
    async capture(scene, camera, { width, height, out }) {
      checkOpen();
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
      target ??= allocate(width, height, renderer.base.options.resolveLayer);
      let reusable = false;
      try {
        drawTo(drawScene, camera, width, height, target);
        await renderer.outputs!.readTexture(target, result);
        reusable = true;
        return result;
      } finally {
        if (!destroyed) {
          if (reusable && idleCapture === undefined) idleCapture = target;
          else renderer.releaseTexture(target);
        }
      }
    },
  };
  if (renderer.base.options.transparent) {
    const write = renderer.writeTexture;
    renderer.writeTexture = (record, data, x, y, w, h, stride, offset) => {
      if (record.format !== 'rg8') return write(record, data, x, y, w, h, stride, offset);
      let binary = (record.binary || (w === record.width && h === record.height)) && data.buffer instanceof ArrayBuffer;
      for (let row = 0; binary && row < h; row++) {
        const start = offset + row * stride;
        for (let i = start; i < start + 2 * w; i++) if (data[i] !== 0 && data[i] !== 255) { binary = false; break; }
      }
      record.binary = false;
      write(record, data, x, y, w, h, stride, offset);
      record.binary = binary;
    };
  }
  if (renderer.base.options.transparent) layerDraws.set(engine, (scene, target, matrix, upload) => {
    const source = ownedScene(scene), record = destination(source, target);
    const motion = record.layer?.motion;
    const valid = motion?.prepare(source);
    renderer.draw(source, matrix, upload ? source.uploadCount * QUAD_BYTES : 0, view.frame + 1, record);
    if (motion) motion.valid = !!valid;
    record.layer?.committed?.();
    record.revision = (record.revision ?? 0) + 1;
  });
  if (renderer.base.options.transparent) effectTargets.set(engine, { base: renderer.base, textures, create, checkOpen });
  Object.assign(engine, methods);
  return { destination, clear() { destroyed = true; idleCapture = undefined; } };
}
