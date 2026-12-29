// Where a pointer is on a control's element, in the element's own CSS pixels, however a transform or zoom scales the
// element or a holder of it.

/** The element locate() measures against. */
export interface PlacedElement {
  getBoundingClientRect(): { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  readonly clientLeft?: number;
  readonly clientTop?: number;
}

/** Both sizes and all four sides of the rectangle agree, within half a pixel on the screen. */
function fills(child: PlacedElement, element: PlacedElement, r: ReturnType<PlacedElement['getBoundingClientRect']>): boolean {
  if (child.clientWidth !== element.clientWidth || child.clientHeight !== element.clientHeight) return false;
  const c = child.getBoundingClientRect();
  return Math.abs(c.left - r.left) <= 0.5 && Math.abs(c.top - r.top) <= 0.5 && Math.abs(c.width - r.width) <= 0.5 && Math.abs(c.height - r.height) <= 0.5;
}

/** What the last locate() found: x and y from the element's padding corner, as offsetX counts them. */
export const at = [0, 0];

/**
 * An event on the element itself has offsetX and offsetY, right under any transform, a turned one included, and so has
 * one on a child that fills it: the same size of its own and the same place on the screen. A child of any other shape
 * counts them from its own corner: there the element's rectangle says how much it is scaled.
 */
export function locate(e: MouseEvent, element: PlacedElement): void {
  const target: unknown = e.target;
  // An event that was never dispatched has no target: by its offsetX where it has one, else by its client position.
  if (target === element || !target && e.offsetX !== undefined) { at[0] = e.offsetX; at[1] = e.offsetY; return; }
  const r = element.getBoundingClientRect();
  if (target && fills(target as PlacedElement, element, r)) { at[0] = e.offsetX; at[1] = e.offsetY; return; }
  // A scale changes the rectangle, not the element's own sizes; offsetX starts inside the border.
  const w = element.offsetWidth ?? element.clientWidth, h = element.offsetHeight ?? element.clientHeight;
  at[0] = (e.clientX - r.left) * (r.width > 0 ? w / r.width : 1) - (element.clientLeft ?? 0);
  at[1] = (e.clientY - r.top) * (r.height > 0 ? h / r.height : 1) - (element.clientTop ?? 0);
}
