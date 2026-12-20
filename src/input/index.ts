// Input module: devices sampled once per frame, actions, look, touch controls,
// gestures, picking, recording and replay. See input.ts for frame semantics.
// Keys, buttons and devices go by name here; the integer ids and the raw event
// queue are in zorzajs/input/raw.

export {
  KEY_CODES, type DeviceName, type KeyCodeName, type KeyName, type MouseButtonName, type PadAxisName, type PadButtonName,
  type PointerTypeName, type StickName,
} from './codes.ts';
export {
  createInput,
  type ClaimName, type GestureHook, type GestureKind, type Input, type InputOptions, type InputProcessor, type KeyboardView,
  type LockErrorName, type MouseView, type PadView,
} from './input.ts';
export { axialDeadZone, radialDeadZone, defaultPadSettings, type PadSettings, type PadState } from './gamepad.ts';
export type { KeyboardState } from './keyboard.ts';
export type { PointerState, PointerSamples } from './pointer.ts';
export {
  InputScript, createRecorder, clearRecorder, recordingBytes, type PointerScriptOptions, type Recorder,
} from './recorder.ts';
export type { InputStats } from './stats.ts';
export { DEFAULT_UI_SELECTOR, isUiTarget } from './host.ts';
export type {
  ElementLike, GamepadButtonLike, GamepadLike, HapticLike, InputDocumentLike, KeyEventLike, Listener, ListenerTarget,
  NavigatorLike, PointerEventLike, RectLike, ResizeObserverFactory, ResizeObserverLike, StyleLike, WheelEventLike,
  WindowLike,
} from './host.ts';
export {
  createActionMap, partNames,
  type Action, type ActionContext, type ActionKind, type ActionMap, type ActionOptions, type BindingItem, type BindingOptions, type CaptureOptions, type CaptureState,
  type Conflict, type ConflictPolicy, type ContextOptions, type Interaction, type RebindResult, type SavedBindings,
} from './actions.ts';
export {
  createLook, type LockState, type Look, type LookOptions,
} from './look.ts';
export {
  createTouchControls, createTouchOverlay, readSafeArea,
  type TouchButtonOptions, type TouchControls, type TouchControlsOptions, type TouchOverlay, type TouchStickOptions,
} from './touch-controls.ts';
export { createGestures, type GestureOptions, type Gestures } from './gestures.ts';
export {
  addBox, addObb, addPlane, addSphere, createDrag, createHit, createHover, createPickList, pick, raycastBoxes, raycastObbs,
  raycastPlanes, raycastSpheres, rayFromCamera, rayFromCss, rayFromNdc, rayFromPointer, resetHit, screenToPlane, setBox, setObb, setSphere,
  type Drag, type DragState, type PickShapeName, type DragOptions, type Hit, type Hover, type PickList,
} from './picking.ts';
