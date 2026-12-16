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
import { createActionMap, createInput, Key } from 'zorzajs/input';

const input = createInput({ target: canvas });
const actions = createActionMap(input);
actions.action('jump', { bindings: [Key.Space, 'pad:a'] });

// Each frame:
input.beginFrame();
if (actions.pressed('jump')) playerJump();
```

### Devices, actions, and camera helpers

| Export / Member | Signature | Meaning |
| --- | --- | --- |
| `createInput` | `(options?: InputOptions) => Input` | Captures keyboard, mouse/pointer, touch, and gamepads into one per-frame snapshot (`input.beginFrame(nowMs?)`) |
| `createActionMap` | `(input: Input) => ActionMap` | Maps named actions (`map.action(name, { kind?, context?, bindings? })`) to keyboard, mouse, and gamepad controls |
| `createLook` | `(input: Input, options?: LookOptions) => Look` | First/third-person look helper supporting pointer lock, drag, touch, and stick (`LOOK_DRAG`, `LOOK_MOUSE`, `LOOK_STICK`, `LOOK_TOUCH`) |
| `createTouchControls`, `createTouchOverlay`, `readSafeArea`, `createGestures` | touch & mobile | Virtual sticks/buttons, safe-area insets, and tap/pinch/pan gesture recognizers |
| `Key`, `parseBinding`, `parseControl` | bindings | Key enum and string binding parsers |
| `CLAIM_ALL`, `CLAIM_KEYBOARD`, `CLAIM_POINTER`, `CLAIM_GAMEPAD`, `DEFAULT_UI_SELECTOR`, `isUiTarget` | focus & UI | Device claim masks and DOM UI-element filtering |
| `ACTION_BUTTON`, `ACTION_AXIS`, `ACTION_AXIS2`, `EDGE_*` | constants | Action kinds and edge triggers (`EDGE_PRESSED`, `EDGE_RELEASED`, `EDGE_TAP`, `EDGE_DOUBLE_TAP`, `EDGE_LONG_PRESS`) |

### Ray & primitive picking, replay

| Area | Exports |
| --- | --- |
| Ray builders | `rayFromCss(out, cssX, cssY, cssW, cssH, invViewProj)`, `rayFromNdc`, `rayFromPointer`, `rayFromCamera` |
| Pick lists | `createPickList(capacity)`, `addSphere`, `addBox`, `addObb`, `addPlane`, `setSphere`, `setBox`, `setObb`, `createHover`, `createDrag`, `createHit`, `resetHit`, `pick`, `raycastSpheres`, `raycastBoxes`, `raycastObbs`, `raycastPlanes`, `PICK_SHAPE_*` |
| Replay & low-level | `createRecorder`, `clearRecorder`, `recordingBytes`, `InputScript`, `InputEventQueue`, `pushInputEvent`, `InputDocumentLike` |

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
