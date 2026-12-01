# Input

Keyboard, pointer (mouse, pen and touch), gamepad and touch controls, read once per frame and mapped to named actions; a look helper for first- and third-person cameras; the orbit camera of `zorzajs` for viewers and editors; gestures; ray picking without a physics engine; and recording and replay. For someone wiring controls to a game.

The module is `src/input/index.ts`. It depends on `core` only, so it works with or without the renderer, and everything in it is allocation-free per frame (listeners allocate only what the browser hands them).

## Frame semantics

DOM listeners append raw records to a queue. `input.beginFrame(now)` applies them in order and writes one stable snapshot that everything reads until the next `beginFrame`. A press and a release inside one frame are both applied, so `pressed` and `released` are each true for exactly one frame.

```ts
import { createInput, createActionMap, createLook, Key } from '../../src/input/index.ts';

const input = createInput({ element: canvas });     // pointer and wheel target; keyboard and focus events come from the window

const map = createActionMap(input);
const play = map.context('gameplay');
const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });
const move = map.action('move', { kind: 'axis2', context: play });
const jump = map.action('jump', { context: play });
const pause = map.action('pause', { context: play });
map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
map.bind(move, 'PadLStick');
map.bind(jump, 'Space');
map.bind(jump, 'PadA');
map.bind(pause, 'Escape');
const look = createLook(input, { lockOnClick: true });

engine.start(scene, camera, (dt) => {
  input.beginFrame(performance.now());            // first thing in the frame
  const mx = map.x(move), my = map.y(move);       // -1..1, y is up
  if (map.pressed(jump)) player.jump();
  if (map.pressed(pause)) map.enable(menu, true);
  camera.target[0] = player.x;                    // yaw and pitch from the look helper
  player.heading = look.yaw;
  // ...
});
```

`createInput` takes `InputOptions`; the useful ones:

| Option | Default | Meaning |
| --- | --- | --- |
| `element` | none | Pointer and wheel target, usually the canvas. Omit it for keyboard and gamepad only, or for a replay. |
| `fixedStep` | `false` | Latch edges for a fixed-timestep simulation; call `input.beginTick()` at the start of every tick. Held and axis values are the same in every tick of a frame; edges go to the first tick only and carry over when a frame runs none. |
| `preventContextMenu`, `preventWheel` | `true` | Suppress the browser menu and page scrolling or zooming over the element. |
| `preventKeys` | `'bound'` | Prevent the browser action of keys bound in an enabled action context; `'all'` or `'none'`. |
| `touchAction`, `capture`, `coalesced`, `focusOnPointerDown` | `true` | Set `touch-action: none` on the element, capture the pointer on press so drags continue outside it, read coalesced pointer samples, and focus the element on press. |
| `uiSelector` | `DEFAULT_UI_SELECTOR` | A CSS selector for elements that own the keyboard when focused and whose pointer events are not game input. The default matches `input`, `textarea`, `select`, `button`, content-editable elements, `[role="textbox"]` and any element marked `data-input-ui`, so a custom widget can opt in. Typing in a DOM text field does not trigger gameplay. |
| `events`, `samples`, `pointers` | 1024, 1024, 16 | Queue capacities per frame. `input.stats.dropped` counts what did not fit. |
| `pads` | defaults | Gamepad settings (dead zones). |

Per-frame values that are not edges (mouse and wheel motion, look deltas, gestures, hover and drag) are not latched in fixed-step mode: read them once per frame, or bind wheel steps to button actions (`WheelUp`, `WheelDown`), whose edges are.

## Reading devices directly

```ts
if (input.keyboard.held(Key.KeyW)) ...      // held for gameplay: false while a DOM field has focus or the keyboard is claimed
input.keyboard.pressed(Key.Space)
input.keyboard.rawHeld(Key.KeyW)            // physical state, ignoring focus and claims
input.mouse.x, input.mouse.y, input.mouse.ndcX, input.mouse.dx, input.mouse.scrollY
input.mouse.pressed(0)                      // button 0 is left
input.pads.stickX(-1, 0)                    // -1: the pad with the larger deflection; stick 0 is left
input.pads.pressed(0, 0)
input.pads.rumble(0, 0.6, 0.2, 200)         // strong, weak, ms
input.pointers                              // every pointer: mouse, pen and touches, in typed arrays
```

Keys are named by `KeyboardEvent.code` through `Key` (resolve at load; queries take the integer). `input.claim(CLAIM_KEYBOARD)` and `input.release(...)` hand a device class to something else (a text box, a menu) so gameplay stops seeing it; `CLAIM_POINTER`, `CLAIM_GAMEPAD` and `CLAIM_ALL` are the others.

## Actions

An action is a named button, 1D axis (`kind: 'axis'`) or 2D axis (`'axis2'`) bound to any mix of controls. Bind with a text spec, so defaults, rebinding and saved settings use one form.

| Spec | Meaning |
| --- | --- |
| `KeyW`, `Space`, `ShiftLeft`, `Shift` | A key by `KeyboardEvent.code`; `Shift`, `Control`, `Alt` and `Meta` mean either side. |
| `MouseLeft`, `MouseRight`, `Pointer` | Mouse buttons; the primary pointer contact (left button, pen tip or touch). |
| `WheelUp`, `WheelDown`, `WheelX`, `WheelY` | Wheel pulses, and the signed wheel in notches. |
| `MouseX`, `MouseY`, `MouseDelta` | Movement in CSS px this frame. |
| `PadA`, `PadLB`, `PadRT`, `PadStart`, `PadLStick`, `PadLX`, `PadLY+` | Standard gamepad buttons, sticks and axes (a `+` or `-` takes one half). `@1` after a name picks a pad. |
| `Touch:name` | A touch control you declared. |
| `Control+KeyS`, `PadLB+PadA` | Modifiers: every control before the last must be held. |
| `2d(KeyW,KeyS,KeyA,KeyD)`, `1d(KeyQ,KeyE)` | Composite axes from up, down, left, right, or negative and positive. |

`map.bind(action, spec, options?)` takes `BindingOptions`: `scale`, `invert`, `invertX`, `invertY`, `deadZone`, `pressPoint`, `normalize`. An invalid spec throws, at load.

Query with `pressed`, `released`, `active`, `value`, `x`, `y`, `tapped`, `doubleTapped`, `longPressed` and `heldTime`. An action's `interaction` (`'press'`, `'tap'`, `'doubleTap'`, `'hold'`, `'longPress'`) decides what `pressed` means, with `tapTime`, `doubleTapTime` and `holdTime` in seconds.

**Contexts** layer the bindings. They are evaluated from the highest priority down; a binding that fires takes its controls away from lower contexts (`consume`), an `exclusive` context blocks everything below it, `block` blocks device classes. The key that opens a menu does not also trigger the menu's own binding on the next frame.

**Rebinding and saving.** `map.setBinding(action, slot, spec, { policy })` replaces a binding and reports conflicts (`'allow'`, `'reject'`, `'swap'`, `'replace'`); `map.capture(action, slot)` listens for the next input and binds it; `map.conflicts(action)` and `map.allConflicts()` list bindings that would fire together; `map.save()` returns the bindings that differ from the declared defaults as small JSON, and `map.load(saved)` applies them, returning what it skipped.

## Look

`createLook(input, options)` turns pointer lock, mouse drag, a gamepad stick and a touch zone into `look.yaw` and `look.pitch` (and per-frame `yawDelta` and `pitchDelta`), the same whichever device moves them. Yaw turns about +Y, positive to the left; pitch positive looks up; yaw 0 and pitch 0 look down -Z. `look.forward(out)` writes the unit view direction.

Pointer lock may be refused, and in a sandboxed frame without the permission it always is. The helper requests the lock inside a user gesture (a click on the element by default, `lockOnClick`), and when the lock is refused with a message that names the block it gives up for the session (`look.lockAvailable === false`) and drag takes over, with the same sensitivity, so your code never branches on whether the lock exists. Options: `mouseSensitivity`, `touchSensitivity`, `invertX`, `invertY`, `stickYawRate`, `stickPitchRate`, `pitchMin`, `pitchMax`, `dragButtons`, `touchZone`, `pointerLock`, and more ([`src/input/look.ts`](../../src/input/look.ts)).

## Orbit camera controls

For a viewer, an editor or a strategy camera: yaw, pitch and distance around a target point, driven by the mouse, touch and the wheel. It is in `zorzajs` (`src/scene/orbit.ts`), not in this module, and listens to the element itself; it needs no `createInput`.

```ts
import { applyOrbit, attachOrbit, createOrbit, focusOrbit, updateOrbit } from 'zorzajs';

const orbit = createOrbit(0.6, 0.35, 12, { damping: 0.08, inertia: 0.25, zoomToCursor: true, maxPitch: 1.2 });
orbit.target.set([0, 1, 0]);
const detach = attachOrbit(orbit, canvas);       // detach() removes every listener

engine.start(scene, camera, (dt) => {
  updateOrbit(orbit, dt);                        // eases input and glides; returns false once at rest
  applyOrbit(orbit, camera);
});

// Double-click a unit: move there and frame it, eased over the damping time.
focusOrbit(orbit, unit.x, unit.y, unit.z, unit.radius / Math.sin(camera.fovY / 2));
```

Left-drag or one finger rotates; right-drag, Shift-drag or two fingers pan, so the point under the cursor follows it; the wheel, middle-drag or a pinch zoom, towards the cursor with `zoomToCursor`. `damping` (seconds) eases input in and lets the camera glide to a stop; `inertia` (seconds, longer than `damping`) lets a flick glide on at the speed it was released with. Both are frame-rate independent. With both at 0, the defaults, input moves the pose in the event handler and `updateOrbit` is not needed, which is how the orbit worked before it had them. The pose fields (`yaw`, `pitch`, `distance`, `target`) can be written at any time and move the camera at once; `stopOrbit` drops motion still due. Limits: `minDistance`/`maxDistance`, `minPitch`/`maxPitch`, `minYaw`/`maxYaw` and the box `minTarget`/`maxTarget`. Keys are off by default: `enableKeys = true` makes the arrows rotate, Shift and an arrow pan and `+`/`-` zoom, on the element (give the canvas a `tabindex`) or on the `keyTarget` passed to `attachOrbit`, such as `window`. Every field, and how three.js's `OrbitControls` and Babylon's `ArcRotateCamera` settings map onto them, is in the [API reference](../reference/api-reference.md#orbit-camera).

## Touch controls and gestures

```ts
import { createTouchControls, createTouchOverlay, createGestures } from '../../src/input/index.ts';

const touch = createTouchControls(input);
touch.stick('move', { x: 0.12, y: 0.82, radius: 56 });              // normalised position in the safe area, y down
touch.button('jump', { x: 0.9, y: 0.84, radius: 38, label: 'Jump' });
map.bind(move, 'Touch:move');
map.bind(jump, 'Touch:jump');
createTouchOverlay(touch, input, document.getElementById('stage')!);   // optional: draws the controls on a canvas

const gestures = createGestures(input);
// per frame: gestures.tap, doubleTap, longPress, dragging, pinching, scale, rotation, panX, zoom ...
```

Touch controls are shown after a touch and hidden after mouse or keyboard input (`visibility: 'auto'`). Gestures report tap, double tap, long press, drag and a two-finger pinch with scale, rotation and pan; a recognised drag or pinch takes its pointers (`claim`, default true) so the look helper does not also turn the view.

## Picking

Picking is a world-space ray from a pointer and a camera, tested against shapes held in typed arrays. No physics engine is involved; it suits board and puzzle games and selecting things.

```ts
import { addBox, addSphere, createDrag, createHover, createPickList } from '../../src/input/index.ts';
import { updateCamera } from '../../src/engine.ts';

const list = createPickList(64);
addBox(list, 10, -0.5, 0, -0.5, 0.5, 1, 0.5);        // id 10: min xyz, max xyz
addSphere(list, 11, 2, 0.5, 0, 0.5);                  // id 11: centre, radius
const hover = createHover(input, list);
const drag = createDrag(input, list, { plane: 'horizontal' });

// per frame, after input.beginFrame():
updateCamera(camera, input.width / input.height);     // fresh invViewProj
hover.update(camera.invViewProj);
drag.update(camera.invViewProj);
if (hover.changed) highlight(hover.id, hover.left);   // -1 means none
if (drag.moved) scene.setPosition(crate, startX + drag.offset[0], 0, startZ + drag.offset[2]);
```

Shapes are spheres, boxes, oriented boxes and planes (`addSphere`, `addBox`, `addObb`, `addPlane`, with `setSphere`, `setBox` and `setObb` to move them) and carry a caller id and a layer mask. `rayFromCamera(out, input, slot, camera)`, `rayFromCss` and `rayFromNdc` make rays for your own tests, and `pick(list, ray, hit, mask)` and the `raycast*` functions test them. Drags run through `DRAG_IDLE`, `DRAG_PRESSED` and `DRAG_DRAGGING` with the edges `clicked`, `started`, `moved`, `dropped` and `cancelled`, and `Escape` cancels.

A scene instance is not in a pick list. Keep a shape per thing you want to pick, and move it with the thing.

## Recording and replay

Every input can be recorded and replayed deterministically, for tests and for bug reports:

```ts
import { createRecorder, recordingBytes } from '../../src/input/index.ts';

const rec = createRecorder();               // 4 MiB by default
input.record(rec);
// ... play ...
input.stopRecording();
const bytes = recordingBytes(rec).slice();

const headless = createInput({ element: null, window: null, document: null, navigator: null, resizeObserver: null, width: 1280, height: 720, timing: false });
headless.replay(bytes, { onEnd: () => console.log(headless.stateHash()) });
```

`input.stateHash()` hashes the input state, so two runs of the same recording can be compared. `InputScript` builds recordings by hand, frame by frame, for tests, benchmarks and self-driving pages (load-time code: it allocates freely).

`input.stats` is a preallocated record: events applied and dropped, queue high-water mark, pointers, gamepads, keys held, claims, lock state and the CPU time of `beginFrame`.

## The input test page

`examples/input/index.html` shows keys and buttons, pointer trails with coalesced samples, gamepads, the sample action mapping, the look helper, touch controls, gestures and picking against a small scene drawn on a 2D canvas. `?script=1` drives it from a recorded sequence and checks the result; run it with `tools/shot.ts` ([GPU testing](../development/gpu-testing.md)). `lock=click` requests pointer lock on every click.
