# Input

`zorzajs/input` snapshots keyboard, pointer, gamepad, touch, and gesture state once per frame without allocating. It works with or without the renderer (the orbit camera lives in `zorzajs` itself).

## Frame snapshots and action maps

DOM listeners append raw events into a queue. Calling `input.beginFrame()` at the top of your update applies them in order into one consistent snapshot, so `pressed` and `released` stay true for exactly one frame.

```ts
import { createActionMap, createInput, createLook } from 'zorzajs/input';

const input = createInput({ element: canvas });
const map = createActionMap(input);

const play = map.context('gameplay');
const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });

const move = map.action('move', { kind: 'axis2', context: play, bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'PadLStick'] });
const jump = map.action('jump', { context: play, bindings: ['Space', 'PadA'] });
const pause = map.action('pause', { context: play, bindings: ['Escape'] });

const look = createLook(input, { lockOnClick: true });

engine.start(scene, camera, () => {
  input.beginFrame();
  const mx = map.x(move), my = map.y(move); // -1..1, +y is up
  if (map.pressed(jump)) player.jump();
  if (map.pressed(pause)) map.enable(menu, true);
  player.heading = look.yaw;
});
```

`createInput` defaults to `preventContextMenu`, `preventWheel`, `touchAction`, `capture`, `coalesced`, and `focusOnPointerDown` all on, `preventKeys: 'bound'`, and per-frame queue capacities of `1024` events, `1024` samples, and `16` pointers.

> [!TIP]
> If your simulation runs on a fixed accumulator, pass `fixedStep: true` to `createInput` and call `input.beginTick()` per tick so button press/release edges are never missed or double-fired. Any focused element matching `uiSelector` (inputs, textareas, selects, buttons, contenteditable, `[role="textbox"]`, `[data-input-ui]`) automatically keeps typing and clicks out of gameplay.

If you'd rather read devices directly or temporarily claim a device for a menu:

```ts
import { CLAIM_KEYBOARD, Key } from 'zorzajs/input';

if (input.keyboard.held(Key.KeyW)) { /* false while a DOM input or claim owns keyboard */ }
input.keyboard.pressed(Key.Space);
input.mouse.x; input.mouse.ndcX; input.mouse.dx; input.mouse.scrollY; input.mouse.pressed(0);
input.pads.stickX(-1, 0); // -1 picks the most-deflected pad; stick 0 is left
input.pads.rumble(0, 0.6, 0.2, 200);
input.claim(CLAIM_KEYBOARD); // also CLAIM_POINTER, CLAIM_GAMEPAD, CLAIM_ALL
```

### Binding specs, contexts, and rebinding

| Spec | Meaning |
| --- | --- |
| `KeyW`, `Space`, `ShiftLeft`, `Shift` | Keyboard codes (`Shift`, `Control`, `Alt`, `Meta` match either side) |
| `MouseLeft`, `MouseRight`, `Pointer` | Mouse buttons or primary pointer contact |
| `WheelUp`, `WheelDown`, `WheelX`, `WheelY` | Wheel pulses or signed notch deltas |
| `MouseX`, `MouseY`, `MouseDelta` | Pointer delta in CSS pixels |
| `PadA`, `PadLB`, `PadRT`, `PadLStick`, `PadLY+` | Standard gamepad controls (`@1` selects pad index) |
| `Touch:name` | Registered virtual touch control |
| `Control+KeyS`, `PadLB+PadA` | Chorded modifiers |
| `2d(KeyW,KeyS,KeyA,KeyD)`, `1d(KeyQ,KeyE)` | Composite axes |

Query actions with `pressed`, `released`, `active`, `value`, `x`, `y`, `tapped`, `doubleTapped`, `longPressed`, and `heldTime`. Higher-priority contexts consume controls (`consume`) or block lower contexts (`exclusive`). For settings screens, use `map.setBinding(action, slot, spec, { policy })`, `map.capture(action, slot)`, `map.conflicts(action)`, `map.save()`, and `map.load(saved)`.

## Look helper and orbit camera

`createLook(input, options)` unifies pointer lock, mouse drag, gamepad stick, and touch drag into `look.yaw`, `look.pitch`, `yawDelta`, `pitchDelta`, and `look.forward(out)` (`+yaw` left, `+pitch` up, `0,0` looks down `-Z`). If pointer lock is blocked (common in sandboxed iframes), `createLook` sets `look.lockAvailable = false` and falls back to drag using the same sensitivity, so your game code doesn't need to branch.

For viewers, editors, or strategy cameras, `zorzajs` also exports a standalone orbit controller that listens to the canvas itself (no `createInput` needed):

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
  updateOrbit(orbit, dt); // frame-rate independent easing and flick glide
  applyOrbit(orbit, camera);
});

// Frame a sphere of radius r:
focusOrbit(orbit, x, y, z, r / Math.sin(camera.fovY / 2));
```

Left-drag or one finger orbits; right-drag, Shift-drag, or two fingers pan; wheel, middle-drag, or pinch zooms. Turn on `enableKeys: true` for arrow rotation, Shift+arrow pan, and `+`/`-` zoom, and call `stopOrbit(orbit)` to halt momentum. Full field table: [Orbit camera](../reference/api/engine-and-scene.md#orbit-camera).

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

## Ray picking without physics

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

Move shapes with `setBox`, `setSphere`, and `setObb`, or cast custom rays with `rayFromCamera`, `rayFromCss`, `rayFromNdc`, and `pick(list, ray, hit, mask)`.

To hit the triangles a scene draws, with the instance and the UV under the pointer, give the same rays to `scene.pick` ([Mesh picking](../reference/api/engine-and-scene.md#mesh-picking)).

`addPlane` picks both sides of `dot(n, p) + d = 0`. For the surface of a physics `halfSpace`, give `addPlane` the same unit normal and the negative of the half-space offset as `d`.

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

Use `InputScript` to author deterministic input scripts for automated tests (`examples/input/index.html?script=1`).
