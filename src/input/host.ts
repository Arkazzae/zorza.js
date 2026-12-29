// The parts of the DOM the input module touches, as structural types, so the
// module runs unchanged against the browser, against the fakes in
// test/input/, or with no DOM at all (replay, servers, tools).

export type Listener = (event: any) => void;

export interface ListenerTarget {
  addEventListener(type: string, listener: Listener, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: Listener, options?: boolean | EventListenerOptions): void;
}

export interface RectLike { readonly left: number; readonly top: number; readonly width: number; readonly height: number }

export interface StyleLike {
  setProperty(name: string, value: string): void;
}

export interface ElementLike extends ListenerTarget {
  getBoundingClientRect(): RectLike;
  /** The element's own sizes, which a transform or zoom of the page does not change; clientLeft and clientTop are its border. */
  readonly clientWidth?: number;
  readonly clientHeight?: number;
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  readonly clientLeft?: number;
  readonly clientTop?: number;
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
  requestPointerLock?(options?: { unadjustedMovement?: boolean }): Promise<void> | void;
  requestFullscreen?(options?: FullscreenOptions): Promise<void> | void;
  focus?(options?: FocusOptions): void;
  hasAttribute?(name: string): boolean;
  setAttribute?(name: string, value: string): void;
  contains?(other: unknown): boolean;
  readonly style?: StyleLike;
}

export interface InputDocumentLike extends ListenerTarget {
  readonly pointerLockElement?: unknown;
  readonly fullscreenElement?: unknown;
  readonly visibilityState?: string;
  readonly activeElement?: unknown;
  hasFocus?(): boolean;
  exitPointerLock?(): void;
}

export interface WindowLike extends ListenerTarget {
  readonly devicePixelRatio?: number;
}

export interface GamepadButtonLike { readonly pressed: boolean; readonly value: number }

export interface HapticLike {
  playEffect?(type: string, params: Record<string, number>): Promise<unknown>;
  pulse?(value: number, duration: number): Promise<unknown> | boolean;
}

export interface GamepadLike {
  readonly index: number;
  readonly id: string;
  readonly connected: boolean;
  readonly mapping: string;
  readonly timestamp: number;
  readonly axes: ArrayLike<number>;
  readonly buttons: ArrayLike<GamepadButtonLike>;
  readonly vibrationActuator?: HapticLike | null;
  readonly hapticActuators?: ArrayLike<HapticLike>;
}

export interface NavigatorLike {
  getGamepads?(): ArrayLike<GamepadLike | null>;
}

export interface ResizeObserverLike { observe(target: unknown): void; disconnect(): void }
export type ResizeObserverFactory = (callback: () => void) => ResizeObserverLike;

/** Fields read from Pointer Events (a superset of what fakes must provide). */
export interface PointerEventLike {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary?: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly movementX?: number;
  readonly movementY?: number;
  readonly button: number;
  readonly buttons: number;
  readonly pressure?: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly twist?: number;
  readonly width?: number;
  readonly height?: number;
  readonly timeStamp: number;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly target?: unknown;
  readonly cancelable?: boolean;
  getCoalescedEvents?(): ArrayLike<PointerEventLike>;
  preventDefault?(): void;
}

export interface KeyEventLike {
  readonly code: string;
  readonly key?: string;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly timeStamp: number;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly target?: unknown;
  preventDefault?(): void;
}

export interface WheelEventLike {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaZ?: number;
  readonly deltaMode: number;
  readonly ctrlKey?: boolean;
  readonly timeStamp: number;
  readonly target?: unknown;
  preventDefault?(): void;
}

/** Element-like objects that may be DOM controls (see isUiTarget). */
interface Closest { closest?(selector: string): unknown }

/**
 * Focused elements that own the keyboard instead of the game, and pointer targets
 * inside the input element that belong to the page's own UI. `data-input-ui` marks
 * any other element (a custom widget) as UI.
 */
export const DEFAULT_UI_SELECTOR =
  'input,textarea,select,button,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-input-ui]';

/** True when `target` is, or sits inside, an element matching `selector`. */
export function isUiTarget(target: unknown, selector: string): boolean {
  if (target === null || typeof target !== 'object') return false;
  const c = target as Closest;
  if (typeof c.closest !== 'function') return false;
  try {
    return c.closest(selector) !== null;
  } catch {
    return false;
  }
}
