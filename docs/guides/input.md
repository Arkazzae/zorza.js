# Input

`zorzajs/input` reads the keyboard, the mouse, gamepads and touch once a frame. Your game asks it questions: is jump pressed in this frame, how far is the stick pushed, has the player clicked a crate.

The shortest program is a cube that moves with the arrow keys, WASD or the left stick of a gamepad. The page needs a `<canvas id="view">` that fills the window.

```ts
import { buildMesh, createEngine, geometry } from 'zorzajs';
import { createActionMap, createInput } from 'zorzajs/input';

async function main() {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
    materials: [{ color: [0.2, 0.55, 1] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3 }],
  });
  const cube = scene.add('cube');
  const camera = engine.createCamera({ position: [0, 6, 8], target: [0, 0, 0] });
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);

  const input = createInput({ element: canvas });
  const map = createActionMap(input);
  const move = map.action('move', { kind: 'axis2', bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', '2d(ArrowUp,ArrowDown,ArrowLeft,ArrowRight)', 'PadLStick'] });

  let x = 0, z = 0;
  engine.start(scene, camera, dt => {
    input.beginFrame();
    x += move.x * 4 * dt;
    z -= move.y * 4 * dt;
    cube.position.set(x, 0, z);
  });
}
main();
```

Three steps make it work:

- `createInput({ element: canvas })` listens to the page. Clicks and touches count when they land on the canvas.
- `map.action('move', …)` makes an action and gives it to you as an object. Its bindings say which keys and sticks drive it.
- `input.beginFrame()` comes first in every frame. It collects everything that happened since the last frame and holds it still for the whole frame. Every read in the frame sees the same state.

The program sizes the canvas once. For a window that changes size, call `engine.resize` again as in the [Quick start](../start/quick-start.md#1-render-a-spinning-crate).

`move.x` and `move.y` go from -1 to 1. `x` is right and `y` is up, so W and the stick pushed forward give a positive `y`. Two keys held together give a diagonal of length 1, so moving diagonally is not faster. Reading an action costs a few nanoseconds and creates no garbage, so read it as often as you like.

## Buttons

A button action has three answers. `pressed` is true in the frame the button went down, and `released` in the frame it came up. `held` is true all the time it is down.

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space', 'PadA'] });
const fire = map.action('fire', { bindings: ['MouseLeft', 'PadRT'] });

function frame(): void {
  input.beginFrame();
  if (jump.pressed) console.log('jump');
  if (fire.held) console.log('firing for', fire.heldTime.toFixed(2), 's');
  if (fire.released) console.log('stopped');
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

`value` is how far the button is pushed, from 0 to 1. Keys give 0 or 1; a gamepad trigger gives the values between.

An action can also wait for a pattern, set by `interaction`:

- `'tap'`: `pressed` fires for a press shorter than `tapTime` (0.25 s), when it is released.
- `'doubleTap'`: `pressed` fires when the button goes down again within `doubleTapTime` (0.3 s) of a tap.
- `'hold'`: `held` turns true once the button has been down for `holdTime` (0.5 s) and stays true until it is released.
- `'longPress'`: `pressed` and `held` are true in one frame only, the frame in which `holdTime` runs out.

`tapped`, `doubleTapped` and `longPressed` work on every action, whatever its interaction.

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });
const map = createActionMap(input);
const use = map.action('use', { bindings: ['KeyE'], interaction: 'tap' });
const charge = map.action('charge', { bindings: ['KeyE'], interaction: 'hold', holdTime: 0.8 });
```

A tap of E uses the thing in front of you; holding E charges.

## Axes

`kind: 'axis'` gives one number from -1 to 1 in `value`, for a throttle, a zoom or a turn:

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });
const map = createActionMap(input);
const turn = map.action('turn', { kind: 'axis', bindings: ['1d(KeyQ,KeyE)', 'PadRX'] });
const zoom = map.action('zoom', { kind: 'axis', bindings: ['WheelY'] });
```

`kind: 'axis2'` gives two, in `x` and `y`, as in the first program. These are the bindings an action takes:

| Binding | What it reads |
| --- | --- |
| `KeyW`, `Space`, `ShiftLeft`, `Shift` | A key. `Shift`, `Control`, `Alt` and `Meta` are either the left or the right one |
| `MouseLeft`, `MouseRight`, `Pointer` | A mouse button, or the first finger or pen touching the canvas |
| `WheelUp`, `WheelDown`, `WheelX`, `WheelY` | The mouse wheel: a pulse for each notch, or the notches as a number |
| `MouseX`, `MouseY`, `MouseDelta` | How far the mouse moved, in CSS pixels |
| `PadA`, `PadStart`, `PadLX`, `PadLY+`, `PadLStick` | A gamepad control: `Pad` and a name from `input.pads`. `@1` after it picks the second gamepad. [All names](../reference/api/modules.md#binding-names) |
| `Touch:name` | A button or stick drawn on the screen (see [Touch](#touch)) |
| `Control+KeyS`, `PadLB+PadA` | A key with modifiers held |
| `2d(KeyW,KeyS,KeyA,KeyD)`, `1d(KeyQ,KeyE)` | Keys that make an axis: up, down, left, right, or negative, positive |

A binding can scale, invert and ignore small values: `{ s: 'PadRX', invert: true, deadZone: 0.2 }`.

When several bindings of one action move at once, the one pushed furthest wins. They do not add up, so a key and a stick together are no faster than either. An `'axis2'` action refuses a 1D binding such as `KeyW` or `PadLX` with an error. A stick on an `'axis'` action gives its x. On a button action, a stick presses the button when it is pushed past 0.5 in any direction.

## Keys, mouse and gamepads by name

You can skip actions and ask the devices:

```ts
import { createInput } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });

function frame(): void {
  input.beginFrame();
  if (input.keyboard.held('KeyW')) console.log('W is down');
  if (input.keyboard.pressed('Space')) console.log('Space went down');
  if (input.mouse.pressed('left')) console.log('click at', input.mouse.x, input.mouse.y);
  if (input.pads.held('A')) console.log('A on any gamepad');
  if (input.pads.held('A', 1)) console.log('A on the second gamepad');
  const stick = input.pads.stickX('left'); // the gamepad whose stick is pushed furthest
  if (stick !== 0) console.log('left stick', stick);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

A key name is a [`KeyboardEvent.code`](https://developer.mozilla.org/en-US/docs/Web/API/UI_Events/Keyboard_event_code_values): it names a place on the keyboard, not a letter. `'KeyW'` is the key above S, whatever the player's layout prints on it; on a French keyboard that key says Z. This is what you want for movement. A name that does not exist, such as `'keyw'` or `'W'`, throws an error, so a typo does not read `false` forever.

Letters are `'KeyA'` to `'KeyZ'`, digits `'Digit0'` to `'Digit9'`, function keys `'F1'` to `'F24'`. `KEY_CODES` lists every name. Keys are read from the page's window, so the canvas needs neither `tabindex` nor focus; only keys typed into a text field on the page stay with that field (see below).

Without a gamepad number, `held`, `pressed`, `released`, `button` and `axis` answer for all gamepads together. The sticks answer for the gamepad whose stick is pushed furthest. Gamepads count from 0. `input.pads.rumble(1, 0.5, 200)` shakes every connected gamepad for 200 ms and returns `true` when at least one of them can; `rumble(1, 0.5, 200, 0)` shakes only the first.

Mouse buttons are `'left'`, `'middle'`, `'right'`, `'back'` and `'forward'`. Gamepad buttons are `'A'`, `'B'`, `'X'`, `'Y'`, `'LB'`, `'RB'`, `'LT'`, `'RT'`, `'Select'`, `'Start'`, `'LS'`, `'RS'`, `'Up'`, `'Down'`, `'Left'`, `'Right'`, `'Home'` and `'Touchpad'`, in the standard layout every browser uses. The letters name places, as on an Xbox gamepad: `'A'` is the bottom button, the cross on a PlayStation gamepad, and `'B'` the right one. A binding names the same button with `Pad` in front: `'Start'` here is `PadStart` in a binding.

Positions and sizes are the canvas's own CSS pixels, inside its border, also when a transform or zoom scales the canvas or what holds it. Touch control radii and gesture distances are in the same pixels. Relative motion, `moveX`, `moveY` and what pointer lock reports, stays in page pixels. A turned canvas is not followed.

The canvas is measured again on a press, on a scroll and when the window or the canvas changes size. After a change of transform alone, positions follow from the next press.

`input.keyboard.held` is `false` while the player types into a text field on the page, so typing a name does not walk the character. `input.keyboard.rawHeld` ignores that.

## Contexts: gameplay and a menu

A context is a group of actions you can switch on and off. When the menu opens, the game's actions should stop.

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });
const map = createActionMap(input);
const play = map.context('play');
const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });

const jump = map.action('jump', { context: play, bindings: ['Space', 'PadA'] });
const pause = map.action('pause', { context: play, bindings: ['Escape', 'PadStart'] });
const back = map.action('back', { context: menu, bindings: ['Escape', 'PadB'] });

function frame(): void {
  input.beginFrame();
  if (pause.pressed) menu.enabled = true;
  else if (back.pressed) menu.enabled = false;
  if (jump.pressed) console.log('jump');
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

- `priority`: a context with a higher number reads the input first. A key that the menu uses does not reach the contexts with a lower priority, so Escape closes the menu without pausing the game again.
- `exclusive: true`: while the menu is on, the contexts below it get nothing.
- `block: ['keyboard']`: the contexts below lose only these devices, for a chat box over a game that still uses the gamepad.

A new context is enabled and has priority 0 unless you say otherwise. An action made without `context` goes to the context called `'default'`, which the map makes when it first needs one. An exclusive menu stops those actions too.

Setting `enabled` or `priority` changes the property at once, and the input in the next `beginFrame`. A context switched on while a key was already down waits for the key to come up and go down again. The Escape that opened the menu does not also close it.

A menu made of game actions uses a context. `input.claim('keyboard')` is for the page's own text field or overlay: it takes the keyboard from the game until `input.release('keyboard')`.

## Rebinding and saving

A settings screen lets the player pick a new key. This pause menu has a button that waits for the next key, button or stick for jump, and saves the choice.

```ts
import { createActionMap, createInput, type BindingItem } from 'zorzajs/input';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const pauseMenu = document.getElementById('pause-menu') as HTMLElement; // a hidden <div> holding the button
const rebindJump = document.getElementById('rebind-jump') as HTMLButtonElement;

const input = createInput({ element: canvas });
const map = createActionMap(input);
const play = map.context('play');
const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });
const jump = map.action('jump', { context: play, bindings: ['Space', 'PadA'] });
const pause = map.action('pause', { context: play, bindings: ['Escape', 'PadStart'] });
const back = map.action('back', { context: menu, bindings: ['Escape', 'PadB'] });

const label = (b: BindingItem | undefined): string => b === undefined ? 'none' : typeof b === 'string' ? b : b.s;
const store = (): void => {
  try { localStorage.setItem('bindings', JSON.stringify(map.save())); } catch { /* no storage here */ }
};

// Saved bindings go in after every action is made.
try {
  const saved = localStorage.getItem('bindings');
  if (saved) console.log('skipped:', map.load(JSON.parse(saved)));
} catch { /* no storage here */ }
rebindJump.textContent = `Jump: ${label(jump.bindings[0])}`;

rebindJump.addEventListener('click', () => {
  rebindJump.blur(); // keys pressed while a page button has focus belong to the page
  rebindJump.textContent = 'Press a key…';
  jump.capture(0, {
    policy: 'swap',
    onDone: result => {
      if (result?.ok) store();
      rebindJump.textContent = `Jump: ${label(jump.bindings[0])}`;
    },
  });
});

function frame(): void {
  input.beginFrame(); // the capture listens here
  if (pause.pressed) menu.enabled = true;
  else if (back.pressed) menu.enabled = false;
  pauseMenu.hidden = !menu.enabled;
  if (jump.pressed) console.log('jump');
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

`jump.bindings` lists the bindings of the action: a string for each plain binding, and `{ s: spec, …options }` for one with options. `map.save()` returns only what differs from the bindings you wrote in code, so a later version of your game can change its defaults. `map.load(saved)` takes that value back and returns a message for each entry it skipped, such as an action that no longer exists. It never throws. `localStorage` throws in a sandboxed frame without `allow-same-origin`, so the sample catches it.

What `capture` does:

- It listens from the next `beginFrame`, even while the action's context is off, so a pause menu can use it.
- A key that was already down when the capture started is not taken. A stick counts once it moves past 0.6.
- `onDone` runs inside `beginFrame`. Its argument is `null` after a cancel, otherwise the `RebindResult`: `ok`, `spec` (the new binding), `conflicts`, `removed` and `error`.
- Escape cancels. The key that was captured, and the Escape that cancels, trigger no action in that frame.

`policy` says what happens when another action already has the new key. `'allow'` keeps both, and `'reject'` refuses. `'swap'` gives the other action this action's old key, and `'replace'` takes the key away from it. `jump.setBinding(0, 'KeyJ', { policy: 'swap' })` does the same without waiting for a key, and `jump.conflicts()` lists the bindings that would fire together with jump's. `map.resetBindings()` goes back to the defaults.

## Fixed time steps

If your game moves in fixed steps, several steps or none in one frame, create the input with `fixedStep: true` and call `input.beginTick()` before each step:

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement, fixedStep: true });
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space'] });

const STEP = 1 / 60;
let last = performance.now(), behind = 0, jumps = 0;
function frame(now: number): void {
  input.beginFrame();
  behind += Math.min(0.25, (now - last) / 1000);
  last = now;
  while (behind >= STEP) {
    input.beginTick();
    if (jump.pressed) jumps++;
    behind -= STEP;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

`pressed` and `released` are true in the first step after the frame that saw them and false in the steps after it. A press is never lost when a frame has no step, and never counted twice when it has three. `held`, `value`, `x` and `y` are the same in every step of a frame.

For code that runs once per frame, read `action.pressedThisFrame` after `input.beginFrame()`. It stays true for that frame even if several ticks run. Reading it leaves the press available to the first tick.

## Looking around

`createLook` turns the mouse, a drag, a gamepad stick or a finger into two angles: `yaw` turns left and right, `pitch` looks up and down.

```ts
import { buildMesh, createEngine, geometry } from 'zorzajs';
import { createInput, createLook } from 'zorzajs/input';

async function main() {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'pillar', ...geometry.box(1, 3, 1) })],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3 }],
    statics: [{ mesh: 0, position: [0, 0, -6] }, { mesh: 0, position: [6, 0, 0] }, { mesh: 0, position: [-6, 0, 0] }],
  });
  const camera = engine.createCamera({ position: [0, 1.7, 0] });
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);

  const input = createInput({ element: canvas });
  const look = createLook(input, { lockOnClick: true });
  const forward = new Float32Array(3);

  engine.start(scene, camera, () => {
    input.beginFrame();
    look.forward(forward);
    for (let i = 0; i < 3; i++) camera.target[i] = camera.position[i] + forward[i];
  });
}
main();
```

With `lockOnClick` the first click on the canvas hides the cursor and the mouse turns the view (pointer lock). Some pages cannot have the lock: a game inside a frame without `allow-pointer-lock` is refused it. Then `look.lockAvailable` is `false` and dragging with the mouse turns the view, at the same speed, so your code does not change.

`look.source` says what moved the view last in this frame: `'mouse'`, `'drag'`, `'stick'`, `'touch'`, or `''` when nothing did. Use it to show the right hint on screen. `mouseSensitivity`, `stickYawRate`, `invertY` and the other fields can change while the game runs.

For a viewer or an editor, the orbit camera of `zorzajs` turns around a point and needs no `createInput`:

```ts
import { buildMesh, createEngine, createOrbit, geometry } from 'zorzajs';

async function main() {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3 }],
    statics: [{ mesh: 0 }],
  });
  const camera = engine.createCamera();
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);

  const orbit = createOrbit(camera, canvas, { distance: 12, damping: 0.08, zoomToCursor: true });

  engine.start(scene, camera, dt => {
    orbit.update(dt);
  });
}
main();
```

The left button or one finger turns, the right button or two fingers move, the wheel or a pinch zooms. All its options are in [Orbit camera](../reference/api/camera-and-views.md#orbit-camera).

## Touch

On a phone there are no keys. `createTouchControls` draws a stick and buttons on the screen, and your actions bind them by name like any other control:

```ts
import { createActionMap, createInput, createTouchControls, createTouchOverlay } from 'zorzajs/input';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const input = createInput({ element: canvas });
const touch = createTouchControls(input);
touch.stick('move', { x: 0.12, y: 0.82, radius: 56 });
touch.button('jump', { x: 0.9, y: 0.84, radius: 38, label: 'Jump' });
createTouchOverlay(touch, input, canvas.parentElement!);

const map = createActionMap(input);
const move = map.action('move', { kind: 'axis2', bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'Touch:move'] });
const jump = map.action('jump', { bindings: ['Space', 'Touch:jump'] });

function frame(): void {
  input.beginFrame();
  if (jump.pressed) console.log('jump');
  if (move.x !== 0 || move.y !== 0) console.log('move', move.x, move.y);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

`x` and `y` place a control on the screen, from 0 to 1 across and down. The controls show after the first touch and hide again when the player uses a mouse or the keyboard.

`createGestures(input)` recognises taps, double taps, long presses, one-finger drags and two-finger pinches and turns: read `gestures.tap`, `gestures.dragging`, `gestures.dragDX`, `gestures.scale` and `gestures.rotation` after `input.beginFrame()`.

## Clicking things in the scene

A pick list holds simple shapes, spheres and boxes, that stand for the things a player can click. You keep it next to the scene and move its shapes when the things move.

```ts
import { buildMesh, createEngine, geometry, updateCamera } from 'zorzajs';
import { addBox, createDrag, createHover, createInput, createPickList, setBox } from 'zorzajs/input';

async function main() {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'crate', ...geometry.box() })],
    materials: [{ color: [0.85, 0.45, 0.2] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3 }],
  });
  const crate = scene.add('crate');
  const camera = engine.createCamera({ position: [0, 5, 6], target: [0, 0, 0] });
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);

  const input = createInput({ element: canvas });
  const list = createPickList(16);
  addBox(list, 1, -0.5, -0.5, -0.5, 0.5, 0.5, 0.5); // id 1: the crate's box, its low corner, then its high corner
  const hover = createHover(input, list);
  const drag = createDrag(input, list);
  let x = 0, z = 0; // where the crate stands

  engine.start(scene, camera, () => {
    input.beginFrame();
    updateCamera(camera, input.width / input.height);
    hover.update(camera.invViewProj);
    drag.update(camera.invViewProj);
    if (hover.changed) canvas.style.cursor = hover.id === 1 ? 'pointer' : '';
    if (drag.clicked) console.log('clicked the crate');
    if (drag.state === 'dragging' || drag.cancelled) crate.position.set(x + drag.offset[0], 0, z + drag.offset[2]);
    if (drag.dropped) {
      x += drag.offset[0]; z += drag.offset[2];
      setBox(list, 0, x - 0.5, -0.5, z - 0.5, x + 0.5, 0.5, z + 0.5); // shape 0 of the list
    }
  });
}
main();
```

A drag moves the crate across the floor. Escape during a drag puts it back: `drag.cancelled` is true for one frame and `drag.offset` is zero again. After a drop the box moves with the crate, so the next click finds it there. `pick(list, ray, hit)` answers the same question for any point on the screen, with a ray from `rayFromCss` or `rayFromCamera`. `hit.kind` says what it hit: `'sphere'`, `'box'`, `'obb'`, `'plane'`, or `''` for nothing.

To hit the triangles the scene draws, with the instance and the spot under the pointer, give the same rays to `scene.pick` ([Mesh picking](../reference/api/scene.md#mesh-picking)).

## Recording and replay

The input records device events and gamepad values frame by frame. Before replay, create the same action maps, contexts and bindings in the same order. Use the same pointer capacity and `fixedStep` setting. Your game supplies the simulation ticks.

```ts
import { createInput, createRecorder, recordingBytes } from 'zorzajs/input';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });
const recorder = createRecorder();
input.record(recorder);

document.getElementById('stop')!.addEventListener('click', () => {
  input.stopRecording();
  const bytes = recordingBytes(recorder).slice();
  input.replay(bytes, { onEnd: () => console.log('replay done') });
});

function frame(): void {
  input.beginFrame();   // while replaying, this reads the recording instead of the devices
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

You can start recording between frames while a player holds a key or touches the canvas. Version 2 saves action timing, pending presses and the slot and press origin of each live pointer. Your game must restore its own state, including any custom input processors. Version 1 recordings still play with their original device data. They lack action history and pointer slot numbers.

`input.stateHash()` covers device state, controls and action values and transitions for the frame. `input.stats.replayMismatches` counts frames whose hash differs from the recording. Version 1 checks only devices and controls.

Use `InputScript` to write a recording in a test. For example, `new InputScript().keyDown('KeyW').idle(30).keyUp('KeyW').finish()` holds W for half a second.

## Integer ids: `zorzajs/input/raw`

`zorzajs/input/raw` has what the names stand for: the control ids (`Key.KeyW`, `MOUSE_LEFT`, `PAD_A`), the records of the event queue (`EV_KEY_DOWN`, `P_X`) and `pushInputEvent`. Use it to read `input.controls` by id or to write events into `input.queue` yourself, for example from a network or a test. A game that reads actions and keys by name does not need it.

```ts
import { createInput } from 'zorzajs/input';
import { EV_KEY_DOWN, EV_KEY_UP, Key, pushInputEvent } from 'zorzajs/input/raw';

const input = createInput({ element: document.getElementById('view') as HTMLCanvasElement });

/** Presses or releases W as the keyboard would; the next beginFrame() reads it. */
function key(down: boolean): void {
  input.queue.scratch.fill(0);
  if (down) pushInputEvent(input.queue, EV_KEY_DOWN, Key.KeyW, performance.now(), 4);
  else pushInputEvent(input.queue, EV_KEY_UP, Key.KeyW, performance.now(), 1);
}

key(true);
input.beginFrame();
console.log(input.controls[Key.KeyW]); // 1 while the key is down
```

The last argument of `pushInputEvent` is how many numbers of `queue.scratch` the event uses: 4 for a key pressed, 1 for a key released.

Reference: [Input](../reference/api/modules.md#input-zorzajsinput-srcinputindexts), [Binding names](../reference/api/modules.md#binding-names), [Migrating to 0.8.0](migrating-to-0.8.0.md).
