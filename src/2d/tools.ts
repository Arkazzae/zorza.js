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

/** Keep the first press and release during the import. Hover traffic must not fill the queue before a click. */
export function bindPointers(scene: DrawScene): void {
  const link = scene.link!, canvas = link.canvas as HTMLCanvasElement;
  const queue: PointerEvent[] = [];
  const save = (event: PointerEvent): void => {
    if ((link.shown === undefined || link.shown === scene) && queue.length < 64) queue.push(event);
  };
  const types = ['pointerdown', 'pointerup', 'pointercancel'] as const;
  const detach = (): void => { for (const type of types) canvas.removeEventListener(type, save); };
  for (const type of types) canvas.addEventListener(type, save);
  scene.unlisten = detach;
  scene.replay = first => { if (!first) queue.length = 0; };
  scene.ready = Promise.all([scene.ready, import('./pointer-events.ts')]).then(([, module]) => module.connect(scene, queue), error => {
    detach();
    scene.unlisten = scene.replay = undefined;
    throw error;
  });
}
