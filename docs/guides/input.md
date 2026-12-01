# Input

Frame-snapshotted keyboard, pointer, gamepad, touch controls, gestures, action maps with layered contexts, look controls, orbit camera, ray picking, and deterministic replay (`zorzajs/input`, plus orbit camera in `zorzajs`).

Every per-frame query is allocation-free and works with or without the renderer.

## Frame model and action maps

DOM listeners push raw events into a queue; `input.beginFrame(now)` applies them once per frame into a stable snapshot so `pressed` and `released` stay true for exactly one frame.

```ts
import { createActionMap, createInput, createLook } from 'zorzajs/input';

const input = createInput({ element: canvas });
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

engine.start(scene, camera, () => {
  input.beginFrame(performance.now());
  const mx = map.x(move), my = map.y(move); // -1..1, +y is up
  if (map.pressed(jump)) player.jump();
  if (map.pressed(pause)) map.enable(menu, true);
  player.heading = look.yaw;
});
```

### `createInput` options

- `element`: pointer/wheel target (omit for keyboard/gamepad-only or headless replay).
- `fixedStep` (`false`): latches button edges across fixed ticks; call `input.beginTick()` per tick.
- `preventContextMenu`, `preventWheel`, `touchAction`, `capture`, `coalesced`, `focusOnPointerDown`: all default `true`.
- `preventKeys`: `'bound'` *(default)*, `'all'`, or `'none'`.
- `uiSelector`: elements matching this CSS selector (default: `input`, `textarea`, `select`, `button`, `contenteditable`, `[role="textbox"]`, `[data-input-ui]`) automatically keep keyboard/pointer focus out of gameplay.
- `events`, `samples`, `pointers`: per-frame capacities (`1024`, `1024`, `16`).

### Direct device queries and claims

```ts
import { CLAIM_KEYBOARD, Key } from 'zorzajs/input';

if (input.keyboard.held(Key.KeyW)) { /* false when a DOM field or claim owns keyboard */ }
input.keyboard.pressed(Key.Space);
input.mouse.x; input.mouse.ndcX; input.mouse.dx; input.mouse.scrollY; input.mouse.pressed(0);
input.pads.stickX(-1, 0); // -1 = most-deflected pad, stick 0 = left
input.pads.rumble(0, 0.6, 0.2, 200);
input.claim(CLAIM_KEYBOARD); // also CLAIM_POINTER, CLAIM_GAMEPAD, CLAIM_ALL
```

### Binding specs, contexts, and rebinding

| Spec | Meaning |
| --- | --- |
| `KeyW`, `Space`, `ShiftLeft`, `Shift` | Keyboard codes (`Shift`/`Control`/`Alt`/`Meta` match either side) |
| `MouseLeft`, `MouseRight`, `Pointer` | Mouse buttons or primary pointer contact |
| `WheelUp`, `WheelDown`, `WheelX`, `WheelY` | Wheel pulses or signed notch deltas |
| `MouseX`, `MouseY`, `MouseDelta` | Pointer motion in CSS pixels |
| `PadA`, `PadLB`, `PadRT`, `PadLStick`, `PadLY+` | Standard gamepad controls (`@1` selects pad index) |
| `Touch:name` | Registered virtual touch control |
| `Control+KeyS`, `PadLB+PadA` | Chorded modifiers |
| `2d(KeyW,KeyS,KeyA,KeyD)`, `1d(KeyQ,KeyE)` | Composite axes |

- Query actions via `pressed`, `released`, `active`, `value`, `x`, `y`, `tapped`, `doubleTapped`, `longPressed`, `heldTime`.
- Higher-priority contexts consume controls (`consume`) or block lower contexts (`exclusive`).
- Rebinding API: `map.setBinding(action, slot, spec, { policy })`, `map.capture(action, slot)`, `map.conflicts(action)`, `map.save()`, `map.load(saved)`.

## Look helper (`createLook`)

Unifies pointer lock, mouse drag, gamepad stick, and touch drag into `look.yaw`, `look.pitch`, `yawDelta`, `pitchDelta`, and `look.forward(out)` (`+yaw` left, `+pitch` up, `0,0` faces `-Z`).

If pointer lock is blocked (common in sandboxed iframes), `createLook` sets `look.lockAvailable = false` and falls back to drag using the same sensitivity, so your game code does not need to branch.

## Orbit camera (`zorzajs`)

Standalone viewer/editor/strategy orbit controller (does not require `createInput`):

```ts
import { applyOrbit, attachOrbit, createOrbit, focusOrbit, updateOrbit } from 'zorzajs';

const orbit = createOrbit(0.6, 0.35, 12, {
  damping: 0.08,
  inertia: 0.25,
  zoomToCursor: true,
  maxPitch: 1.2,
});
const detach = attachOrbit(orbit, canvas);

engine.start(scene, camera, (dt) => {
  updateOrbit(orbit, dt); // frame-rate independent easing & flick glide
  applyOrbit(orbit, camera);
});

// Frame an object of radius r:
focusOrbit(orbit, x, y, z, r / Math.sin(camera.fovY / 2));
```

Left-drag / 1 finger rotates; right-drag / Shift-drag / 2 fingers pan; wheel / middle-drag / pinch zoom. Set `enableKeys: true` for arrow-key rotation, Shift+arrows pan, and `+`/`-` zoom. Call `stopOrbit(orbit)` to halt momentum. Full field table: [Engine and scene API](../reference/api/engine-and-scene.md#orbit-camera).

## Touch controls and gestures

```ts
import { createGestures, createTouchControls, createTouchOverlay } from 'zorzajs/input';

const touch = createTouchControls(input);
touch.stick('move', { x: 0.12, y: 0.82, radius: 56 });
touch.button('jump', { x: 0.9, y: 0.84, radius: 38, label: 'Jump' });
map.bind(move, 'Touch:move');
map.bind(jump, 'Touch:jump');
createTouchOverlay(touch, input, document.getElementById('stage')!); // auto-hides on mouse/key

const gestures = createGestures(input); // tap, doubleTap, longPress, dragging, pinching, scale, rotation, panX
```

## Ray picking (without physics)

Test pointer rays against typed-array spheres, boxes, OBBs, and planes:

```ts
import { updateCamera } from 'zorzajs';
import { addBox, addSphere, createDrag, createHover, createPickList } from 'zorzajs/input';

const list = createPickList(64);
addBox(list, 10, -0.5, 0, -0.5, 0.5, 1, 0.5);
addSphere(list, 11, 2, 0.5, 0, 0.5);

const hover = createHover(input, list);
const drag = createDrag(input, list, { plane: 'horizontal' });

// Per frame after input.beginFrame():
updateCamera(camera, input.width / input.height);
hover.update(camera.invViewProj);
drag.update(camera.invViewProj);
if (hover.changed) highlight(hover.id, hover.left);
if (drag.moved) scene.setPosition(crate, startX + drag.offset[0], 0, startZ + drag.offset[2]);
```

Update moving pick shapes with `setBox`, `setSphere`, and `setObb`. For custom raycasts use `rayFromCamera`, `rayFromCss`, `rayFromNdc`, and `pick(list, ray, hit, mask)`.

## Recording and replay

```ts
import { createRecorder, recordingBytes } from 'zorzajs/input';

const rec = createRecorder(); // 4 MiB default
input.record(rec);
// ... play ...
input.stopRecording();
const bytes = recordingBytes(rec).slice();

const headless = createInput({ element: null, window: null, document: null, navigator: null, resizeObserver: null, width: 1280, height: 720, timing: false });
headless.replay(bytes, { onEnd: () => console.log(headless.stateHash()) });
```

Use `InputScript` to synthesize deterministic input recordings for automated tests (see `examples/input/index.html?script=1`).
