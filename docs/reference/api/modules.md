# Standalone Modules API

Entry points, signatures, and primary exports for the standalone modules that run independently of the renderer.

## Animation (`zorzajs/anim`, `src/anim/index.ts`)

Guide: [Animation](../../guides/animation.md).

```ts
import { compileGraph, createAnimWorld, loadModelAnimations } from 'zorzajs/anim';

const { skeleton, clips, nodes } = await loadModelAnimations(pack, 'hero');
const graph = compileGraph(graphDesc, skeleton, clips);
const anim = createAnimWorld();
const inst = anim.add(skeleton, graph, scene, meshHandle);
anim.update(dt);
```

### Setup & world

| Export / Member | Signature | Meaning |
| --- | --- | --- |
| `loadModelAnimations` | `(pack: Pack, name: string) => Promise<{ skeleton, clips, nodes }>` | Loads a model's skeleton, clips, and selected `ModelNodes` ready for `compileGraph` |
| `modelNodes`, `nodeJoint` | `(pack, modelName) => ModelNodes`, `(nodes, name \| id) => number` | Reads `TocModel.nodes` and resolves a selected node's joint index ([selected model nodes](../../guides/attachments-and-anchors.md#selected-model-nodes)) |
| `createSkeleton`, `createClip` | `(data) => Skeleton`, `(data) => AnimClip` | Builds skeletons and clips directly from parsed or procedural data |
| `createMask`, `clipMask` | `(skeleton, joints) => JointMask` | Builds bone masks for layered animation blending |
| `compileGraph` | `(desc: GraphDesc, skel: Skeleton, clips: ClipSet) => AnimGraph` | Compiles a layered state-machine / blend-tree graph |
| `createAnimWorld` | `(options?: AnimWorldOptions) => AnimWorld` | Creates a world managing animated instances, pose evaluation, and GPU joint uploads |
| `world.add`, `world.remove`, `world.get` | `(skeleton, graph, scene, handle, opts?) => AnimInstance` | Registers, removes, or retrieves an animated instance |
| `world.update(dt)` | `(dt: number) => void` | Advances all active graphs, evaluates poses, runs IK/springs, and writes joints to the scene |
| `world.setParam`, `world.trigger`, `world.crossfade` | graph control | Drives float/bool/trigger graph parameters and manual state crossfades |
| `world.setVisible`, `world.setWorldTransform`, `world.rootMotionWorld`, `world.bindMorph` | instance state | Culling, root-motion extraction, and morph-target binding |
| `world.events`, `world.stats` | readonly state | Per-frame `AnimEventQueue` and evaluation stats |

### Procedural rigs, material tracks, and low-level pose helpers

| Area | Exports |
| --- | --- |
| Procedural rigs | `addTwoBoneIK`, `addLookAt`, `addSpringChain`, `shortestArc`, `rotateJointModel`, `refreshJoint`, `chainPath`, `worldToModel`, `modelToWorld` |
| Material tracks | `createMaterialTracks(clip, materials, offset?)` and `sampleMaterialTracks(tracks, time, scene)`: samples glTF `KHR_animation_pointer` texture-transform tracks into `Scene.setTextureTransform` without allocating ([animating a material](../../guides/materials.md#animating-a-material)) |
| Low-level events | `AnimEventQueue`, `createEventQueue`, `clearEvents`, `pushAnimEvent`, `EVENT_CLIP`, `EVENT_STATE_ENTER`, `EVENT_STATE_EXIT` |
| Low-level pose & constants | `accumulatePose`, `blendPose`, `applyAdditive`, `computeModel`, `EASE_*`, `INTERP_*`, `PARAM_*`, `PATH_*`, `POSE_FLOATS_PER_JOINT` |

## Audio (`zorzajs/audio`, `src/audio/index.ts`)

Guide: [Audio](../../guides/audio.md).

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio({ masterVolume: 0.9 });
await audio.load('step', '/audio/step.ogg');
audio.play('step', { bus: 'sfx', position: [2, 0, -4] });
audio.setListener(camera.position, forward, up);
```

### Engine & playback

| Export | Signature / Role | Meaning |
| --- | --- | --- |
| `createAudio` | `(options?: CreateAudioOptions) => ZorzaAudio` | Creates the Web Audio engine with buses, voice pooling, spatialization, ducking, snapshots, music, and dialogue |
| `ZorzaAudio`, `AudioEngine` | classes | High-level facade and core voice/bus scheduler |
| `MusicPlayer` | class | Synchronized music stems, bar/beat transitions, and crossfades |
| `DialogueSystem` | class | Queued voice lines with priorities, ducking, and envelope lip-sync |
| `AudioEvents` | class | Event ring buffer (`EV_ENDED`, `EV_STOPPED`, `EV_STOLEN`, `EV_VIRTUAL`, `EV_REAL`, `EV_REFUSED`, `EV_EXPIRED`, `EV_STALLED`, `EV_ERROR`, `EV_UNLOCKED`, `EV_STATE`, `EVENT_NAMES`) |
| `AutomationCurve`, `AudioDocumentLike` | types | Gain/filter ramp curves and host document interface |

### Audio utilities

| Export | Meaning |
| --- | --- |
| `dbToGain(db)`, `gainToDb(gain)` | Decibel / linear gain conversion |
| `REVERB_PRESETS`, `generateImpulse(ctx, preset)` | Procedural convolution reverb impulse responses |
| `computeRms`, `envelopeFromData`, `sampleEnvelope`, `mouthOpen` | Amplitude envelope extraction and lip-sync helpers |
| `scanLibrary`, `entryToDef`, `parseClipName`, `parseSprite`, `sniffFormat`, `formatFromUrl`, `FORMAT_MIME` | Audio manifest, sprite parsing, and format detection |

## Input (`zorzajs/input`, `src/input/index.ts`)

Guide: [Input](../../guides/input.md).

```ts
import { createActionMap, createInput } from 'zorzajs/input';

const input = createInput({ element: canvas });
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space', 'PadA'] });

// Each frame:
input.beginFrame();
if (jump.pressed) playerJump();
```

### Devices, actions, and camera helpers

| Export / Member | Signature | Meaning |
| --- | --- | --- |
| `createInput` | `(options?: InputOptions) => Input` | Captures keyboard, mouse/pointer, touch, and gamepads into one per-frame snapshot (`input.beginFrame(nowMs?)`) |
| `input.keyboard`, `input.mouse`, `input.pads` | `held('KeyW')`, `pressed('left')`, `held('A', 1)`, `stickX('left')` | Devices by name. The gamepad number comes last; without it, all gamepads answer together. An unknown name throws |
| `input.claim`, `input.release`, `input.claimed` | `(what: 'keyboard' \| 'pointer' \| 'gamepad' \| 'all') => …` | The page's own text field or overlay takes a device from the game (reference-counted). A game menu uses a context |
| `createActionMap` | `(input: Input) => ActionMap` | Makes a map of actions and contexts |
| `map.action` | `(name, { kind?, context?, bindings?, interaction? }) => Action` | Makes an action. Without `context` it goes to the context `'default'`, made with priority 0 when first needed |
| `map.context` | `(name, { priority?, exclusive?, block?, consume? }) => ActionContext` | Makes a context: enabled, priority 0, not exclusive, unless the options say otherwise |
| `map.save`, `map.load` | `() => SavedBindings`, `(saved: unknown) => string[]` | `save` returns the bindings that differ from the defaults. `load` applies them, never throws, and returns a message for each entry it skipped |
| `map.get`, `map.getContext`, `map.resetBindings` | `(name) => Action`, `(name) => ActionContext`, `() => void` | Find by name (throws when there is none); restore every default binding |
| `Action` | `pressed`, `released`, `held`, `value`, `x`, `y`, `tapped`, `doubleTapped`, `longPressed`, `heldTime` | This frame's state, read without allocating; `bind`, `bindings`, `setBinding`, `removeBinding`, `resetBindings`, `conflicts`, `capture` for settings screens |
| `ActionContext` | `enabled`, `priority` | A layer of actions. A new value reads back at once and changes the input in the next `beginFrame` |
| `createLook` | `(input: Input, options?: LookOptions) => Look` | First/third-person look helper supporting pointer lock, drag, touch, and stick; `look.source` is `'mouse'`, `'drag'`, `'stick'`, `'touch'` or `''` |
| `createTouchControls`, `createTouchOverlay`, `readSafeArea`, `createGestures` | touch & mobile | Virtual sticks/buttons, safe-area insets, and tap/pinch/pan gesture recognizers |
| `DEFAULT_UI_SELECTOR`, `isUiTarget` | focus & UI | DOM UI-element filtering |

### Binding names

A binding is a string that names one control, or a pattern of them. Keys are `KeyboardEvent.code` values, as in `input.keyboard`.

| Binding | What it reads |
| --- | --- |
| `PadA`, `PadB`, `PadX`, `PadY` | The face buttons: bottom, right, left, top. `PadA` is the cross on a PlayStation gamepad |
| `PadLB`, `PadRB`, `PadLT`, `PadRT` | The shoulder buttons and the triggers. Triggers give 0 to 1 |
| `PadSelect`, `PadStart`, `PadHome`, `PadTouchpad` | The middle buttons |
| `PadLS`, `PadRS` | The sticks pressed down |
| `PadUp`, `PadDown`, `PadLeft`, `PadRight` | The d-pad |
| `PadLX`, `PadLY`, `PadRX`, `PadRY` | One stick axis, -1 to 1, with x right and y up |
| `PadLX+`, `PadLX-`, `PadLY+`, … | One half of an axis, 0 to 1. `PadLY+` is the left stick pushed up |
| `PadLStick`, `PadRStick` | A whole stick, for an `'axis2'` action |
| `PadButton12`, `PadAxis5` | A button or axis by its index, for a gamepad without the standard layout |
| `…@1` | The same control on one gamepad, 0 to 3. Without it, every gamepad |
| `MouseLeft`, `MouseMiddle`, `MouseRight`, `MouseBack`, `MouseForward` | A mouse button |
| `Pointer` | The first mouse button, pen tip or finger on the element |
| `WheelUp`, `WheelDown`, `WheelLeft`, `WheelRight`, `WheelX`, `WheelY` | The wheel: a pulse in a frame it turned, or the notches as a number |
| `MouseX`, `MouseY`, `MouseDelta` | Mouse movement this frame in CSS pixels, x right and y up. `MouseDelta` is 2D |
| `Touch:name`, `Touch:name.x`, `Touch:name.y` | A button or stick of `createTouchControls` |
| `Control+KeyS`, `PadLB+PadA` | The last control, while every control before it is held |
| `2d(up,down,left,right)`, `1d(negative,positive)` | An axis made of buttons. `None` leaves a part empty |

The rule for gamepads: `Pad` and a name that `input.pads` takes. A binding of the wrong size fails: an `'axis2'` action refuses `PadLX` with an error. When several bindings of one action move at once, the one pushed furthest wins.

`capture` takes the first key, mouse button or wheel turn that goes down after it starts, or a stick axis that moves past 0.6. A key held when it starts is not taken. Its `onDone` runs inside `beginFrame`, with `null` after a cancel.

### Ray & primitive picking, replay

| Export | What it does |
| --- | --- |
| `rayFromCss` | `(out, cssX, cssY, cssW, cssH, invViewProj)`: writes the ray through a point on the canvas, in CSS pixels |
| `rayFromNdc` | The same from normalised device coordinates, -1 to 1 |
| `rayFromPointer` | The ray through a pointer of the input; returns `false` when the pointer is not there |
| `rayFromCamera` | As `rayFromPointer`, with the inverse view-projection taken from the camera |
| `createPickList` | `(capacity) => PickList`: a list of up to `capacity` spheres, boxes, oriented boxes and planes |
| `addSphere` | `(list, id, cx, cy, cz, radius, mask?)`: adds a sphere and returns its shape index |
| `setSphere` | `(list, index, cx, cy, cz, radius)`: moves a sphere |
| `addBox` | `(list, id, minX, minY, minZ, maxX, maxY, maxZ, mask?)`: adds a box and returns its shape index |
| `setBox` | `(list, index, minX, minY, minZ, maxX, maxY, maxZ)`: moves a box |
| `addObb` | Adds an oriented box: centre, half sizes and a rotation. Returns its shape index |
| `setObb` | Moves an oriented box |
| `addPlane` | `(list, id, nx, ny, nz, d, mask?)`: an endless plane |
| `pick` | `(list, ray, hit, mask?)`: the nearest shape whose mask meets `mask`. Returns its index, or -1 |
| `createHit` | Makes the `Hit` that `pick` fills: `index`, `id`, the distance `t`, `point`, `normal` and `kind` |
| `resetHit` | Clears a `Hit`: `kind` becomes `''`, `index` and `id` -1, `t` Infinity |
| `createHover` | `(input, list) => Hover`: the id under the pointer and whether it changed this frame |
| `createDrag` | `(input, list, options?) => Drag`: press, drag and drop of a shape; `drag.state` is `'idle'`, `'pressed'` or `'dragging'` |
| `raycastSpheres` | `(ray, data, count, hit, stride?)`: a ray against packed spheres, without a list. Returns the nearest index, or -1 |
| `raycastBoxes` | The same for packed boxes |
| `raycastObbs` | The same for packed oriented boxes |
| `raycastPlanes` | The same for packed planes |
| `createRecorder` | Makes a recorder for `input.record` |
| `clearRecorder` | Empties a recorder |
| `recordingBytes` | The bytes recorded so far, for `input.replay` |
| `InputScript` | Writes a recording from code, for tests |
| `InputDocumentLike` | The part of `document` that `createInput` uses |

### Integer ids and the event queue (`zorzajs/input/raw`)

For code that reads `input.controls` and `input.controlEdges` by id, writes records into `input.queue` itself, or decodes a recording. A game that reads actions and keys by name does not import it.

| Area | Exports |
| --- | --- |
| Control ids | `Key`, `KEY_CODES`, `keyIndex`, `keyName`, `CTRL_*`, `MOUSE_*`, `PAD_*`, `padButtonControl`, `padAxisControl`, `controlClass`, `CLASS_*`, `CONTROL_*` |
| Pointers | `POINTER_MOUSE`, `POINTER_PEN`, `POINTER_TOUCH`, `MASK_*`, `OWNER_*`, `buttonsToMask` |
| Event queue | `pushInputEvent`, `InputEventQueue`, `EV_*`, `P_*`, `POINTER_FIELDS`, `PAYLOAD`, `MOD_*`, `LOCK_ERR_*`, `WHEEL_LINE_PX`, `WHEEL_NOTCH_PX` |
| Bindings and shapes | `parseBinding`, `parseControl`, `TOUCH_BUTTON`, `TOUCH_STICK`, `PICK_SHAPE_*`, `SHAPE_STRIDE` |

## Core and math (`zorzajs/core`, `src/core/index.ts`)

Allocation-free math namespaces in gl-matrix style (`fn(out, a, b?) => out`; only `create()` and `color.rgbaFromHex()` allocate). Pure TypeScript that runs in browsers, workers, and Node.

```ts
import { color, quat, Stepper, vec3 } from 'zorzajs/core';

const dir = vec3.create();
vec3.normalize(dir, vec3.set(dir, 1, 2, -3));
const linearOrange = color.rgbaFromHex(0xff8800);
```

### Math namespaces

| Namespace | Key functions |
| --- | --- |
| `vec2` | `create`, `set`, `copy`, `add`, `sub`, `scale`, `dot`, `length`, `normalize`, `lerp` |
| `vec3` | `create`, `set`, `copy`, `add`, `sub`, `mul`, `scale`, `scaleAndAdd`, `negate`, `min`, `max`, `lerp`, `dot`, `cross`, `length`, `lengthSq`, `distance`, `normalize`, `transformMat4`, `transformMat4Dir`, `transformQuat`, `equalsApprox` |
| `vec4` | `create`, `set`, `copy`, `scale`, `dot`, `lerp`, `transformMat4` |
| `quat` | `create`, `identity`, `set`, `copy`, `fromAxisAngle`, `mul`, `rotateX`, `rotateY`, `rotateZ`, `conjugate`, `length`, `normalize`, `dot`, `slerp`, `fromEuler(out, x, y, z, order?)`, `fromYawPitchRoll`, `fromMat4` |
| `mat4` | `create`, `identity`, `copy`, `mul`, `transpose`, `invert`, `fromTRS`, `fromTranslation`, `lookAt`, `perspectiveReverseZ`, `orthographicReverseZ`, `frustumPlanes` |
| `mat34` | `create`, `identity`, `fromMat4`, `toMat4`, `writeTRS`, `writeTRS3`, `writeTRSFrom`, `mul`, `write`, `transformPoint`, `transformDir`, `uniformScale` |
| `aabb` | `create`, `empty`, `isEmpty`, `set`, `expandPoint`, `union`, `center`, `extents`, `boundingRadius`, `transformMat34`, `containsPoint`, `intersects` |
| `ray` | `create`, `set`, `fromNdc`, `intersectAabb`, `intersectSphere`, `intersectPlane`, `at` |
| `color` | `srgbToLinear`, `linearToSrgb`, `fromSrgb`, `fromHex(out, 0xRRGGBB)`, `rgbaFromHex(hex, alpha?)`, `luminance`, `pbrNeutral` |
| `scalar` | `clamp`, `saturate`, `lerp`, `smoothstep`, `damp`, `hash01`, `createRng` |

### Errors, clock, and stepping

- `EngineError` — error class thrown on invalid load-time inputs or unsupported backend features.
- `Clock` — monotonic millisecond clock interface (`() => number`).
- `Stepper`, `StepperOptions` — fixed-rate simulation loop helper (below).

### Fixed-rate stepping

Construct a `Stepper` with `StepperOptions` and a callback that accepts one step's duration in seconds. Use `rate` for steps per second and `maxSteps` for the per-call limit. If another simulation supplies a fixed timestep in seconds, pass `1 / timestep` as `rate`. `tempo` defaults to `1`.

Pass elapsed real seconds to `advance(dt)`. It returns the number of steps performed. Read `steps`, `droppedTime` (in simulation seconds), and `fraction` (`[0, 1)`) for render interpolation. With a frame-time cap, pass `budgetMs` and a monotonic `now` function returning milliseconds (a running callback may finish after the deadline).

Set `paused = true` to freeze simulation time without discarding pending backlog; call `singleStep()` while paused to advance one tick on demand. See [Sharing a fixed step with another simulation](../../guides/2d.md#sharing-a-fixed-step-with-another-simulation).
