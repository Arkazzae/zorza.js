// Minimal fake DOM for the input tests: event targets that dispatch plain
// objects to listeners, an element with a configurable rect, pointer capture
// and pointer lock, a document with focus and visibility, and gamepads.
import { createInput, type Input, type InputOptions } from '../../src/input/index.ts';

type Fn = (e: any) => void;

export class FakeTarget {
  listeners = new Map<string, Set<Fn>>();
  addEventListener(type: string, fn: Fn): void {
    let s = this.listeners.get(type);
    if (!s) this.listeners.set(type, (s = new Set()));
    s.add(fn);
  }
  removeEventListener(type: string, fn: Fn): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): Record<string, unknown> {
    const e: Record<string, unknown> = { type, target: this, timeStamp: 0, defaultPrevented: false, ...event };
    e.preventDefault = () => { e.defaultPrevented = true; };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
    return e;
  }
  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

export type LockBehaviour = 'grant' | 'security' | 'security-event-first' | 'notsupported-unadjusted' | 'throw' | 'event-only' | 'exited';

export class FakeElement extends FakeTarget {
  rect = { left: 0, top: 0, width: 800, height: 600 };
  styles = new Map<string, string>();
  attributes = new Map<string, string>();
  captured = new Set<number>();
  focusCalls = 0;
  lockRequests: ({ unadjustedMovement?: boolean } | undefined)[] = [];
  lock: LockBehaviour = 'grant';
  fullscreenRequests = 0;
  doc: FakeDocument | null = null;
  tagName = 'CANVAS';
  style = { setProperty: (k: string, v: string) => { this.styles.set(k, v); } };
  getBoundingClientRect() { return { ...this.rect }; }
  setPointerCapture(id: number): void { this.captured.add(id); }
  releasePointerCapture(id: number): void { this.captured.delete(id); }
  focus(): void { this.focusCalls++; if (this.doc) this.doc.activeElement = this; }
  hasAttribute(n: string): boolean { return this.attributes.has(n); }
  setAttribute(n: string, v: string): void { this.attributes.set(n, v); }
  closest(): null { return null; }
  requestFullscreen(): Promise<void> { this.fullscreenRequests++; return Promise.resolve(); }
  requestPointerLock(options?: { unadjustedMovement?: boolean }): Promise<void> | void {
    this.lockRequests.push(options);
    const doc = this.doc;
    const err = (name: string, message: string) => Object.assign(new Error(message), { name });
    switch (this.lock) {
      case 'grant':
        return Promise.resolve().then(() => { if (doc) { doc.pointerLockElement = this; doc.dispatch('pointerlockchange'); } });
      case 'security': {
        // Chrome 158: the promise rejects, then pointerlockerror fires.
        const p = Promise.reject(err('SecurityError', 'Blocked pointer lock on an element because the element\'s frame is sandboxed and the \'allow-pointer-lock\' permission is not set.'));
        p.catch(() => {}).then(() => setTimeout(() => doc?.dispatch('pointerlockerror'), 0));
        return p;
      }
      case 'security-event-first':
        return Promise.resolve().then(() => {
          doc?.dispatch('pointerlockerror');
          throw err('SecurityError', 'sandboxed');
        });
      case 'notsupported-unadjusted':
        if (options?.unadjustedMovement) return Promise.reject(err('NotSupportedError', 'unadjustedMovement is not supported'));
        return Promise.resolve().then(() => { if (doc) { doc.pointerLockElement = this; doc.dispatch('pointerlockchange'); } });
      case 'throw':
        throw err('SecurityError', 'Pointer lock is not allowed in this sandboxed document.');
      case 'exited':
        // A SecurityError that does not name a block: the user escaped, or re-requested too soon.
        return Promise.reject(err('SecurityError', 'The user has exited the lock before this request was completed.'));
      case 'event-only':
        queueMicrotask(() => doc?.dispatch('pointerlockerror'));
        return undefined;
    }
  }
}

/** A DOM control (text field, button) for UI coexistence tests. */
export class FakeControl extends FakeTarget {
  tagName = 'INPUT';
  closest(): this { return this; }
}

export class FakeDocument extends FakeTarget {
  pointerLockElement: unknown = null;
  visibilityState = 'visible';
  activeElement: unknown = null;
  focused = false;
  hasFocus(): boolean { return this.focused; }
  exitPointerLock(): void {
    if (this.pointerLockElement) { this.pointerLockElement = null; this.dispatch('pointerlockchange'); }
  }
}

export class FakeWindow extends FakeTarget {
  devicePixelRatio = 1;
}

export interface FakeButton { pressed: boolean; value: number; touched: boolean }

export class FakeGamepad {
  index: number;
  id = 'Fake pad (STANDARD GAMEPAD)';
  connected = true;
  mapping = 'standard';
  timestamp = 0;
  axes = [0, 0, 0, 0];
  buttons: FakeButton[] = Array.from({ length: 17 }, () => ({ pressed: false, value: 0, touched: false }));
  effects: { type: string; params: Record<string, number> }[] = [];
  vibrationActuator = {
    playEffect: (type: string, params: Record<string, number>) => { this.effects.push({ type, params: { ...params } }); return Promise.resolve('complete'); },
  };
  constructor(index: number) { this.index = index; }
  press(b: number, value = 1): void { this.buttons[b].value = value; this.buttons[b].pressed = value >= 0.5; this.timestamp++; }
}

export class FakeNavigator {
  pads: (FakeGamepad | null)[] = [null, null, null, null];
  calls = 0;
  getGamepads(): (FakeGamepad | null)[] {
    this.calls++;
    return this.pads; // reused: the real browser allocates here, the fake does not
  }
}

export interface Rig {
  el: FakeElement;
  doc: FakeDocument;
  win: FakeWindow;
  nav: FakeNavigator;
  input: Input;
  t: number;
  /** Advances time by `ms` and begins a frame. */
  frame(ms?: number): void;
  key(type: 'keydown' | 'keyup', code: string, extra?: Record<string, unknown>): Record<string, unknown>;
  ptr(type: string, id: number, x: number, y: number, extra?: Record<string, unknown>): Record<string, unknown>;
}

export function rig(options: Partial<InputOptions> = {}, setup?: (r: { el: FakeElement; doc: FakeDocument; win: FakeWindow; nav: FakeNavigator }) => void): Rig {
  const el = new FakeElement(), doc = new FakeDocument(), win = new FakeWindow(), nav = new FakeNavigator();
  el.doc = doc;
  doc.focused = true;
  setup?.({ el, doc, win, nav });
  const clock = { t: 1000 };
  const input = createInput({ element: el, window: win, document: doc, navigator: nav, resizeObserver: null, now: () => clock.t, ...options });
  const r: Rig = {
    el, doc, win, nav, input,
    get t() { return clock.t; },
    set t(v: number) { clock.t = v; },
    frame(ms = 16) { r.t += ms; input.beginFrame(r.t); },
    key(type, code, extra = {}) {
      return win.dispatch(type, { code, key: code.startsWith('Key') ? code.slice(3).toLowerCase() : '', timeStamp: r.t, target: doc.activeElement ?? el, ...extra });
    },
    ptr(type, id, x, y, extra = {}) {
      const buttons = type === 'pointerup' ? 0 : (extra.buttons as number | undefined) ?? (type === 'pointerdown' ? 1 : 0);
      return el.dispatch(type, {
        pointerId: id, pointerType: 'mouse', isPrimary: true, clientX: x + el.rect.left, clientY: y + el.rect.top,
        button: 0, buttons, pressure: buttons ? 0.5 : 0, movementX: 0, movementY: 0, timeStamp: r.t, target: el, ...extra,
      });
    },
  };
  return r;
}

/** Builds a fresh input with no DOM (replays, scripts). */
export function headless(options: Partial<InputOptions> = {}): Input {
  return createInput({ element: null, window: null, document: null, navigator: null, resizeObserver: null, width: 800, height: 600, now: () => 0, ...options });
}
