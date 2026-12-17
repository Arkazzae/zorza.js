# Migrating to 0.8.0

0.8.0 changes the public API. Things you make are objects you can read and change, and keys, buttons and options are names instead of numbers. This page has one table for each module: on the left the call of 0.7.2, on the right the call that replaces it. A name that is not on the page works as it did in 0.7.2.

Change your code module by module. TypeScript points at every line that needs a change.

## `zorzajs/audio`

`audio.play()` returns a `Sound`, the one play it started: you read and write `door.volume` instead of calling `audio.setVolume(h, …)` with a number. A `Sound` that has ended reads as ended and ignores writes, and a refused play returns an ended `Sound` instead of 0. Music and dialogue are asked for by name, `createMusic(audio)` and `createDialogue(audio)`, so a game that only plays sounds does not download them. The event queue's codes moved to the new entry `zorzajs/audio/raw`.

```ts
// 0.7.2
const h = audio.play('engine');
audio.setVolume(h, 0.5);
audio.setPosition(h, car.x, car.y, car.z);
if (audio.isPlaying(h)) audio.stop(h, 0.3);
audio.music.play('theme');
audio.dialogue.say('hello');

// 0.8.0
import { createAudio, createDialogue, createMusic } from 'zorzajs/audio';
const engine = audio.play('engine');
engine.volume = 0.5;
engine.position.set(car.x, car.y, car.z);
if (engine.playing) engine.stop({ fade: 0.3 });
createMusic(audio).play('theme');
createDialogue(audio).say('hello');
```

Ducking of music and ambience under the `voice` bus comes with `createDialogue(audio)`: a game that plays lines on `voice` without it adds the rule itself with `audio.addDucking()`. Loudness envelopes (`envelope` in a sound definition, `sound.envelope`, `dialogue.mouth()`) are made once `createDialogue(audio)` has run.

### Playing and controlling sounds

| 0.7.2 | 0.8.0 |
| --- | --- |
| `ZorzaAudio.play(name, options)` returns a number, 0 when refused | Returns a `Sound`; a refused play returns a `Sound` with `playing` false |
| `ZorzaAudio.playInto(…)` | Returns a `Sound` (for music and dialogue) |
| `ZorzaAudio.isValid(h)`, `ZorzaAudio.isPlaying(h)` | `sound.playing` |
| `ZorzaAudio.state(h)` | `sound.state`; `'free'` is now `'ended'` |
| `ZorzaAudio.stop(h, fade)` | `sound.stop({ fade })` |
| `ZorzaAudio.pause(h)`, `ZorzaAudio.resume(h)` | `sound.pause()`, `sound.resume()` |
| `ZorzaAudio.setVolume(h, v, time, curve)` | `sound.volume = v`; with a ramp, `sound.fade(v, time, curve)` |
| `ZorzaAudio.getVolume(h)` | `sound.volume` |
| `ZorzaAudio.fade(h, to, time, curve, from)` | `sound.fade(to, time, curve, from)` |
| `ZorzaAudio.setRate(h, rate)` | `sound.pitch = rate` |
| `ZorzaAudio.setDetune(h, cents)` | `sound.detune = cents` |
| `ZorzaAudio.setPan(h, pan, time)` | `sound.pan = pan`; with a ramp there is no replacement |
| `ZorzaAudio.setMutedVoice(h, muted)` | `sound.muted = muted` |
| `ZorzaAudio.setLoop(h, loop)` | `sound.loop = loop` |
| `ZorzaAudio.seek(h, seconds)` | `sound.time = seconds` |
| `ZorzaAudio.position(h)` | `sound.time` (`sound.position` is now the place in the world) |
| `ZorzaAudio.duration(h)` | `sound.duration` |
| `ZorzaAudio.endTime(h)` | `sound.endTime` |
| `ZorzaAudio.setPosition(h, x, y, z)` | `sound.position.set(x, y, z)` |
| `ZorzaAudio.setOrientation(h, x, y, z)` | `sound.setOrientation(x, y, z)` |
| `ZorzaAudio.setDistance(h, ref, max, rolloff)` | `sound.setDistance(ref, max, rolloff)` |
| `ZorzaAudio.envelopeValue(h)` | `sound.envelope` (after `createDialogue(audio)`) |
| `ZorzaAudio.voice(h)` | Removed |
| `ZorzaAudio.addUpdater(fn)` | Internal to music and dialogue |
| `ZorzaAudio`, `AudioEngine` | `AudioEngine`: `createAudio()` returns it. `ZorzaAudio` is gone, and the rows above apply to `AudioEngine` too |
| `createAudio(options)`, `CreateAudioOptions` | `createAudio(options)` takes `AudioOptions`, without `music` and `dialogue`, and returns `AudioEngine` |
| `PlayOptions.rate`, `SoundDef.rate` | `pitch`: `audio.play('step', { pitch: 1.2 })`, `audio.define('step', { src, pitch: 0.9 })` |
| `PlayOptions.onEnd(handle, code)` | `onEnd(sound, reason)`; `reason` is `'ended'`, `'stopped'`, `'stolen'`, `'expired'` or `'error'` |

### Music and dialogue

| 0.7.2 | 0.8.0 |
| --- | --- |
| `ZorzaAudio.music` | `createMusic(audio)`; the same player on every call |
| `ZorzaAudio.dialogue` | `createDialogue(audio)`; the same system on every call |
| `CreateAudioOptions.music`, `CreateAudioOptions.dialogue` | `createMusic(audio, options)`, `createDialogue(audio, options)`; the first call's options count |
| `MusicPlayer.handles(out)` | `music.sounds` |
| `DialogueSystem.handle` | `dialogue.sound` (`null` when no line plays) |
| `SubtitleEvent.handle` | `e.sound` (`null` for a line dropped before it played) |

### Events

| 0.7.2 | 0.8.0 |
| --- | --- |
| `AudioEvents`, `EVENT_NAMES` | `import { AudioEvents, EVENT_NAMES } from 'zorzajs/audio/raw'`; `zorzajs/audio` keeps the type `AudioEvents` |
| `EV_ENDED`, `EV_STOPPED`, `EV_STOLEN`, `EV_VIRTUAL`, `EV_REAL`, `EV_REFUSED`, `EV_EXPIRED`, `EV_STALLED`, `EV_ERROR`, `EV_UNLOCKED`, `EV_STATE` | Import them from `zorzajs/audio/raw`; `sound.id` is the number the queue reports |

## `zorzajs/input`

An action is an object: `map.action()` returns it, and you read `jump.pressed` instead of `map.pressed(jump)`. A context is an object too: `menu.enabled = true`. Keys, mouse buttons, gamepad controls and devices are names (`'KeyW'`, `'left'`, `'A'`, `'keyboard'`); a name that does not exist throws. The integer ids and the event queue moved to the new entry `zorzajs/input/raw`.

```ts
// 0.7.2
import { createActionMap, createInput, Key } from 'zorzajs/input';
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space'] });
if (map.pressed(jump)) player.jump();
if (input.keyboard.held(Key.ShiftLeft)) player.run();

// 0.8.0
import { createActionMap, createInput } from 'zorzajs/input';
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space'] });
if (jump.pressed) player.jump();
if (input.keyboard.held('ShiftLeft')) player.run();
```

### Actions and contexts

| 0.7.2 | 0.8.0 |
| --- | --- |
| `ActionMap.action(name, options)` returned a number | Returns the `Action`: `const jump = map.action('jump', …)` |
| `ActionMap.context(name, options)` returned a number | Returns the `ActionContext`: `const menu = map.context('menu', …)` |
| `ActionMap.pressed(action)`, `ActionMap.released(action)` | `jump.pressed`, `jump.released` |
| `ActionMap.active(action)` | `jump.held` |
| `ActionMap.value(action)`, `ActionMap.x(action)`, `ActionMap.y(action)` | `zoom.value`, `move.x`, `move.y` |
| `ActionMap.tapped(action)`, `ActionMap.doubleTapped(action)`, `ActionMap.longPressed(action)`, `ActionMap.heldTime(action)` | `use.tapped`, `use.doubleTapped`, `use.longPressed`, `use.heldTime` |
| `ActionMap.edges(action)`, `EDGE_PRESSED`, `EDGE_RELEASED`, `EDGE_TAP`, `EDGE_DOUBLE_TAP`, `EDGE_LONG_PRESS` | `jump.pressed`, `jump.released`, `jump.tapped`, `jump.doubleTapped`, `jump.longPressed` |
| `ActionMap.bind(action, spec, options)` | `jump.bind(spec, options)` |
| `ActionMap.bindingCount(action)`, `ActionMap.bindingSpec(action, slot)`, `ActionMap.bindingOptions(action, slot)` | `jump.bindings`: a list of specs, or `{ s: spec, …options }` for a binding with options |
| `ActionMap.setBinding(action, slot, spec, options)`, `ActionMap.removeBinding(action, slot)` | `jump.setBinding(slot, spec, options)`, `jump.removeBinding(slot)` |
| `ActionMap.conflicts(action, slot)`, `ActionMap.capture(action, slot, options)` | `jump.conflicts(slot)`, `jump.capture(slot, options)` |
| `ActionMap.resetBindings(action)` | `jump.resetBindings()`; `map.resetBindings()` without an argument resets every action |
| `ActionMap.enable(context, on)`, `ActionMap.enabled(context)` | `menu.enabled = on`, `menu.enabled` |
| `ActionMap.setPriority(context, priority)` | `menu.priority = priority` |
| `ActionMap.handle(name)`, `ActionMap.contextHandle(name)` | `map.get(name)`, `map.getContext(name)`; both throw for a name the map does not have |
| `ActionMap.actionName(action)` | `jump.name` |
| `ActionMap.actionCount` | Removed. Keep the actions you make in your own list |
| `ACTION_BUTTON`, `ACTION_AXIS`, `ACTION_AXIS2` | `'button'`, `'axis'`, `'axis2'`, as in `kind` of the options and `jump.kind` |
| `ActionOptions.context` took a number | Takes the context object. Without it the action goes to the context `'default'`, no longer to the first context made |
| `ContextOptions.block` took `CLASS_KEYBOARD`, `CLASS_POINTER`, `CLASS_GAMEPAD` or `CLASS_TOUCH` bits | Takes names: `block: ['keyboard']` |
| `CaptureOptions.devices` took device bits, `CaptureOptions.cancelKey` a key id | `devices: ['keyboard', 'gamepad']`, `cancelKey: 'Escape'` or `null` for none |
| `Conflict.action` was a number, `Conflict.actionName` its name | `conflict.action` is the action, `conflict.action.name` its name |

### Devices

| 0.7.2 | 0.8.0 |
| --- | --- |
| `KeyboardView.held(Key.KeyW)`, `KeyboardView.pressed`, `KeyboardView.released`, `KeyboardView.repeated`, `KeyboardView.rawHeld`, `KeyboardView.heldFor`, `KeyboardView.pressTime` | `input.keyboard.held('KeyW')` and the others take the `KeyboardEvent.code` name |
| `MouseView.held(0)`, `MouseView.pressed`, `MouseView.released` | `input.mouse.held('left')`: `'left'`, `'middle'`, `'right'`, `'back'`, `'forward'` |
| `PadView.held(pad, PAD_A)`, `PadView.pressed`, `PadView.released`, `PadView.button` | `input.pads.held('A', pad)`; without `pad` (it was `-1`) any gamepad |
| `PadView.axis(pad, PAD_LX)` | `input.pads.axis('LX', pad)`; without `pad` the axis furthest from rest over all gamepads (`axis(-1, …)` gave 0) |
| `PadView.stickX(pad, 0)`, `PadView.stickY(pad, 1)` | `input.pads.stickX('left', pad)`, `input.pads.stickY('right', pad)`; without `pad` the stick pushed furthest |
| `PadView.rumble(pad, strong, weak, ms)` | `input.pads.rumble(strong, weak, ms, pad)`; without `pad` every connected gamepad, `true` when one of them took it |
| `Input.claim(CLAIM_KEYBOARD)`, `Input.release`, `Input.claimed`, `CLAIM_KEYBOARD`, `CLAIM_POINTER`, `CLAIM_GAMEPAD`, `CLAIM_ALL` | `input.claim('keyboard')`: `'keyboard'`, `'pointer'`, `'gamepad'`, `'all'` |
| `Input.lockError` was a code (`LOCK_ERR_BLOCKED` and the others) | `''`, `'blocked'`, `'security'`, `'not-supported'`, `'unavailable'` or `'other'` |
| `Input.onGesture(hook)`, `GestureHook`, `GESTURE_POINTER_DOWN`, `GESTURE_POINTER_UP`, `GESTURE_KEY_DOWN` | The hook gets names: `(kind: 'pointerdown' \| 'pointerup' \| 'keydown', pointerType: 'mouse' \| 'pen' \| 'touch' \| '', key: 'KeyW' \| '')` |
| `InputScript.lockError(code)` | `script.lockError('blocked')`, with the names of `input.lockError` |

### Look, touch and picking

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Look.source` held bits: `LOOK_MOUSE`, `LOOK_DRAG`, `LOOK_STICK`, `LOOK_TOUCH` | `look.source` is the source that moved the view last in the frame: `'mouse'`, `'drag'`, `'stick'`, `'touch'` or `''` |
| `LookOptions.stick`: `0`, `1` or `-1` | `'left'`, `'right'` or `null` for none |
| `LookOptions.dragButtons`, `GestureOptions.mouseButtons` took bits (bit b for button b) | Take names: `dragButtons: ['left', 'right']`, `mouseButtons: ['left']` |
| `Gestures.pointerType` held a code (`POINTER_MOUSE` and the others) | `'mouse'`, `'pen'`, `'touch'`, or `''` before the first gesture |
| `LookOptions.dragPointerTypes`, `GestureOptions.pointerTypes`, `TouchControlsOptions.pointerTypes`, `DragOptions.pointerTypes` took bits (`MASK_MOUSE`, `MASK_PEN`, `MASK_TOUCH`) | Take names: `['mouse', 'pen']` |
| `DragOptions.button` took `0`, `DragOptions.cancelKey` a key id | `button: 'left'`, `cancelKey: 'Escape'` or `null` for none |
| `Hit.kind` held a number (`PICK_SHAPE_SPHERE` and the others) | `hit.kind` is `'sphere'`, `'box'`, `'obb'`, `'plane'` or `''` |
| `Drag.state`, `DRAG_IDLE`, `DRAG_PRESSED`, `DRAG_DRAGGING` | `drag.state` is `'idle'`, `'pressed'` or `'dragging'` |

### Moved to `zorzajs/input/raw`

These names work as before; import them from `zorzajs/input/raw`. They are for code that reads `input.controls` by id, writes records into `input.queue` or decodes a recording.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Key`, `KEY_ALT`, `KEY_CAPACITY`, `KEY_CONTROL`, `KEY_META`, `KEY_SHIFT`, `keyIndex`, `keyIndexOrRegister`, `keyName`, `isModifierKey`, `virtualModifierOf` | `import { Key } from 'zorzajs/input/raw'`; `KEY_CODES` stays in `zorzajs/input` too |
| `CONTROL_COUNT`, `CONTROL_PRESSED`, `CONTROL_RELEASED`, `CTRL_KEY_BASE`, `CTRL_MOUSE_BASE`, `CTRL_MOUSE_X`, `CTRL_MOUSE_Y`, `CTRL_PAD_BASE`, `CTRL_POINTER`, `CTRL_TOUCH_BASE` | `zorzajs/input/raw` |
| `CTRL_WHEEL_DOWN`, `CTRL_WHEEL_LEFT`, `CTRL_WHEEL_RIGHT`, `CTRL_WHEEL_UP`, `CTRL_WHEEL_X`, `CTRL_WHEEL_Y`, `controlClass` | `zorzajs/input/raw` |
| `CLASS_GAMEPAD`, `CLASS_KEYBOARD`, `CLASS_POINTER`, `CLASS_TOUCH` | `zorzajs/input/raw`; options take device names |
| `MOUSE_BACK`, `MOUSE_BUTTONS`, `MOUSE_FORWARD`, `MOUSE_LEFT`, `MOUSE_MIDDLE`, `MOUSE_RIGHT`, `buttonsToMask` | `zorzajs/input/raw` |
| `MAX_PADS`, `PAD_A`, `PAD_B`, `PAD_X`, `PAD_Y`, `PAD_LB`, `PAD_RB`, `PAD_LT`, `PAD_RT`, `PAD_SELECT`, `PAD_START`, `PAD_LS`, `PAD_RS`, `PAD_UP`, `PAD_DOWN`, `PAD_LEFT`, `PAD_RIGHT` | `zorzajs/input/raw` |
| `PAD_HOME`, `PAD_TOUCHPAD`, `PAD_LX`, `PAD_LY`, `PAD_RX`, `PAD_RY`, `PAD_AXIS_NAMES`, `PAD_AXIS_SLOTS`, `PAD_BUTTON_NAMES`, `PAD_BUTTON_SLOTS`, `PAD_CONTROL_STRIDE`, `padAxisControl` | `zorzajs/input/raw` |
| `padButtonControl` | `zorzajs/input/raw` |
| `MASK_ALL_POINTERS`, `MASK_MOUSE`, `MASK_PEN`, `MASK_TOUCH`, `POINTER_MOUSE`, `POINTER_PEN`, `POINTER_TOUCH` | `zorzajs/input/raw` |
| `OWNER_NONE`, `OWNER_LOOK`, `OWNER_TOUCH_CONTROLS`, `OWNER_GESTURES`, `OWNER_DRAG`, `OWNER_USER`, `TOUCH_CONTROL_SLOTS`, `TOUCH_BUTTON`, `TOUCH_STICK` | `zorzajs/input/raw` |
| `pushInputEvent`, `InputEventQueue`, `PAYLOAD`, `POINTER_FIELDS` | `zorzajs/input/raw`, with the members of `InputEventQueue` |
| `EV_BLUR`, `EV_CONTEXT_MENU`, `EV_FOCUS`, `EV_KEY_DOWN`, `EV_KEY_UP`, `EV_LOCK_CHANGE`, `EV_LOCK_ERROR`, `EV_PTR_CANCEL`, `EV_PTR_DOWN`, `EV_PTR_LEAVE`, `EV_PTR_MOVE`, `EV_PTR_SAMPLE` | `zorzajs/input/raw` |
| `EV_PTR_UP`, `EV_RESIZE`, `EV_TEXT_FOCUS`, `EV_VISIBILITY`, `EV_WHEEL` | `zorzajs/input/raw` |
| `P_BUTTON`, `P_BUTTONS`, `P_HEIGHT`, `P_MODIFIERS`, `P_MOVE_X`, `P_MOVE_Y`, `P_PRESSURE`, `P_PRIMARY`, `P_TILT_X`, `P_TILT_Y`, `P_TWIST`, `P_TYPE`, `P_WIDTH`, `P_X`, `P_Y` | `zorzajs/input/raw` |
| `MOD_ALT`, `MOD_CTRL`, `MOD_KNOWN`, `MOD_META`, `MOD_SHIFT` | `zorzajs/input/raw` |
| `LOCK_ERR_NONE`, `LOCK_ERR_BLOCKED`, `LOCK_ERR_NOT_SUPPORTED`, `LOCK_ERR_OTHER`, `LOCK_ERR_SECURITY`, `LOCK_ERR_UNAVAILABLE` | `zorzajs/input/raw`; `input.lockError` is a name now |
| `WHEEL_LINE_PX`, `WHEEL_NOTCH_PX` | `zorzajs/input/raw` |
| `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE`, `PICK_SHAPE_SPHERE`, `SHAPE_STRIDE` | `zorzajs/input/raw`; `hit.kind` is a name now |
| `parseBinding`, `parseControl`, `ControlRef`, `DimsResolver`, `NamedResolver`, `ParsedBinding` | `zorzajs/input/raw`, with the members of `ControlRef` and `ParsedBinding` |
