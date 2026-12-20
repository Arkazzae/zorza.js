export interface Viewport {
  width: number;
  height: number;
  readonly canvas: { readonly width: number; readonly height: number };
  resized?: (() => void) & { listeners: Set<() => void> };
}

export type ResizeListener = (width: number, height: number, pixelWidth: number, pixelHeight: number) => void;

/** Attach only while in use. The dispatcher belongs to the viewport, never to the canvas or a global observer. */
export function watchViewport(view: Viewport, callback: ResizeListener): () => void {
  if (!view.resized) {
    const listeners = new Set<() => void>();
    view.resized = Object.assign(() => {
      for (const update of listeners) {
        if (!view.resized) break;
        update();
      }
    }, { listeners });
  }
  let w = 0, h = 0, pw = 0, ph = 0;
  const notify = () => {
    const { width, height, canvas } = view;
    if (w === width && h === height && pw === canvas.width && ph === canvas.height) return;
    w = width; h = height; pw = canvas.width; ph = canvas.height;
    if (w && h && pw && ph) callback(w, h, pw, ph);
  };
  const remove = () => { view.resized?.listeners.delete(notify); };
  view.resized.listeners.add(notify);
  try { notify(); } catch (error) {
    remove();
    throw error;
  }
  return remove;
}
