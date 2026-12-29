// The game's menu over the 3D canvas: a 2D engine of its own on a canvas laid on top, so the menu is drawn by the
// engine's UI and reads the same input as the game.

import { createEngine2D } from '../../../src/2d/index.ts';
import type { ActionMap } from '../../../src/input/index.ts';
import { createMenu, type Locale, type Menu, type MenuItem } from '../../../src/ui/index.ts';

export interface Overlay {
  menu: Menu;
  /** Draws the menu's canvas: call after menu.update(). */
  render(): void;
}

export async function createOverlay(parent: HTMLElement, backend: 'webgpu' | 'webgl2', actions: ActionMap,
  items: readonly MenuItem[], locale: Locale | undefined, width: number, height: number): Promise<Overlay> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  Object.assign(canvas.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none' });
  parent.append(canvas);
  const engine = await createEngine2D(canvas, { backend, text: true, transparent: true });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const scene = engine.createScene({ spriteCapacity: 12, textCapacity: 4, glyphCapacity: 256 });
  const font = engine.createFont({ family: 'sans-serif' });
  const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const menu = createMenu({ actions, items, locale, view: { scene, font, texture, width, height, size: 18, itemWidth: 220 } });
  await scene.ready;
  return { menu, render: () => engine.render(scene, camera) };
}
