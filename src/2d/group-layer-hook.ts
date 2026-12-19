import type { Engine2D } from './engine.ts';
import type { Renderer2D } from './renderer.ts';
import type { DrawScene, Texture2D, TextureRecord } from './scene.ts';

/** Offscreen draws get their own projection so a child cannot overwrite its parent's camera. */
export const layerDraws = new WeakMap<Engine2D, (scene: DrawScene, target: Texture2D, projection: Float32Array, upload: boolean) => void>();

/** Effects write straight RGBA directly, without a second resolve surface. */
export const effectTargets = new WeakMap<Engine2D, {
  base: Renderer2D['base'];
  textures: ReadonlyMap<Texture2D, TextureRecord>;
  create(width: number, height: number): Texture2D;
  checkOpen(): void;
}>();
