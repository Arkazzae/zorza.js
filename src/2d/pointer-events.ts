import type { Camera2D } from './camera.ts';
import type { Engine2D } from './engine.ts';
import type { Scene2D } from './scene.ts';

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
  const hover = new Map<number, number>(), captured = new Map<number, number>();
  let closed = false;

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
    if (scene.destroyed || engine.lost) return destroy();
    const { pointerId, type, clientX, clientY } = originalEvent;
    const held = captured.get(pointerId) ?? 0;
    if (type === 'lostpointercapture' && !held) return; // Normal release already handled.
    const box = canvas.getBoundingClientRect(), viewport = options.viewport ?? box;
    const u = box.width ? (clientX - box.left) / box.width : -1;
    const v = box.height ? (clientY - box.top) / box.height : -1;
    const { x, y } = engine.screenToWorld(camera, u * viewport.width, v * viewport.height, { x: 0, y: 0 });
    const cancel = type === 'pointercancel' || type === 'lostpointercapture';
    const hit = !cancel && type !== 'pointerleave' && u >= 0 && u < 1 && v >= 0 && v < 1 ? scene.pick(x, y) : 0;
    const previous = hover.get(pointerId) ?? 0;
    function emit(type: SpritePointerEvent2D['type'], target: number): void {
      if (target && !closed && !scene.destroyed) onEvent({ type, pointerId, target, hit, x, y, originalEvent });
    }

    if (hit !== previous) {
      if (hit) hover.set(pointerId, hit);
      else hover.delete(pointerId);
      emit('leave', previous);
      emit('enter', hit);
    }
    if (closed || scene.destroyed) return destroy();
    if (type === 'pointerdown') {
      if (hit && options.capture !== false) {
        // Synthetic events and some embedded canvases have no native pointer to capture.
        try { canvas.setPointerCapture?.(pointerId); } catch { /* Route further events delivered to this canvas. */ }
        captured.set(pointerId, hit);
      }
      emit('down', hit);
    } else if (type === 'pointermove') emit('move', held || hit);
    else if (type === 'pointerup' || cancel) {
      if (held) release(pointerId);
      emit(cancel ? 'cancel' : 'up', held || hit || previous);
      if (originalEvent.pointerType === 'touch' && hover.delete(pointerId)) emit('leave', hit);
    }
  }

  for (const type of types) canvas.addEventListener(type, receive);
  return { destroy };
}
