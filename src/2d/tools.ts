import type { Sprite2D } from './sprite-objects.ts';
import type { DrawScene } from './scene.ts';

export interface SpritePointerEvent2D {
  readonly object: Sprite2D;
  /** World coordinates through the camera of the last canvas draw. */
  readonly x: number;
  readonly y: number;
  readonly button: number;
  readonly pointerId: number;
}

export type PointerKind = 'pointerdown' | 'pointerup' | 'pointermove' | 'pointerover' | 'pointerout' | 'click';
export type Listener = (event: SpritePointerEvent2D) => void;

/** Queue input during the first dynamic import, including a complete press and release between frames. */
export function bindPointers(scene: DrawScene): void {
  const canvas = scene.link!.canvas as HTMLCanvasElement;
  const queue: PointerEvent[] = [];
  const save = (event: PointerEvent): void => { queue.push(event); };
  const types = ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'pointerleave'] as const;
  const detach = (): void => { for (const type of types) canvas.removeEventListener(type, save); };
  for (const type of types) canvas.addEventListener(type, save);
  scene.unlisten = detach;
  scene.extras = Promise.all([scene.ready, import('./pointer-events.ts')]).then(([, module]) => {
    if (!scene.destroyed) module.connect(scene, canvas, queue);
  }, error => {
    detach();
    scene.unlisten = undefined;
    throw error;
  });
}
