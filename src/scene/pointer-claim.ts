// The one hook by which another tool takes a pointer before a camera control sees it. Orbit, flight, map and arcball
// controls each have a `claimPointer` option and field of this type, so a transform gizmo works with any of them
// without depending on the order in which listeners were added to the canvas.

/**
 * Asked at every `pointerdown` on a control's canvas, before the control looks at the event. Return true to take
 * the pointer: the control then ignores it until it lifts, and drops any glide or easing still in motion so the view
 * holds still under the tool. Return false to leave the press to the control.
 */
export type PointerClaim = (event: PointerEvent) => boolean;
