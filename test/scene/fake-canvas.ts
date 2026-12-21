// The canvas the camera-control tests listen on: listeners, pointer capture, size and style.

type Listener = (e: object) => void;

export class FakeTarget {
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, fn: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void { this.listeners.get(type)?.delete(fn); }
  get listenerCount(): number { let n = 0; for (const s of this.listeners.values()) n += s.size; return n; }
  dispatch(type: string, init: Record<string, unknown> = {}): { defaultPrevented: boolean } {
    const e = { type, defaultPrevented: false, preventDefault(): void { e.defaultPrevented = true; }, timeStamp: 0, ...init };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
    return e;
  }
}

export class FakeCanvas extends FakeTarget {
  clientWidth = 800;
  clientHeight = 600;
  readonly style = { touchAction: 'auto' };
  readonly captured = new Set<number>();
  setPointerCapture(id: number): void { this.captured.add(id); }
  releasePointerCapture(id: number): void { this.captured.delete(id); }
  hasPointerCapture(id: number): boolean { return this.captured.has(id); }
  get element(): HTMLElement { return this as unknown as HTMLElement; }

  /** A pointer event at (x, y) from the canvas's top-left corner, which is at client (0, 0). */
  pointer(type: string, x: number, y: number, more: Record<string, unknown> = {}): void {
    this.dispatch(type, { clientX: x, clientY: y, offsetX: x, offsetY: y, pointerId: 1, pointerType: 'mouse', button: 0, movementX: 0, movementY: 0, ...more });
  }

  drag(x0: number, y0: number, x1: number, y1: number, more: Record<string, unknown> = {}, steps = 4): void {
    this.pointer('pointerdown', x0, y0, more);
    for (let i = 1; i <= steps; i++) this.pointer('pointermove', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, more);
    this.pointer('pointerup', x1, y1, more);
  }
}
