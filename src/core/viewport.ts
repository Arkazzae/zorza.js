import { fail } from './assert.ts';

export interface Viewport {
  width: number;
  height: number;
  readonly canvas: { readonly width: number; readonly height: number };
  check?(): void;
  device?: { readonly lost: boolean };
  resized?: (() => void) & { listeners: Set<() => void>; wake?: () => void };
}

export type ResizeListener = (width: number, height: number, pixelWidth: number, pixelHeight: number) => void;

export const viewports = new WeakMap<object, Viewport>();

/** Reports the current positive CSS and backing size and each change after the engine has applied it. */
export function onResize(engine: { resize(width: number, height: number, dpr: number): void }, callback: ResizeListener): () => void {
  const view = viewports.get(engine);
  if (!view) fail('onResize: the engine was destroyed or is not a Zorza engine');
  view.check?.();
  return listen(view, callback);
}

/** An idle loop also needs a signal before a deferred 3D resize is applied. */
export function listen(view: Viewport, callback: ResizeListener, wake?: () => void): () => void {
  if (!view.resized) {
    const listeners = new Set<() => void>();
    view.resized = Object.assign(() => {
      let failed = false, first: unknown;
      for (const update of listeners) {
        if (!view.resized) break;
        try { update(); }
        catch (error) {
          if (!failed) { failed = true; first = error; }
        }
      }
      if (failed) throw first;
    }, { listeners });
  }
  let w = 0, h = 0, pw = 0, ph = 0;
  const notify = () => {
    const { width, height, canvas } = view;
    if (w === width && h === height && pw === canvas.width && ph === canvas.height) return;
    w = width; h = height; pw = canvas.width; ph = canvas.height;
    if (w && h && pw && ph) callback(w, h, pw, ph);
  };
  const remove = () => {
    view.resized?.listeners.delete(notify);
    if (wake && view.resized?.wake === wake) view.resized.wake = undefined;
  };
  if (wake) view.resized.wake = wake;
  view.resized.listeners.add(notify);
  try { notify(); } catch (error) {
    remove();
    throw error;
  }
  return remove;
}
