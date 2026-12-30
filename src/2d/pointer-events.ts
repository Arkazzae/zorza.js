import type { Camera2D } from './camera.ts';
import type { Engine2D } from './engine.ts';
import { attachPicking } from './pick-index.ts';
import type { Scene2D, DrawScene } from './scene.ts';
import type { Sprite2D } from './sprite-objects.ts';

export interface SpritePointerEvent2D {
  readonly type: 'enter' | 'leave' | 'move' | 'down' | 'up' | 'cancel';
  readonly pointerId: number;
  /** Sprite receiving the event. During a drag this is the sprite pressed. */
  readonly target: Sprite2D;
  /** Current topmost hit, or null when outside the canvas or over empty space. */
  readonly hit: Sprite2D | null;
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
  canvas: HTMLCanvasElement, engine: Engine2D, scene: Scene2D, camera: Camera2D | (() => Camera2D | undefined),
  onEvent: (event: SpritePointerEvent2D, held: Sprite2D | undefined) => void, options: PointerOptions2D = {},
): PointerEvents2D & { receive(event: PointerEvent): void } {
  // Report a missing picking declaration during registration, before installing a listener.
  scene.pick(0, 0);
  // A listener can remove a sprite between any two callbacks, including callbacks for the same DOM event.
  // A sprite object is never reused, so a replacement never inherits a drag.
  type Sprite = Sprite2D;
  const hover = new Map<number, Sprite>(), captured = new Map<number, Sprite>();
  let closed = false;

  function live(sprite?: Sprite | null): Sprite | null {
    return sprite && sprite.alive ? sprite : null;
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
    // The picture lies inside the border, and a transform or zoom scales the rectangle, not the canvas's own sizes.
    const box = canvas.getBoundingClientRect(), { offsetWidth, offsetHeight, clientWidth, clientHeight } = canvas;
    const scaleX = offsetWidth && Math.abs(box.width - offsetWidth) >= 1 ? box.width / offsetWidth : 1;
    const scaleY = offsetHeight && Math.abs(box.height - offsetHeight) >= 1 ? box.height / offsetHeight : 1;
    const width = scaleX !== 1 ? clientWidth : offsetWidth ? box.width - (offsetWidth - clientWidth) : box.width;
    const height = scaleY !== 1 ? clientHeight : offsetHeight ? box.height - (offsetHeight - clientHeight) : box.height;
    const u = width > 0 ? (clientX - box.left - (canvas.clientLeft || 0) * scaleX) / (width * scaleX) : -1;
    const v = height > 0 ? (clientY - box.top - (canvas.clientTop || 0) * scaleY) / (height * scaleY) : -1;
    const view = typeof camera === 'function' ? camera() : camera;
    if (!view) return;
    const viewport = options.viewport;
    const { x, y } = engine.screenToWorld(view, u * (viewport ? viewport.width : width), v * (viewport ? viewport.height : height), { x: 0, y: 0 });
    const cancel = type === 'pointercancel' || type === 'lostpointercapture';
    const hit = !cancel && type !== 'pointerleave' && u >= 0 && u < 1 && v >= 0 && v < 1 ? scene.pick(x, y) : null;
    const previous = hover.get(pointerId);
    const current = hit ?? undefined;
    function emit(type: SpritePointerEvent2D['type'], sprite?: Sprite): void {
      const target = live(sprite);
      if (target && !closed && !scene.destroyed && !engine.lost) {
        onEvent({ type, pointerId, target, hit: live(current), x, y, originalEvent }, held);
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
  return { destroy, receive };
}

/** Only the scene on the canvas listens. A camera change alone leaves its captures intact. */
export function connect(scene: DrawScene, queue: PointerEvent[]): void {
  if (scene.destroyed) return;
  attachPicking(scene);
  const link = scene.link!;
  scene.replay = first => {
    scene.unlisten?.();
    const route = activate(scene, link.canvas as HTMLCanvasElement);
    scene.unlisten = route.destroy;
    if (first) for (const event of queue) route.receive(event);
    queue.length = 0;
  };
  if (link.shown === scene) scene.replay(true);
  else if (link.shown !== undefined) {
    scene.unlisten?.();
    queue.length = 0;
  }
}

function activate(scene: DrawScene, canvas: HTMLCanvasElement) {
  const link = scene.link!;
  // Capture already owns the press and releases it even when the sprite removes itself.
  return listen(canvas, link.engine as Engine2D, scene, () => link.camera, (event, held) => {
    const { target, type, originalEvent, pointerId, x, y } = event;
    if (type === 'cancel') return;
    const click = type === 'up' && held === target && event.hit === target;
    const value = { object: target, pointerId, x, y, button: originalEvent.button };
    const kind = type === 'enter' ? 'pointerover' : type === 'leave' ? 'pointerout' : `pointer${type}` as const;
    const notify = (fn: (e: typeof value) => void) => { if (link.shown === scene && target.alive) fn(value); };
    target.listeners?.get(kind)?.forEach(notify);
    if (click && target.alive) target.listeners?.get('click')?.forEach(notify);
  }, { viewport: link.viewport });
}
