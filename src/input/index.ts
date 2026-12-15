// Input module: devices sampled once per frame, actions, look, touch controls,
// gestures, picking, recording and replay. See input.ts for frame semantics.

export {
  CLASS_GAMEPAD, CLASS_KEYBOARD, CLASS_POINTER, CLASS_TOUCH, CONTROL_COUNT, CONTROL_PRESSED, CONTROL_RELEASED,
  CTRL_KEY_BASE, CTRL_MOUSE_BASE, CTRL_MOUSE_X, CTRL_MOUSE_Y, CTRL_PAD_BASE, CTRL_POINTER, CTRL_TOUCH_BASE,
  CTRL_WHEEL_DOWN, CTRL_WHEEL_LEFT, CTRL_WHEEL_RIGHT, CTRL_WHEEL_UP, CTRL_WHEEL_X, CTRL_WHEEL_Y, KEY_ALT, KEY_CAPACITY,
  KEY_CODES, KEY_CONTROL, KEY_META, KEY_SHIFT, Key, MASK_ALL_POINTERS, MASK_MOUSE, MASK_PEN, MASK_TOUCH, MAX_PADS,
  MOUSE_BACK, MOUSE_BUTTONS, MOUSE_FORWARD, MOUSE_LEFT, MOUSE_MIDDLE, MOUSE_RIGHT, OWNER_DRAG, OWNER_GESTURES,
  OWNER_LOOK, OWNER_NONE, OWNER_TOUCH_CONTROLS, OWNER_USER, PAD_A, PAD_AXIS_NAMES, PAD_AXIS_SLOTS, PAD_B,
  PAD_BUTTON_NAMES, PAD_BUTTON_SLOTS, PAD_CONTROL_STRIDE, PAD_DOWN, PAD_HOME, PAD_LB, PAD_LEFT, PAD_LS, PAD_LT, PAD_LX,
  PAD_LY, PAD_RB, PAD_RIGHT, PAD_RS, PAD_RT, PAD_RX, PAD_RY, PAD_SELECT, PAD_START, PAD_TOUCHPAD, PAD_UP, PAD_X, PAD_Y,
  POINTER_MOUSE, POINTER_PEN, POINTER_TOUCH, TOUCH_CONTROL_SLOTS, buttonsToMask, controlClass, isModifierKey, keyIndex,
  keyIndexOrRegister, keyName, padAxisControl, padButtonControl, virtualModifierOf, type KeyCodeName,
} from './codes.ts';
export {
  createInput, CLAIM_ALL, CLAIM_GAMEPAD, CLAIM_KEYBOARD, CLAIM_POINTER, GESTURE_KEY_DOWN, GESTURE_POINTER_DOWN, GESTURE_POINTER_UP,
  WHEEL_LINE_PX, WHEEL_NOTCH_PX,
  type GestureHook, type Input, type InputOptions, type InputProcessor, type KeyboardView, type MouseView, type PadView,
} from './input.ts';
export {
  EV_BLUR, EV_CONTEXT_MENU, EV_FOCUS, EV_KEY_DOWN, EV_KEY_UP, EV_LOCK_CHANGE, EV_LOCK_ERROR, EV_PTR_CANCEL, EV_PTR_DOWN,
  EV_PTR_LEAVE, EV_PTR_MOVE, EV_PTR_SAMPLE, EV_PTR_UP, EV_RESIZE, EV_TEXT_FOCUS, EV_VISIBILITY, EV_WHEEL,
  LOCK_ERR_BLOCKED, LOCK_ERR_NONE, LOCK_ERR_NOT_SUPPORTED, LOCK_ERR_OTHER, LOCK_ERR_SECURITY, LOCK_ERR_UNAVAILABLE,
  MOD_ALT, MOD_CTRL, MOD_KNOWN, MOD_META, MOD_SHIFT,
  P_BUTTON, P_BUTTONS, P_HEIGHT, P_MODIFIERS, P_MOVE_X, P_MOVE_Y, P_PRESSURE, P_PRIMARY, P_TILT_X, P_TILT_Y, P_TWIST, P_TYPE, P_WIDTH,
  P_X, P_Y, PAYLOAD, POINTER_FIELDS, push as pushInputEvent, type EventQueue as InputEventQueue,
} from './queue.ts';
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
  createActionMap, partNames, ACTION_AXIS, ACTION_AXIS2, ACTION_BUTTON, EDGE_DOUBLE_TAP, EDGE_LONG_PRESS, EDGE_PRESSED, EDGE_RELEASED,
  EDGE_TAP,
  type ActionKind, type ActionMap, type ActionOptions, type BindingItem, type BindingOptions, type CaptureOptions, type CaptureState,
  type Conflict, type ConflictPolicy, type ContextOptions, type Interaction, type RebindResult, type SavedBindings,
} from './actions.ts';
export { parseBinding, parseControl, type ControlRef, type DimsResolver, type NamedResolver, type ParsedBinding } from './binding-spec.ts';
export {
  createLook, LOOK_DRAG, LOOK_MOUSE, LOOK_STICK, LOOK_TOUCH, type LockState, type Look, type LookOptions,
} from './look.ts';
export {
  createTouchControls, createTouchOverlay, readSafeArea, TOUCH_BUTTON, TOUCH_STICK,
  type TouchButtonOptions, type TouchControls, type TouchControlsOptions, type TouchOverlay, type TouchStickOptions,
} from './touch-controls.ts';
export { createGestures, type GestureOptions, type Gestures } from './gestures.ts';
export {
  addBox, addObb, addPlane, addSphere, createDrag, createHit, createHover, createPickList, pick, raycastBoxes, raycastObbs,
  raycastPlanes, raycastSpheres, rayFromCamera, rayFromCss, rayFromNdc, rayFromPointer, resetHit, setBox, setObb, setSphere,
  DRAG_DRAGGING, DRAG_IDLE, DRAG_PRESSED, SHAPE_STRIDE,
  SHAPE_BOX as PICK_SHAPE_BOX, SHAPE_OBB as PICK_SHAPE_OBB, SHAPE_PLANE as PICK_SHAPE_PLANE, SHAPE_SPHERE as PICK_SHAPE_SPHERE,
  type Drag, type DragOptions, type Hit, type Hover, type PickList,
} from './picking.ts';
