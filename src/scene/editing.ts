// Package entry of `zorzajs/editing`: selecting objects with a screen rectangle, outlining a selection and moving it
// with a transform gizmo.
// Nothing of it is part of `zorzajs`.

export { createRectSelection, selectRect, type BlockMember, type RectQuery, type RectSelection } from './selection-rect.ts';
export {
  createGizmo, type Gizmo, type GizmoCanvas, type GizmoChange, type GizmoOptions, type GizmoSnap, type GizmoSpace,
} from './gizmo.ts';
export type { GizmoHandle, GizmoMode } from './gizmo-handles.ts';
export {
  applyTransform, createTransform, readTransform, type GizmoMember, type GizmoObject, type GizmoTransform,
} from './gizmo-target.ts';
export type { EditingCanvas } from './editing-view.ts';
export { createOutline, type Outline, type OutlinePick, type OutlineSet, type OutlineStyle, type Selectable } from './outline.ts';
