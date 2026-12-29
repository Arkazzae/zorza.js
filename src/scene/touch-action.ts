// `touch-action` of an element the camera controls listen on. Several can share one canvas, and each takes its hold in
// any order, so the element's own value is kept here and comes back when the last of them lets go.

const holds = new WeakMap<HTMLElement, { count: number; own: string }>();

/** Sets 'none' on `element`, so the page does not scroll or zoom under a touch drag. Returns the release, to call once. */
export function holdTouchAction(element: HTMLElement): () => void {
  let held = holds.get(element);
  if (held === undefined) holds.set(element, held = { count: 0, own: '' });
  const hold = held;
  if (hold.count++ === 0) hold.own = element.style.touchAction;
  element.style.touchAction = 'none';
  return () => { if (--hold.count === 0) element.style.touchAction = hold.own; };
}
