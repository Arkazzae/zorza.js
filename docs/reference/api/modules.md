# Standalone Modules API

Entry points and primary exports for the standalone modules that run without the renderer.

## Animation (`zorzajs/anim`, `src/anim/index.ts`)

Guide: [Animation](../../guides/animation.md).

| Area | Exports |
| --- | --- |
| Setup | `loadModelAnimations(pack, modelName)` returns a promise for the model’s skeleton and clips, ready for `compileGraph`, and its selected `nodes`. Also `createSkeleton`, `createClip`, `clipMask`, `createMask`, `compileGraph`, `createAnimWorld` |
| Selected nodes | `modelNodes(pack, modelName)` returns a model's `TocModel.nodes`. `nodeJoint(nodes, name \| id)` returns a node's joint and throws on a missing or ambiguous name ([selected model nodes](../../guides/attachments-and-anchors.md#selected-model-nodes)) |
| World & instances | `world.add`, `world.remove`, `world.get`, `world.update`, `world.setParam`, `world.trigger`, `world.crossfade`, `world.setVisible`, `world.setWorldTransform`, `world.rootMotionWorld`, `world.bindMorph`, `world.events`, `world.stats` |
| Low-level events | `AnimEventQueue`, `createEventQueue`, `clearEvents`, `pushAnimEvent` |
| Procedural rigs | `addTwoBoneIK`, `addLookAt`, `addSpringChain`, `shortestArc`, `rotateJointModel`, `refreshJoint`, `chainPath`, `worldToModel`, `modelToWorld` |
| Offline compression | `compressClip` (`src/anim/compress.ts`) |
| Material tracks | `createMaterialTracks(clip, materials, offset?)` and `sampleMaterialTracks(tracks, time, scene)` (`src/anim/material-tracks.ts`): a clip's `KHR_animation_pointer` texture-transform tracks, written through `Scene.setTextureTransform` without allocating ([animating a material](../../guides/materials-and-textures.md#animating-a-material)) |

## Audio (`zorzajs/audio`, `src/audio/index.ts`)

Guide: [Audio](../../guides/audio.md).

| Area | Exports |
| --- | --- |
| Engine | `createAudio`, `ZorzaAudio`, `AudioEngine`, `MusicPlayer`, `DialogueSystem` |
| Events | `AudioEvents`, `EVENT_NAMES`, `EV_ENDED`, `EV_STOPPED`, `EV_STOLEN`, `EV_VIRTUAL`, `EV_REAL`, `EV_REFUSED`, `EV_EXPIRED`, `EV_STALLED`, `EV_ERROR`, `EV_UNLOCKED`, `EV_STATE` |
| Types | `AutomationCurve` for gain and filter ramps, `AudioDocumentLike` for the audio host |
| Utilities | `dbToGain`, `gainToDb`, `REVERB_PRESETS`, `generateImpulse`, `computeRms`, `envelopeFromData`, `sampleEnvelope`, `mouthOpen`, `scanLibrary`, `entryToDef`, `parseClipName`, `parseSprite`, `sniffFormat`, `formatFromUrl`, `FORMAT_MIME` |

## Input (`zorzajs/input`, `src/input/index.ts`)

Guide: [Input](../../guides/input.md).

| Area | Exports |
| --- | --- |
| Core | `createInput`, `Key`, `CLAIM_ALL`, `CLAIM_KEYBOARD`, `CLAIM_POINTER`, `CLAIM_GAMEPAD`, `DEFAULT_UI_SELECTOR`, `isUiTarget` |
| Actions | `map.action(name, { kind?, context?, bindings? })` registers default bindings. `input.beginFrame(nowMs?)` snapshots devices using the input clock by default. Also `createActionMap`, `parseBinding`, `parseControl`, `ACTION_BUTTON`, `ACTION_AXIS`, `ACTION_AXIS2`, `EDGE_PRESSED`, `EDGE_RELEASED`, `EDGE_TAP`, `EDGE_DOUBLE_TAP`, `EDGE_LONG_PRESS` |
| Camera, touch & gestures | `createLook`, `LOOK_DRAG`, `LOOK_MOUSE`, `LOOK_STICK`, `LOOK_TOUCH`, `createTouchControls`, `createTouchOverlay`, `readSafeArea`, `createGestures` |
| Picking | `createPickList`, `addSphere`, `addBox`, `addObb`, `addPlane`, `setSphere`, `setBox`, `setObb`, `createHover`, `createDrag`, `createHit`, `resetHit`, `pick`, `rayFromCamera`, `rayFromCss`, `rayFromNdc`, `rayFromPointer`, `raycastSpheres`, `raycastBoxes`, `raycastObbs`, `raycastPlanes` |
| Picking shape tags | `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE`, `PICK_SHAPE_SPHERE` |
| Low-level input | `InputDocumentLike`, `InputEventQueue`, `pushInputEvent` |
| Replay | `createRecorder`, `clearRecorder`, `recordingBytes`, `InputScript` |

## Core and math (`zorzajs/core`, `src/core/index.ts`)

Math functions that take `out` reuse the supplied storage. Constructors such as `vec3.create()` and `color.rgbaFromHex()` return new values.

| Area | Exports |
| --- | --- |
| Namespaces | `vec2`, `vec3`, `vec4`, `quat` (incl. `quat.fromEuler(out, x, y, z, order = 'XYZ')`), `mat4` (incl. `mat4.perspectiveReverseZ`), `mat34`, `aabb`, `ray`, `color` (incl. `color.rgbaFromHex(hex, alpha = 1)`, `color.fromHex(out, 0xRRGGBB)`, `color.srgbToLinear`, `color.linearToSrgb`), `scalar` |
| Errors & clock | `EngineError`, `type Clock` |
