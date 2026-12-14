import { fail } from '../core/assert.ts';
import type { Camera2D } from './camera.ts';
import type { Engine2D } from './engine.ts';
import type { Renderer2D } from './renderer.ts';
import type { DrawScene, Scene2D, Texture2D, TextureRecord } from './scene.ts';

/** Loaded with the target variants only on engines declaring renderTargets. */
export function installTargets<R extends TextureRecord, B>(
  engine: Engine2D, renderer: Renderer2D<R, B>, textures: Map<Texture2D, R>, checkOpen: () => void,
  checkSize: (width: number, height: number, maximum: number) => void, ownedTarget: (target: Texture2D) => R,
  ownedScene: (scene: Scene2D) => DrawScene<R, B>,
  drawTo: (scene: DrawScene<R, B>, camera: Camera2D, width: number, height: number, target: R) => void,
): () => void {
  const canvasLimit = renderer.maxCanvasSize;
  let idleCapture: R | undefined, destroyed = false;
  const methods: Pick<Engine2D, 'createRenderTarget' | 'resizeRenderTarget' | 'capture'> = {
    createRenderTarget(width, height) {
      checkOpen();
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
      target ??= renderer.makeTexture(width, height, true);
      let reusable = false;
      try {
        drawTo(drawScene, camera, width, height, target);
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
  };
  Object.assign(engine, methods);
  return () => { destroyed = true; idleCapture = undefined; };
}
