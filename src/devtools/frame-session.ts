// What the two recorders share: the frame being recorded, who it is for, and how an object's own method is replaced
// and put back.
import type { SceneCore } from '../render/backend.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { rawPass, type RawPass } from './frame-record.ts';
import type { CaptureRequest } from './frame-debugger.ts';

/** The frame being recorded. */
export interface Session {
  /** The scene the frame draws, noted by the debugger's engine wrappers; null when nothing called them. */
  scene: SceneCore | null;
  /** View index being drawn (gpu/view-watch.ts); 0 for a single camera. */
  view: number;
  /** The views whose passes are kept. */
  readonly only: number | 'all';
  readonly passes: RawPass[];
  /** Memory scopes of view lists seen, for labels. */
  readonly scopes: Set<GpuMemory>;
  readonly unavailable: Set<string>;
  /** GPU objects the frame used, for the memory inspector. */
  readonly used: Set<object>;
}

/**
 * Replaces the method `name` of one object with `make(original)` until the returned call, which leaves the object as it
 * found it: its own property back, or none when the method was inherited. A method someone else replaced since stays.
 */
export function override<T extends object, K extends keyof T>(target: T, name: K, make: (original: T[K]) => T[K]): () => void {
  const own = Object.getOwnPropertyDescriptor(target, name);
  const original = target[name];
  const replacement = make((typeof original === 'function' ? original.bind(target) : original) as T[K]);
  Object.defineProperty(target, name, { value: replacement, writable: true, configurable: true, enumerable: own?.enumerable ?? false });
  return () => {
    if (target[name] !== replacement) return;
    if (own) Object.defineProperty(target, name, own);
    else delete target[name];
  };
}

/** A new pass of the view being drawn, numbered as the recording will have it. A view left out is not kept. */
export function openPass(session: Session, label: string, type: RawPass['type']): RawPass {
  const pass = rawPass(session.view, label, type);
  if (session.only === 'all' || session.only === session.view) {
    pass.index = session.passes.length;
    session.passes.push(pass);
  } else pass.index = -1;
  return pass;
}

/** Whether the attachments of `pass` were asked for. */
export function selects(capture: CaptureRequest | undefined, pass: RawPass): boolean {
  if (capture === undefined || pass.index < 0) return false;
  const passes = capture.passes ?? 'all';
  return passes === 'all' || passes.includes(pass.index) || passes.includes(pass.label);
}
