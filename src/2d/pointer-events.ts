import type { Camera2D } from './camera.ts';
import type { Engine2D } from './engine.ts';
import type { DrawScene, Scene2D } from './scene.ts';

export interface SpritePointerEvent2D {
  readonly type: 'enter' | 'leave' | 'move' | 'down' | 'up' | 'cancel';
  readonly pointerId: number;
  /** Sprite receiving the event. During a drag this is the sprite pressed. */
  readonly target: number;
  /** Current topmost hit, or zero when outside the canvas or over empty space. */
  readonly hit: number;
  /** World position through the current camera. */
  readonly x: number;
  readonly y: number;
  readonly originalEvent: PointerEvent;
}

export interface PointerEvents2D { destroy(): void }

export interface PointerOptions2D {
  /** Live logical CSS dimensions passed to resize, if CSS scales the canvas. */
  viewport?: { width: number; height: number };
  /** Capture a pointer on a sprite press until release or cancellation. Defaults to true. */
  capture?: boolean;
}

const types = ['pointermove', 'pointerdown', 'pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture'] as const;

export function listen(
  canvas: HTMLCanvasElement, engine: Engine2D, scene: Scene2D, camera: Camera2D,
  onEvent: (event: SpritePointerEvent2D) => void, options: PointerOptions2D = {},
): PointerEvents2D {
  // Report a missing picking declaration during registration, before installing a listener.
  scene.pick(0, 0);
  // A listener can remove a sprite between any two callbacks, including callbacks for the same DOM event.
  // Keep the slot alongside the generation-tagged handle so a replacement never inherits a drag.
  type Sprite = { handle: number; slot: number };
  const { handles, spriteSlot } = (scene as DrawScene).tables();
  const hover = new Map<number, Sprite>(), captured = new Map<number, Sprite>();
  let closed = false;

  function live(sprite?: Sprite): number {
    return sprite && handles[sprite.slot] === sprite.handle ? sprite.handle : 0;
  }

  function release(id: number): void {
    captured.delete(id);
    if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
  }

  function destroy(): void {
    if (closed) return;
    closed = true;
    for (const type of types) canvas.removeEventListener(type, receive);
    for (const id of captured.keys()) release(id);
    hover.clear();
  }

  function receive(originalEvent: PointerEvent): void {
    if (closed || scene.destroyed || engine.lost) return destroy();
    try {
      route(originalEvent);
    } finally {
      // A callback can remove a sprite held by several pointers, or destroy the entire scene.
      if (scene.destroyed || engine.lost) destroy();
      else {
        for (const [id, sprite] of captured) if (!live(sprite)) release(id);
        for (const [id, sprite] of hover) if (!live(sprite)) hover.delete(id);
      }
    }
  }

  function route(originalEvent: PointerEvent): void {
    const { pointerId, type, clientX, clientY } = originalEvent;
    const held = captured.get(pointerId);
    if (type === 'lostpointercapture' && !held) return; // Normal release already handled.
    const box = canvas.getBoundingClientRect(), viewport = options.viewport ?? box;
    const u = box.width ? (clientX - box.left) / box.width : -1;
    const v = box.height ? (clientY - box.top) / box.height : -1;
    const { x, y } = engine.screenToWorld(camera, u * viewport.width, v * viewport.height, { x: 0, y: 0 });
    const cancel = type === 'pointercancel' || type === 'lostpointercapture';
    const hit = !cancel && type !== 'pointerleave' && u >= 0 && u < 1 && v >= 0 && v < 1 ? scene.pick(x, y) : 0;
    const previous = hover.get(pointerId);
    const current = !hit ? undefined : previous?.handle === hit ? previous : { handle: hit, slot: spriteSlot(hit) };
    function emit(type: SpritePointerEvent2D['type'], sprite?: Sprite): void {
      const target = live(sprite);
      if (target && !closed && !scene.destroyed && !engine.lost) {
        onEvent({ type, pointerId, target, hit: live(current), x, y, originalEvent });
      }
    }

    if (current !== previous) {
      if (current) hover.set(pointerId, current);
      else hover.delete(pointerId);
      emit('leave', previous);
      emit('enter', current);
    }
    if (closed || scene.destroyed || engine.lost) return;
    if (type === 'pointerdown') {
      if (current && live(current) && options.capture !== false) {
        // Synthetic events and some embedded canvases have no native pointer to capture.
        try { canvas.setPointerCapture?.(pointerId); } catch { /* Route further events delivered to this canvas. */ }
        captured.set(pointerId, current);
      }
      emit('down', current);
    } else if (type === 'pointermove') emit('move', held ?? current);
    else if (type === 'pointerup' || cancel) {
      if (held) release(pointerId);
      if (cancel) emit('cancel', held ?? previous);
      else emit('up', held ?? current);
      if (originalEvent.pointerType === 'touch' && hover.delete(pointerId)) emit('leave', current);
    }
  }

  for (const type of types) canvas.addEventListener(type, receive);
  return { destroy };
}
