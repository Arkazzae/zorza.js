import { fail } from '../core/assert.ts';
import { screenOffset, type Camera2D } from './camera.ts';
import type { Engine2D } from './engine.ts';
import type { Renderer2D } from './renderer.ts';
import { QUAD_BYTES, type DrawScene, type Scene2D, type Texture2D, type TextureRecord } from './scene.ts';

/** What capture reads of its engine: the frames drawn so far and the logical viewport. */
export interface TargetView2D { readonly frame: number; readonly width: number; readonly height: number }

/** Loaded with the target variants only on engines declaring renderTargets. */
export function installTargets<R extends TextureRecord, B>(
  engine: Engine2D, renderer: Renderer2D<R, B>, textures: Map<Texture2D, R>, checkOpen: () => void,
  checkSize: (width: number, height: number, maximum: number) => void, ownedTarget: (target: Texture2D) => R,
  ownedScene: (scene: Scene2D) => DrawScene<R, B>,
  view: TargetView2D,
): () => void {
  const projection = new Float32Array(4);
  /** Draws `scene` into `target` (pixelsX × pixelsY) framed as the logical viewport, as render draws the canvas. */
  function drawTo(scene: DrawScene<R, B>, camera: Camera2D, pixelsX: number, pixelsY: number, target: R): void {
    const width = view.width || pixelsX, height = view.height || pixelsY, zoom = camera.zoom;
    const origin = screenOffset(camera, width, height, pixelsX, pixelsY);
    const x = origin[0], y = origin[1];
    projection[0] = 2 * zoom / width; projection[1] = -2 * zoom / height;
    projection[2] = 2 * x / width - 1; projection[3] = 1 - 2 * y / height;
    const v = scene.view;
    v[0] = -x / zoom; v[1] = -y / zoom; v[2] = (width - x) / zoom; v[3] = (height - y) / zoom; v[4] = zoom; v[5] = pixelsX / width;
    const upload = scene.prepareView() ? scene.uploadCount * QUAD_BYTES : 0;
    renderer.draw(scene, projection, upload, view.frame + 1, target, scene.shapeStream ? width / (pixelsX * zoom) : undefined);
  }
  const canvasLimit = renderer.maxCanvasSize;
  let idleCapture: R | undefined, destroyed = false;
  function allocate(width: number, height: number, resolve?: import('./target-layer.ts').Resolve): R {
    const record = renderer.makeTexture(width, height, true);
    if (resolve) {
      try {
        const scratch = renderer.makeTexture(width, height, true);
        record.layer = { scratch, resolve, release: () => renderer.releaseTexture(scratch) };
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
      const next = allocate(width, height, record.layer?.resolve);
      renderer.releaseTexture(record);
      next.users = record.users;
      Object.assign(record, next);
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
  Object.assign(engine, methods);
  return () => { destroyed = true; idleCapture = undefined; };
}
