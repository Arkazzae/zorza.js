# API reference

Signatures and defaults of the engine's public API, as `src/engine.ts` exports it, plus the pack reader that produces the renderer's content. For a task-oriented introduction see the [guides](../README.md#guides); for the contract behind the API see [ARCHITECTURE.md §10](../../ARCHITECTURE.md#10-public-api-shape).

A game that [installs the package](../start/installing.md) imports everything on this page from `zorzajs` (`src/index.ts`, which re-exports `src/engine.ts` and adds the pack reader, `EngineError`, `MaterialSpecular` and the [orbit camera](#orbit-camera)):

```ts
import { createEngine, lookAt, fetchPackStream, placeModel, EngineError } from 'zorzajs';
```

Pages inside this repository import by relative path, with the `.ts` extension; `tools/build.ts` turns those into `.js` in `dist/`:

```ts
import { createEngine, lookAt } from '../../src/engine.ts';
import { fetchPackStream, placeModel } from '../../src/asset/pack-reader.ts';
```

Animation, audio, input, physics and math are separate modules with entries of their own (`zorzajs/anim`, `zorzajs/audio`, `zorzajs/input`, `zorzajs/physics`, `zorzajs/core`; in the repository `src/anim/index.ts`, `src/audio/index.ts`, `src/input/index.ts`, `src/physics/index.ts`, `src/core/index.ts`); physics is listed in its own section below, the others at the end of this page, and each is covered by its guide. Meshes built in code are also an entry of their own without the renderer (`zorzajs/geometry`, `src/asset/geometry.ts`), [below](#meshes-built-in-code). The whole API on one screen: the [API digest](api-digest.md).

`EngineError` (thrown for invalid content and for calls on a destroyed engine or scene) is defined in `src/core/assert.ts`. It is exported by `zorzajs` and `zorzajs/core`, not by `src/engine.ts`; code that imports `src/engine.ts` matches it by `error.name === 'EngineError'`.

## Contents

- [Engine](#engine)
- [Scene](#scene)
- [Camera](#camera)
- [Post](#post)
- [Particles](#particles)
- [Anchors](#anchors)
- [Lights and content](#lights-and-content)
- [Meshes built in code](#meshes-built-in-code)
- [Normal maps from heights](#normal-maps-from-heights)
- [Stats](#stats)
- [Pack reader](#pack-reader)
- [Physics](#physics)
- [Other modules](#other-modules)

## Engine

```ts
createEngine(canvas: HTMLCanvasElement | OffscreenCanvas, options?: EngineOptions): Promise<Engine>
```

Requests a WebGPU adapter and device, configures the canvas (opaque), and compiles the engine's base pipelines. Throws an `EngineError` when WebGPU, an adapter or a canvas context is not available; without an adapter the message names the reason `checkSupport` reports (below), says what to do and links the [browser requirements](../start/requirements.md#browser). A software fallback adapter starts (`caps.isFallbackAdapter`). A failed start-up keeps no device.

```ts
checkSupport(options?: { powerPreference?: GPUPowerPreference }): Promise<WebGPUSupport>
isWebGPUAvailable(): Promise<boolean>
```

`checkSupport` makes the adapter request `createEngine` makes (`powerPreference` default `'high-performance'`), lets the adapter go and never throws. Call it before `createEngine` to show a page of your own instead of an error. `WebGPUSupport` is `{ supported, status, message }`: `supported` is true when `createEngine` can get an adapter; `message` says what is missing and what to do, for a page to show (empty for `'ok'`).

| `status` | `supported` | Meaning |
| --- | --- | --- |
| `'ok'` | `true` | A hardware adapter. |
| `'fallback-adapter'` | `true` | Only a software adapter: the engine starts, far slower than on a GPU. |
| `'insecure-context'` | `false` | The page is not a secure context, so the browser hides WebGPU: serve it over `https://`, or from `localhost`. |
| `'no-webgpu'` | `false` | `navigator.gpu` is missing: an old browser, WebGPU switched off, or not supported on that system yet. |
| `'no-adapter'` | `false` | `navigator.gpu` offers no adapter: hardware acceleration off, a blocklisted GPU or driver, or a machine without a usable GPU (headless or virtual). |

`isWebGPUAvailable()` is `(await checkSupport()).supported`, so it is true for a fallback adapter too.

| `EngineOptions` field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `tier` | `'low' \| 'medium' \| 'high' \| 'ultra'` | `'high'` | Selects the [quality knobs](../guides/post-processing-and-quality.md#quality-tiers). |
| `fixedDt` | `number` | `0` | When above 0, every step advances the clock by exactly this many seconds (deterministic runs). |
| `timestamps` | `boolean` | on when the adapter offers `timestamp-query` | `false` turns timestamp queries off even when available. |
| `onError` | `(message: string) => void` | logs to `console.error` | Called for every uncaptured GPU error and for device loss. |
| `gpu` | `{ powerPreference?, disableFeatures? }` | `'high-performance'`, none | `disableFeatures` names optional device features to leave off (testing fallbacks). |

| `Engine` member | Type | Meaning |
| --- | --- | --- |
| `stats` | `Stats` | One preallocated record, updated every frame. See [stats](stats.md). |
| `knobs` | `QualityKnobs` | The tier's settings (read-only). |
| `caps` | `Caps` | Optional features the adapter offered: `bc`, `astc`, `etc2`, `timestampQuery`, `hdrCompact`, `floatFilter`, plus `vendor`, `architecture` and `isFallbackAdapter`. |
| `clock` | `Clock` | `time` (seconds), `dt`, `frame`, `frameMs`, `fixedDt`, `maxDt` (0.1 s, the upper bound of a real-time step). |
| `post` | `PostSettings` | The post-processing record; write fields at any time. See [Post](#post). |
| `setColorLut(lut)` | `(lut: ColorLut \| null) => void` | Replaces the colour-grading LUT (`null` = neutral). Uploads: call at load or on a scene change. |
| `createScene(content, options?)` | `Promise<Scene>` | Builds a scene from [`SceneContent`](#lights-and-content). Compiles the pipelines its content needs before it resolves. |
| `createCamera(fovY?, near?)` | `Camera` | `fovY` in radians (default 50 degrees), `near` in metres (default 0.05). |
| `resize(cssWidth, cssHeight, devicePixelRatio)` | `void` | Sets the canvas backing store to CSS size times the ratio, capped by the tier's `maxDpr`. Also the CSS size anchors are reported in. |
| `frame(scene, camera, now, update?)` | `void` | Advances the clock to `now` (a `requestAnimationFrame` timestamp in ms) and renders one frame, for games that own their loop. |
| `start(scene, camera, update?, after?)` | `void` | Runs the `requestAnimationFrame` loop. `update(dt, time)` runs first in every frame; `after()` runs once the frame is submitted. The loop stops before its next frame when its scene is destroyed. |
| `stop()` | `void` | Stops the loop. |
| `destroy()` | `void` | Stops the loop, destroys every scene still alive, releases the engine's GPU objects and the device. A second call does nothing. |
| `destroyed` | `boolean` | True once `destroy()` was called. |

Every frame runs in this order: the game's `update`, the removal flush, the attachment resolver, the renderer (uploads, culling, passes), the anchor projection ([ARCHITECTURE.md §15](../../ARCHITECTURE.md#15-instance-lifecycle-and-attachments-srccorehandlets-srcrenderdynamic-drawsts-srcscene-srcanim)).

`SceneOptions`, the second argument of `createScene`:

| Field | Default | Meaning |
| --- | --- | --- |
| `dynamicCapacity` | 1024 | Initial dynamic instance capacity. Grows on spawn. |
| `maxInstances` | the larger of 65 535 and `dynamicCapacity` | The most dynamic instances alive at once. It also sets how many reuses of one slot pass before its handles repeat (see [handles](../guides/scenes-and-instances.md#handles-and-their-limit)). |
| `jointCapacity` | 1024 | Initial joint capacity beyond the identity block. Grows on `allocateJoints`. |
| `maxLights` | the larger of 64 and the content's light count | Size of the light list. |
| `mergeStatics` | `true` | Merge singleton static meshes per chunk and material. |
| `chunkSize` | 16 | Edge of the static chunk grid, in metres. Must be positive. |
| `keepMergedSources` | `false` | Keep meshes on the GPU even when every placement of them was merged into static geometry. Without it, spawning such a mesh fails. |
| `lightCulling` | `'auto'` | `'flat'`, `'clustered'` or `'auto'`; see [lights](../guides/lights-and-shadows.md#many-lights). |
| `fog` | none | A `FogDesc` `{ color?, density? }`: the scene is built with fog and has a live `scene.fog`. Without it the scene has no fog and cannot gain it. See [fog](../guides/fog.md). |
| `particles` | none | `ParticleKindDesc[]`: the kinds of particle emitter the scene can make. Their pipelines compile and their buffers are made while it loads; `scene.particles` adds emitters of them at run time. Without it the scene has no particles and nothing of them is compiled, allocated or drawn. See [Particles](#particles) and the [particles guide](../guides/particles.md). |
| `stretch` | none | Meshes (indices or names; `true`: every mesh) whose dynamic instances may take a per-axis scale, mirrors included (`setScale`). Every instance of a listed mesh draws through its stretch pipelines, its proportions 1 until set; their stretch and mirror pipelines are compiled while the scene loads and the dynamic set keeps 16 more bytes per slot. Instances of other meshes, and a scene without it, are exactly what they were. See [per-axis scale](../guides/scenes-and-instances.md#per-axis-scale-and-mirrors). |

## Scene

A `Scene` is built by `engine.createScene` and owns its GPU objects. Handles are small non-negative integers (a slot and a generation); `0` is never a live handle.

| Member | Signature | Meaning |
| --- | --- | --- |
| `spawn` | `(mesh: number \| string, options?: SpawnOptions) => number` | Spawns a dynamic instance of a mesh, by index or by mesh name, and returns its handle. Fails when the mesh name is unknown or the mesh was merged into static geometry and not kept. |
| `despawn` | `(handle) => boolean` | The handle is dead from this call on; the instance disappears at this frame's flush. `false` for a dead handle. |
| `isAlive` | `(handle) => boolean` | |
| `handleEpoch` | `(handle) => number` | The handle's epoch, or `-1` for a dead one. Store it next to a handle you keep for long. |
| `isAliveSince` | `(handle, epoch) => boolean` | `isAlive`, and false when the handle names a later instance after the slot's handles repeated. |
| `slotOf` | `(handle) => number` | Transform slot of a live handle, or `-1`. |
| `instancesAlive`, `maxInstances`, `generationLimit` | `number` (read-only) | Live instances; the handle split in use; reuses of one slot before its handles repeat. |
| `setTransform` | `(handle, px, py, pz, qx, qy, qz, qw, scale) => void` | Position, unit quaternion `[x, y, z, w]` and uniform scale. A dead handle is ignored. On an instance of a mesh listed in `SceneOptions.stretch` the scale sets the largest axis and keeps the per-axis ratios, and a negative one mirrors it through its origin. A negative scale on an instance of any other mesh is not supported. |
| `setScale` | `(handle, sx, sy, sz) => void` | Per-axis scale; negative components mirror (an odd number of them reverses the winding, which the instance then draws with clockwise front faces). Unequal or negative components need the mesh listed in `SceneOptions.stretch`, otherwise it throws naming the mesh; equal non-negative ones write the uniform scale. Throws on a non-finite component. Allocation-free. |
| `setTransformAxes` | `(handle, px, py, pz, qx, qy, qz, qw, sx, sy, sz) => void` | `setTransform` with a per-axis scale (`setScale`'s rules). |
| `setPosition` | `(handle, px, py, pz) => void` | |
| `transforms` | `Float32Array` (read-only) | 8 floats per slot: `px, py, pz, scale, qx, qy, qz, qw`, at `slotOf(handle) * 8`. Replaced when spawning grows storage, so read it after spawning. |
| `markMoved` | `(firstSlot, count) => void` | Marks slots written directly through `transforms`. |
| `stretch` | `Float32Array` (read-only) | 4 floats per slot, `rx, ry, rz, 0` at `slotOf(handle) * 4`: each axis scale divided by the slot's word 3 (`transforms[slot * 8 + 3]`), which must be the largest absolute axis scale, so ratios lie in [-1, 1], negative on a mirrored axis. Unchecked, like `transforms`; `writeScale` splits a scale. Empty in a scene without `SceneOptions.stretch`; replaced when spawning grows storage. |
| `markStretched` | `(firstSlot, count) => void` | Marks slots whose ratios were written through `stretch`; they are uploaded, count as moved for the shadow views, and a slot whose mirror changed is re-sorted. |
| `setTint` | `(handle, r, g, b, a) => void` | Linear RGBA multiplied into the base colour and alpha. |
| `setUvTransform` | `(handle, scaleU, scaleV, offsetU, offsetV) => void` | Per-instance UV transform of a dynamic instance: `uv = uv0 × scale + offset` after the material's own placement, on every submesh, so the material's textures move as one, in its shadow too (a mask's cutout). A spawn starts at `(1, 1, 0, 0)`. Only a changed value is written and uploaded (the instance's records, once). No rotation. Throws on a non-finite value; no-op for a dead handle. Allocation-free (a scene's first call allocates its per-instance state). Sprite sheets: `spriteCell`. |
| `setMaterial` | `(handle, material, submesh?) => void` | Gives submesh `submesh` of a dynamic instance another of the scene's materials (an index into `SceneContent.materials`), or every submesh when `submesh` is omitted, in place: handle, transform, per-axis scale and mirror, tint, UV transform, joints, morph weights, light mask, visibility, shadow flag and attachments stay. Any alpha mode may replace any other; the material must fit the UVs the submesh was packed with, as for `SpawnOptions.materials`. Only a submesh whose material changes is written and uploaded; a shadow caster whose cast shadow changes (a mask's cutout, or to or from `blend`/`additive`) refreshes the views that hold it. Every material of the scene has its pipelines on every mesh of the scene from `createScene`, so nothing compiles; a material without one throws an `EngineError` naming it, as do a material or submesh out of range and a material that does not fit, before anything changes. No-op for a dead handle. Allocation-free (the first instance given a new combination of mesh and materials, or of draw state, allocates as a spawn of it would). Statics cannot change material. See [changing an instance's material](../guides/scenes-and-instances.md#changing-an-instances-material). |
| `setVisible` | `(handle, visible) => void` | |
| `setMorphWeights` | `(handle, weights: ArrayLike<number>, offset = 0) => void` | Morph weights of an instance of a mesh with morph targets: `weights[offset ...]`, one per target; when the array ends sooner the rest keep theirs. Only a changed weight is uploaded. A no-op for a dead handle or a mesh without targets. Allocation-free. |
| `setLayerIntensity` | `(layer, value) => void` | Intensity multiplier of light layer 0 to 7 (direct and baked light). |
| `setLight` | `(index, light: LightDesc) => void` | Adds or replaces light `index` (below `SceneOptions.maxLights`). A light cannot gain shadows after build or change kind while shadowed. |
| `setLightPosition`, `setLightDirection` | `(light, x, y, z) => void` | Move a light, or point a spot light or the sun (normalised). |
| `lightCulling` | `'auto' \| 'flat' \| 'clustered'` | Read and write at any time. |
| `allocateJoints` | `(count) => number` | Reserves joint matrices (identity); returns the first joint index for `SpawnOptions.jointOffset`. |
| `freeJoints` | `(first, count) => void` | Gives joints back. Freeing twice is ignored. |
| `joints` | `Float32Array` (read-only) | 12 floats (a 3×4 matrix, three rows) per joint. Replaced when `allocateJoints` grows it. |
| `markJoints` | `(first, count) => void` | |
| `attach` | `(child, parent, options?: AttachOptions) => boolean` | Attaches `child` to `parent`, or to a joint of the animated instance that skins `parent`. `false` when either handle is dead. Fails on a cycle or a chain deeper than `MAX_ATTACH_DEPTH` (8). |
| `detach` | `(child) => boolean` | Detaches in place; the world transform does not change. |
| `setAttachmentOffset` | `(child, offset: ArrayLike<number>) => boolean` | Offset layout: `px, py, pz, scale, qx, qy, qz, qw`, and optionally `sx, sy, sz`: factors per axis of the offset's scale, for a child of a listed mesh (8 numbers leave them at 1). |
| `parentOf` | `(child) => number` | Parent handle, else 0. |
| `anchors`, `addAnchor`, `addInstanceAnchor`, `setAnchorPosition`, `removeAnchor` | see [Anchors](#anchors) | |
| `exposure` | `number` (default 1) | Manual exposure multiplier; multiplied by auto exposure when that is on. |
| `envIntensity` | `number` (default 1) | Intensity of the environment lighting. |
| `clearColor` | `Float64Array` (3) | Background where nothing is drawn: linear scene-referred RGB, default `(0.012, 0.010, 0.009)`. Write the components. |
| `fog` | `Fog \| null` (read-only reference) | The fog of a scene built with `SceneOptions.fog`, else `null`: `color` (`Float64Array` (3), linear scene-referred RGB; write the components) and `density` (per metre, along the view depth). Write the fields at any time; the next frame applies them at no cost. See [fog](../guides/fog.md). |
| `particles` | `Particles \| null` (read-only reference) | The particles of a scene built with `SceneOptions.particles`, else `null`. See [Particles](#particles). On a destroyed scene its queries and writes do nothing and `addEmitter` throws. |
| `meshIndex` | `(name) => number` | Index of a mesh by name; fails for an unknown name. |
| `internal`, `attachments` | read-only | Renderer and attachment state for tools and tests. Throw once the scene is destroyed. |
| `destroy()`, `destroyed` | | Releases everything the scene owns. After it, queries and writes are no-ops with the dead-handle answer and calls that create something throw. A second call does nothing. |

`SpawnOptions`:

| Field | Default | Meaning |
| --- | --- | --- |
| `materials` | the mesh's | Per-submesh material overrides, as scene material indices. A material whose UVs were written for its texture transform cannot replace one packed without it, nor the reverse. |
| `tint` | white | Linear RGBA. |
| `lightMask` | all channels | Light channels the instance receives (bit i = channel i). |
| `jointOffset` | none | First joint of this instance in the scene's joint buffer (skinned meshes). |
| `visible` | `true` | |
| `castShadows` | `true` | Blended and additive materials never cast. |
| `morphWeights` | the mesh's defaults | One weight per morph target. A length other than the number of targets fails, and so does giving them for a mesh without targets. |

`AttachOptions`:

| Field | Default | Meaning |
| --- | --- | --- |
| `offset` | identity | Offset in the parent's space: `px, py, pz, scale, qx, qy, qz, qw`, and optionally three factors per axis of its scale for a child of a listed mesh. |
| `keepWorld` | `false` | Compute the offset so the child stays where it is now. Overrides `offset`. |
| `joint` | none | `{ source, index }`: follow joint `index` of an animated instance (`source` is an `AnimInstance`, or anything with its shape). |
| `onParentRemoved` | `'remove'` | `'remove'` despawns the child with its parent; `'detach'` leaves it in place. |

`writeScale(transforms, stretch, slot, sx, sy, sz) => number` (exported from `src/engine.ts`) writes word 3 of `transforms` (the largest absolute component) and the slot's ratios into `stretch`, and returns 1 when an odd number of components is negative. Mark both: `markMoved` and `markStretched`.

`spriteCell(out, columns, rows, frame) => out` (exported from `src/engine.ts`) writes `[scaleU, scaleV, offsetU, offsetV]` for `setUvTransform` that shows cell `frame` of a sprite sheet of `columns` × `rows` equal cells, numbered row by row from the top left; `frame` wraps both ways and a fraction is rounded down. Pure, allocation-free.

## Camera

```ts
interface Camera {
  readonly position: Float32Array;   // 3
  readonly target: Float32Array;     // 3
  readonly up: Float32Array;         // 3, default (0, 1, 0)
  fovY: number;                      // radians
  near: number;                      // metres
  aspect: number;                    // set by the renderer every frame
  readonly view: Float32Array;       // 16, column-major
  readonly proj: Float32Array;       // 16
  readonly viewProj: Float32Array;   // 16
  readonly invViewProj: Float32Array; // 16
  readonly planes: Float32Array;     // 24: left, right, bottom, top, near, far (degenerate)
}
```

| Function | Meaning |
| --- | --- |
| `lookAt(camera, ex, ey, ez, tx, ty, tz)` | Writes the eye position and the target. |
| `updateCamera(camera, aspect)` | Recomputes the matrices for an aspect ratio. The renderer calls it every frame; call it yourself when you need fresh matrices before the next frame (for picking, for example). |

The projection is reverse-Z with an infinite far plane (near maps to 1, far to 0). The default position is `(0, 1.5, 4)` looking at the origin.

### Orbit camera

`src/scene/orbit.ts`, exported by `zorzajs` (not by `src/engine.ts`). Allocation-free per frame. Task-oriented introduction: [orbit camera controls](../guides/input.md#orbit-camera-controls).

| Function | Meaning |
| --- | --- |
| `createOrbit(yaw?, pitch?, distance?, options?)` | A new `Orbit` (defaults 0.6, 0.35, 6). `options` (`OrbitOptions`) sets any field below, and `target`, `minTarget`, `maxTarget` from arrays. |
| `attachOrbit(orbit, element, keyTarget?)` | Listens on `element`: left-drag or one finger rotates; right-drag, Shift-drag (or Ctrl, Cmd) or two fingers pan; the wheel, middle-drag or a pinch zoom; keys on `keyTarget` (default the element, which then needs a `tabindex`) when `enableKeys`. Captures the pointer while dragging, sets `touch-action: none` on the element and suppresses its context menu while `enablePan`. Returns a detach function that removes every listener, releases the capture and restores `touch-action`. |
| `updateOrbit(orbit, dt)` | Applies the motion due over `dt` seconds (eased input, the glide after a release, a `focusOrbit` move); returns `true` while motion remains. Needed once per frame, before `applyOrbit`, with `damping`, `inertia` or an eased `focusOrbit`; with nothing in motion it changes nothing. |
| `applyOrbit(orbit, camera)` | Writes the pose into the camera with `lookAt`, and copies `camera.fovY` into `orbit.fovY`. |
| `focusOrbit(orbit, x, y, z, distance?, time?)` | Moves the target to the point and the distance (default: kept) with the time constant `time` in seconds (default `damping`; 0 jumps). Yaw and pitch are kept; pan and zoom in motion are dropped. To frame a sphere of radius r: `distance = r / Math.sin(camera.fovY / 2)`. |
| `stopOrbit(orbit)` | Drops all motion still due; the pose stays where it is. |

| `Orbit` field | Default | Meaning |
| --- | --- | --- |
| `yaw`, `pitch`, `distance`, `target` | 0.6, 0.35, 6, origin | The pose `applyOrbit` shows: yaw about +Y (0 puts the camera on the +Z side of the target), pitch positive above it. Writing it moves the camera at once. |
| `minDistance`, `maxDistance` | 0.5, 100 | Distance limits. |
| `minPitch`, `maxPitch` | −1.45, 1.45 | Pitch limits in radians, never beyond ±(π/2 − 0.001). |
| `minYaw`, `maxYaw` | −∞, ∞ | Yaw limits in radians. |
| `minTarget`, `maxTarget` | −∞, ∞ per axis | The box the target stays in (pan and focus). |
| `damping` | 0 | Seconds: input reaches the pose with this time constant (63 % after one, 95 % after three) and the pose glides on by what is left when a drag ends. 0: input moves the pose in the event handler, and `updateOrbit` is not needed. |
| `inertia` | 0 | Seconds: when longer than `damping`, a released drag keeps its speed and slows down with this time constant, so a flick glides on. A drag held still before release does not glide; a new press stops a glide. |
| `enableRotate`, `enablePan`, `enableZoom` | `true` | Turn rotating, panning and zooming on or off. |
| `enableKeys` | `false` | Arrow keys rotate (each arrow moves the camera its way), Shift and an arrow pans, `+` and `-` zoom. A press acts like a 16-pixel drag or a 100-pixel wheel step. |
| `rotateSpeed` | 0.005 | Radians per CSS pixel of drag. |
| `panSpeed` | 1 | 1: the point under the cursor, at the target's depth, follows the cursor. |
| `zoomSpeed` | 0.001 | The distance is multiplied by `exp(deltaY · zoomSpeed)` per wheel event (line and page deltas count as 16 and 100 pixels). |
| `zoomToCursor` | `false` | Wheel, pinch and middle-drag zoom towards the point under the cursor instead of the middle of the view. |
| `fovY` | 50° | The vertical field of view pan and zoom-to-cursor scale with; `applyOrbit` keeps it equal to the camera's. |
| `motion` | | Motion still due (internal layout). |

Each kind of motion decays exponentially and moves the pose by exactly what the decay removed, so the result after a second is the same in 30 steps of `updateOrbit` or in 144. Coming from three.js's `OrbitControls`: `enableDamping: true, dampingFactor: f` (per frame, at 60 Hz) is `damping: −1 / (60 · ln(1 − f))` seconds, 0.325 s for the default 0.05; `rotateSpeed: r` is `rotateSpeed: 2π · r / element.clientHeight`; `zoomSpeed: z` is about `zoomSpeed: 0.0005 · z`; `panSpeed`, `target`, `minDistance`, `maxDistance`, `enableRotate`, `enablePan`, `enableZoom` and `zoomToCursor` mean the same; `minPolarAngle` and `maxPolarAngle` (from straight up) are `maxPitch = π/2 − minPolarAngle` and `minPitch = π/2 − maxPolarAngle`; `minAzimuthAngle`, `maxAzimuthAngle` are `minYaw`, `maxYaw`; `listenToKeyEvents(window)` is `enableKeys: true` with `window` as `keyTarget` (three.js's arrows pan and Shift-arrows rotate; here the other way round). From Babylon's `ArcRotateCamera`: `beta` is `π/2 − pitch` and `radius` is `distance`, while `alpha` is a yaw measured from +X in Babylon's left-handed frame; the `lower…Limit` and `upper…Limit` fields are the min and max fields; `inertia: i` (per frame) is about `damping: −1 / (60 · ln i)` seconds; `zoomToMouseLocation` is `zoomToCursor`.

## Post

`engine.post` is a plain `PostSettings` record. `createPostSettings()` returns one with the defaults. Fields, defaults and effects are in the [post-processing guide](../guides/post-processing-and-quality.md#settings).

| Export | Signature | Meaning |
| --- | --- | --- |
| `createPostSettings` | `() => PostSettings` | |
| `generateLut` | `(size, transform: (rgb: Float64Array) => void) => ColorLut` | Builds a LUT from a function of display-encoded colour; `rgb` is in [0, 1] on the way in and out. Load time. |
| `neutralLut` | `(size = 32) => ColorLut` | The identity LUT. |
| `neutralStrip` | `(size = 32) => { width, height, pixels }` | The neutral horizontal strip (RGBA8) an artist grades in an image editor. |
| `lutFromStrip` | `(pixels, width, height) => ColorLut` | Reads strip pixels (RGBA8, top row first). Horizontal and vertical strips are accepted. |
| `lutFromImage` | `(image: ImageBitmap) => ColorLut` | Reads a decoded strip image. Browser only, load time. |
| `sceneColorForDisplay` | `(out: Float64Array, srgb: ArrayLike<number>, toneMapper = 'neutral', exposure = 1) => Float64Array` | The linear scene colour that the output pass shows as the sRGB colour `srgb` (components in [0, 1]) under that tone mapper and exposure: for a fog or clear colour known by its displayed value. Exact with bloom, the LUT, vignette and grain off; a colour the curve cannot produce gives the nearest it reaches. See [fog](../guides/fog.md#fog-and-tone-mapping). |

`ToneMapper` is `'neutral' | 'aces' | 'agx' | 'none'`.

## Particles

`scene.particles` (`Particles`, from `src/fx/particles.ts`; ARCHITECTURE §18). Emitter handles have the shape of instance handles; `0` is never a live handle, and every call with a dead handle does nothing. Every method is allocation-free.

| Member | Signature | Meaning |
| --- | --- | --- |
| `kinds` | `readonly string[]` | The kinds' names, in `SceneOptions.particles` order. |
| `kindIndex` | `(name) => number` | Index of a kind; an `EngineError` for an unknown name. |
| `addEmitter` | `(kind: number \| string, options?: EmitterOptions) => number` | An emitter of the kind; returns its handle, or 0 when every emitter of the kind is in use (`maxEmitters`; a removed emitter is in use until its last particle dies, unless removed at once). Compiles and allocates nothing. |
| `removeEmitter` | `(emitter, immediate = false) => boolean` | The handle is dead at once and nothing more spawns; the particles live out their lives, or with `immediate` vanish now. False for a dead handle. |
| `isEmitterAlive` | `(emitter) => boolean` | |
| `setEmitterTransform` | `(emitter, px, py, pz, qx, qy, qz, qw) => void` | World position and rotation (unit quaternion). New particles start along the path from the last position and inherit the move's velocity by the kind's `inherit`; the first call after `addEmitter` places it without a path. |
| `setEmitterPosition` | `(emitter, px, py, pz) => void` | The same with the rotation kept. |
| `setEmitterRate` | `(emitter, rate) => void` | Particles per second from now on; 0 stops the stream. |
| `stopEmitter` | `(emitter) => void` | `setEmitterRate(emitter, 0)`. |
| `burst` | `(emitter, count) => void` | Spawns `count` particles in the next frame at the emitter's pose. Beyond the ring's room they are dropped (`stats.particles.dropped`). |
| `attachEmitter` | `(emitter, instance, offset?: ArrayLike<number>) => boolean` | Follow a scene instance at `offset` in its frame: `[px, py, pz]` or `[px, py, pz, qx, qy, qz, qw]`, the position scaled by the instance's uniform scale. When the instance is removed the emitter is removed, its particles living out their lives. False for a dead emitter or instance. |
| `detachEmitter` | `(emitter) => boolean` | Stop following; the emitter stays where it is. |
| `timeScale` | `number` (default 1) | Multiplies the frame time the particle clock advances by; 0 holds every particle and spawns nothing. |
| `time` | `number` (read-only) | The particle clock, seconds. |
| `emitters` | `number` (read-only) | Emitters that exist, removed ones still draining included. |

`EmitterOptions`: `rate` (default the kind's), `position` (`[x, y, z]`, default the origin), `rotation` (`[x, y, z, w]`), `attach` (an instance handle) and `offset` (as for `attachEmitter`).

`ParticleKindDesc`, one entry of `SceneOptions.particles`. Every field is checked when the scene is built, and a bad one fails with an `EngineError` naming the kind and the field.

| Field | Default | Meaning |
| --- | --- | --- |
| `name` | required | Unique among the scene's kinds. |
| `capacity` | required | Particles one emitter holds at once (its ring). Spawns beyond it are dropped. |
| `maxEmitters` | 4 | Emitters of this kind that can exist at once; `maxEmitters × capacity × 32` bytes of GPU buffer, at most 4 194 304 particles. |
| `rate` | 0 | Particles per second of a new emitter. |
| `life` | required | Seconds, a number or `[min, max]`; above 0, at most 256. |
| `shape` | `{ kind: 'point' }` | Start points in the emitter's frame: `{ kind: 'sphere', radius, surface? }`, `{ kind: 'box', size: [x, y, z] }` (full extents), `{ kind: 'disc', radius }` or `{ kind: 'cone', radius, angle }` (a disc across `direction`, directions tilted outward by up to `angle` at the rim). |
| `direction` | `[0, 1, 0]` | Direction in the emitter's frame. |
| `spread` | 0 | Half-angle of the cone of directions around it, radians (π: every direction). |
| `radial` | `false` | Directions from the shape's centre through each start point instead. |
| `speed` | 0 | m/s, a number or a range. |
| `inherit` | 0 | Share of the emitter's own velocity a particle starts with. |
| `gravity` | `[0, 0, 0]` | Acceleration, m/s². |
| `drag` | 0 | Linear drag, 1/s. Not with a bouncing ground. |
| `turbulence` | none | `{ amplitude, frequency }`: a sinusoidal wander per axis (metres, Hz). |
| `ground` | none | A plane at `height` (default 0): particles bounce on it (`bounce`, the vertical speed kept, at most 0.95, default 0.4; `friction`, the horizontal speed kept per bounce, default 0.8), or with `kill: true` die on reaching it. |
| `size` | required | Billboard width, metres, a number or a range. |
| `sizeOverLife` | 1 | Keys `[t, factor]`, t from 0 to 1. |
| `color` | white | One linear RGBA (above 1 for light; straight alpha), or keys `[t, r, g, b, a]`. |
| `rotation`, `spin` | 0 | First rotation (radians) and spin (radians per second) of camera-facing billboards, numbers or ranges. |
| `align` | `'camera'` | `'velocity'`: stretched along the velocity. |
| `stretch` | 0 | Velocity-aligned billboards are longer by speed × stretch metres. |
| `blend` | `'additive'` | `'premultiplied'`: hides what is behind by its alpha. |
| `sort` | `false` | Premultiplied kinds: each emitter's particles drawn far to near, sorted on the CPU every frame. |
| `texture` | none | Index into the scene's textures; without one, a round soft dot. |
| `sheet` | none | `{ columns, rows, frames?, fps?, randomStart? }`: the texture is a sheet of frames, played at `fps` (0: once over the life). |
| `soft` | 0 | Fade over this many metres in front of surfaces (high and ultra tiers). |
| `lit` | `false` | Shade with the environment and the first directional light. |
| `fog` | `true` | In a scene with fog, whether these particles are fogged. |

## Anchors

Anchors pin HTML elements to points in the scene. Handles have the same shape as instance handles. See the [scenes guide](../guides/scenes-and-instances.md#anchors-for-html-interfaces) for a worked example.

| Export | Signature | Meaning |
| --- | --- | --- |
| `scene.addAnchor` | `(x, y, z) => number` | An anchor at a world position. |
| `scene.addInstanceAnchor` | `(instance, x, y, z) => number` | Follows an instance; the offset is in the instance's local space. Invisible once the instance is removed. |
| `scene.setAnchorPosition`, `scene.removeAnchor` | `(anchor, x, y, z)`, `(anchor)` | |
| `scene.anchors.out` | `Float32Array` | `ANCHOR_FIELDS` (4) floats per anchor, at `anchorOffset(scene.anchors, anchor)`: `A_X`, `A_Y` (CSS pixels from the canvas's top-left corner), `A_DEPTH` (view depth), `A_VISIBLE` (non-zero when in front of the near plane and inside the viewport). |
| `isAnchorAlive` | `(anchors, anchor) => boolean` | |
| `createAnchorElements` | `(anchors, capacity = 64, threshold = 0.1) => AnchorElements` | Optional DOM helper. A position that moved by at most `threshold` CSS pixels is not written again. |
| `bindAnchorElement` | `(e, anchor, element) => number` | Binds an element; returns its index. Fails when the list is full. |
| `rebindAnchorElement` | `(e, index, anchor) => void` | |
| `applyAnchorElements` | `(e) => number` | Writes `transform` and `visibility` of elements that moved or changed visibility; returns the number of style writes. |

## Lights and content

`SceneContent` is what `createScene` takes. The pack reader produces it ([below](#pack-reader)); the example pages build it by hand with helpers from `examples/shared/`, their meshes with [`buildMesh`](#meshes-built-in-code).

```ts
interface SceneContent {
  meshes: readonly MeshDesc[];
  textures: readonly TextureDesc[];
  materials: readonly MaterialDesc[];
  statics: readonly StaticInstanceDesc[];
  lights: readonly LightDesc[];
  lightmaps?: LightmapSetDesc;   // provisional: no bake pipeline exists yet
}
```

`StaticInstanceDesc`: `mesh`, `position`, `rotation` (unit quaternion), `scale` (a number, or three numbers per axis; negative values mirror; none may be 0), and optionally `materials`, `tint`, `lightmap`, `lightMask`, `castShadows`, `morphWeights` (fixed, for a mesh with morph targets). Statics never move after `createScene`.

`MaterialDesc` fields are listed in the [materials guide](../guides/materials-and-textures.md#material-fields); `alphaMode` is `'opaque'`, `'mask'`, `'blend'` or `'additive'` (light added to what is behind, for fire, sparks and glow: [additive](../guides/materials-and-textures.md#additive)). `MeshDesc` is the renderer's mesh record: quantised vertex bytes in one of the two layouts of [ARCHITECTURE.md §5](../../ARCHITECTURE.md#vertex-layouts), indices, the dequantisation box and one submesh per material. The pack reader fills it, and so do [`buildMesh` and `buildMeshes`](#meshes-built-in-code) from plain arrays, rather than writing the vertex bytes yourself. `MeshDesc.morph` (a `MorphDesc`) holds morph targets: `targetCount`, `attributes` (1 position; 2 with normal; 3 with tangent), `deltas` (snorm16 pairs, `targetCount × vertexCount × words × 4` bytes), `scales` (three per target) and default `weights`. A mesh with it is never merged, draws with pipeline variants of its own, and is culled with `boundsMin`/`boundsMax`, which must hold every shape its weights can give it.

`MaterialDesc.specular` (a `MaterialSpecular`: `factor`, `colorFactor`, `texture`, `colorTexture`, `uv`; the type lives in `src/render/content-types.ts`; `zorzajs` exports it, `src/engine.ts` does not) is `KHR_materials_specular`; see the [materials guide](../guides/materials-and-textures.md#specular-khr_materials_specular). `TextureDesc.usage` is `'baseColor'`, `'emissive'`, `'normal'`, `'orm'` or `'specular'` (sRGB: colour in RGB, weight in A).

`TextureDesc`: `name`, `usage`, `colorSpace` (`'srgb'` for base colour, emissive and specular, `'linear'` for normal and ORM), optional `mipmaps` (default `true`), and one source: `image` (a `TextureImage`) or encoded `bytes` with their `mime` type, not both.

| `TextureImage` | Upload |
| --- | --- |
| `ImageBitmap` | Copied as it is; decode it with `premultiplyAlpha` and `colorSpaceConversion` set to `'none'`. |
| `HTMLCanvasElement`, `OffscreenCanvas` | Read through `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`, which undoes the premultiplied alpha a 2D canvas stores, then copied. |
| `ImageData`, `TexturePixels` (`{ width, height, data }`) | Written byte for byte: `data` is a `Uint8Array` or `Uint8ClampedArray` of exactly `width × height × 4` bytes, RGBA, rows top to bottom, alpha not premultiplied; an `ImageData` must be in the `'srgb'` colour space. A normal texture keeps R and G. |

Every source larger than the tier's `textureMaxSize` on its longer side is shrunk to it by the browser (pixels go through `createImageBitmap` of an `ImageData` first). Every description is checked before anything is decoded: a wrong colour space, a missing or doubled source, a size below 1 × 1 or a `data` length that does not match throws an `EngineError` naming the texture. See [procedural textures](../guides/materials-and-textures.md#procedural-textures).

`LightDesc`:

| Field | Meaning |
| --- | --- |
| `kind` | `'point'`, `'spot'` or `'directional'`. |
| `position` | Required by the type; ignored by directional lights. |
| `direction` | Spot axis, pointing away from the light; for a directional light, the direction its light travels. Defaults to `(0, -1, 0)`. |
| `color`, `intensity` | Linear RGB and a multiplier. |
| `range` | Distance at which the light fades to zero. Must be positive for point and spot lights; required by the type, ignored by directional lights. |
| `innerAngle`, `outerAngle` | Spot cone half-angles in radians (outer default 45 degrees, inner default 0.8 times the outer). |
| `layer` | Light layer 0 to 7. |
| `channels` | Channel mask (bit i = channel i); default all. Matched against an instance's `lightMask`. |
| `castShadows`, `shadow` | Shadow maps for this light, and its `ShadowDesc`. See [lights and shadows](../guides/lights-and-shadows.md). |

## Meshes built in code

`src/asset/mesh-builder.ts`, `primitives.ts`, `curves.ts` and `model.ts`. `src/engine.ts` exports `buildMesh`, `buildMeshes`, `createModel` and the types below, and the primitives and curves as the namespace `geometry` (`geometry.box(1, 1, 1)`: `zorzajs/physics` has collision shapes of the same names); `zorzajs/geometry` (`src/asset/geometry.ts`) exports all of it with bare names and without the renderer. Load-time calls: they allocate and validate. See the [geometry guide](../guides/geometry-in-code.md).

| Export | Signature | Meaning |
| --- | --- | --- |
| `buildMesh` | `(input: MeshInput) => MeshDesc` | One mesh from plain arrays, encoded by the packer's code: the static layout, or the skinned one with `joints` and `weights`; uint16 indices; vertices and triangles in the input's order. Fails above 65 535 vertices unless `input.wideIndices` is `true` (then uint32 indices). |
| `buildMeshes` | `(input: MeshInput) => MeshDesc[]` | `[buildMesh(input)]` up to 65 535 vertices; above, meshes named `<name>/0`, `<name>/1`, … of at most 65 535 vertices each with uint16 indices, sharing the whole input's quantisation box and uv range. |
| `MeshInput` | type | The input below. |
| `SubmeshInput` | type | `{ firstIndex, indexCount, material }`: a range of `MeshInput.indices`, `firstIndex` and `indexCount` multiples of 3. |
| `SubmeshDesc` | type | `MeshDesc.submeshes` entries: `firstIndex`, `indexCount`, `material`, optional `baseVertex`. |

`MeshInput` (*n* = `positions.length / 3`; number arrays or typed arrays; floats rounded to float32 first):

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | `string` | required | The mesh's name, for errors and `scene.spawn(name)`. |
| `positions` | `ArrayLike<number>`, 3*n* | required | Metres. |
| `indices` | `ArrayLike<number>`, multiple of 3 | required | Triangle list, counter-clockwise front faces. |
| `normals` | 3*n* | smooth: area-weighted over the triangles at each vertex | Normalised; a zero normal fails. |
| `uvs` | 2*n* | 0 | uv0, any range. |
| `tangents` | 4*n* | generated from uv0 as the packer does (close to, not identical with, MikkTSpace); a vertex at a mirrored UV seam is split, its copy appended | xyz and the bitangent sign w; made perpendicular to the normal; zero or parallel fails. |
| `lightmapUvs` | 2*n* | 0 | In [0, 1]; not with `colors`. |
| `colors` | 4*n* | none | Linear RGBA: `Uint8Array` or `Uint8ClampedArray` 0–255, else floats in [0, 1]; sets `MeshDesc.vertexColors`. Not with `lightmapUvs`. |
| `joints`, `weights` | 4*n* each | none | Skinned layout. Joints are integers 0–255; weights not negative and not all 0 per vertex, normalised to sum 255 in 8 bits, slots ordered by weight. |
| `submeshes` | `readonly SubmeshInput[]` | one range over all indices | Not with `material`. |
| `material` | `number` | 0 | The material of the one range. |
| `wideIndices` | `boolean` | `false` | `buildMesh` only: more than 65 535 vertices in one mesh, with uint32 indices. |

The result: `aabbMin`/`aabbMax` are the box of the positions (the dequantisation box), `uvMin`/`uvMax` the uv0 range, `indicesChecked` is `true`; no `boundsMin`/`boundsMax` and no `morph` (add them to the record when a skinned mesh's poses or morph targets need them). Invalid input throws an `EngineError` naming the function, the mesh and the field.

### Primitives

three.js r187's geometry classes with their parameters, order and defaults; the same arrays (bit for bit in Node) except v, which is 1 − three.js's (the UV origin here is the image's top left). Each returns a `Geometry`. See [primitives](../guides/geometry-in-code.md#primitives).

| Export | Signature |
| --- | --- |
| `box` | `(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)`; groups 0 to 5: +x, −x, +y, −y, +z, −z |
| `sphere` | `(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)` |
| `cylinder` | `(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)`; groups 0 side, 1 top, 2 bottom |
| `cone` | `(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `capsule` | `(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)` |
| `plane` | `(width = 1, height = 1, widthSegments = 1, heightSegments = 1)`, facing +z |
| `circle` | `(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π)` |
| `ring` | `(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π)` |
| `torus` | `(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)` |
| `torusKnot` | `(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)` |
| `lathe` | `(points: Vec2Like[] = [[0, −0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)` |
| `tube` | `(path: Curve = quadraticBezierCurve([−1, −1, 0], [−1, 1, 0], [1, 1, 0]), tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)` |
| `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron` | `(radius = 1, detail = 0)` |
| `polyhedron` | `(vertices: ArrayLike<number>, indices: ArrayLike<number>, radius = 1, detail = 0)` |
| `catmullRomCurve` | `(points: Vec3Like[], closed = false, curveType: 'centripetal' \| 'chordal' \| 'catmullrom' = 'centripetal', tension = 0.5) => CatmullRomCurve` |
| `quadraticBezierCurve`, `cubicBezierCurve` | `(v0, v1, v2) => Curve`, `(v0, v1, v2, v3) => Curve` |

| Type | Fields |
| --- | --- |
| `Geometry` | `positions`, `normals` (unit), `uvs`: `Float32Array`; `indices`: `Uint32Array`, counter-clockwise; `groups: GeometryGroup[]` |
| `GeometryGroup` | `start`, `count` (indices, multiples of 3), `materialIndex` |
| `Curve` | `getPoint(t: number): Vec3Like` for t in [0, 1]; optional `arcLengthDivisions` (default 200) |
| `CatmullRomCurve` | a `Curve` with `points`, `closed`, `curveType`, `tension` |
| `Vec2Like`, `Vec3Like` | two or three numbers, or `{ x, y }`, `{ x, y, z }` |

Invalid parameters (not finite, no segments, a zero radius under a division, two equal consecutive lathe points, a curve whose `getPoint` returns no point) throw an `EngineError` naming the function and the parameter. Segment counts are rounded down, and raised to three.js's minimum where three.js raises them.

### Models

| Export | Signature | Meaning |
| --- | --- | --- |
| `createModel` | `() => Model` | An empty model. |
| `Model.add` | `(part: GeometryInput \| Model, options?: PartOptions) => Model` | Adds a part, or a model's parts, under the options' transform; returns this model. A model never contains itself. |
| `Model.group` | `(options?: Transform) => Model` | Adds an empty group and returns it. |
| `Model.toMeshInput` | `(name, options?: BuildOptions) => BakedMeshInput` | The parts baked into one `MeshInput`: typed arrays, one submesh per material in ascending order. |
| `Model.build` | `(name, options?: BuildOptions) => MeshDesc` | `buildMesh` of the above. |

| Type | Field | Default | Meaning |
| --- | --- | --- | --- |
| `Transform` | `position` | `[0, 0, 0]` | |
| | `rotation` | none | Euler angles in radians, `[x, y, z]` (order `'XYZ'`) or `[x, y, z, order]`, order one of `'XYZ'`, `'YXZ'`, `'ZXY'`, `'ZYX'`, `'YZX'`, `'XZY'` (three.js's). |
| | `quaternion` | none | `[x, y, z, w]`, normalised here. Not with `rotation`. |
| | `scale` | 1 | One number or three; negative mirrors (the triangles are reversed), 0 fails. |
| `PartOptions` (a `Transform` and) | `material` | 0 | A material index, or one per geometry group (triangles in no group are left out). |
| | `color` | none | `0xRRGGBB` or `'#rrggbb'` / `'#rgb'` (sRGB, made linear), or linear `[r, g, b]` / `[r, g, b, a]`. Multiplies the geometry's `colors`. |
| | `flat` | the build's | Faceted normals for this part. |
| `BuildOptions` | `flat` | `false` | Every triangle its own three vertices with its face normal; zero-area triangles left out. |
| | `colors` | any part or geometry coloured | Write vertex colours (white where none is given). |
| | `wideIndices` | `false` | `build` only: passed to `buildMesh`. |
| `GeometryInput` | `positions` | required | 3*n*. A `Geometry` is one. |
| | `indices` | 0, 1, 2, … | Triangles; absent or `null`: three vertices per triangle. |
| | `normals`, `uvs` | smooth after the transform, 0 | 3*n*, 2*n*. |
| | `colors` | none | 3*n* or 4*n*, linear floats in [0, 1] or bytes in a `Uint8Array`. |
| | `groups` | none | For a `material` array. |

A part's vertex is placed as three.js places a mesh's: scale, rotation, position, then each group above in turn. Normals go through the inverse transpose. Errors are `EngineError`s naming the part (`model.add (part 3): …` when added, `model.build: mesh 'cart': part 1.0.0: …` when built, the path being child indices from the root).

## Normal maps from heights

`src/render/normal-map.ts`, exported from `src/engine.ts`. A load-time call on the CPU; it allocates its result. See [procedural textures](../guides/materials-and-textures.md#normal-maps-from-heights).

| Export | Signature | Meaning |
| --- | --- | --- |
| `normalMapFromHeight` | `(height: HeightSource, options: NormalMapOptions) => TexturePixels` | A tangent-space normal map (green up, as glTF and the shaders read it) for a `TextureDesc` of usage `'normal'` and colour space `'linear'`: RGBA bytes, x, y and z as (n + 1) / 2 × 255, alpha 255. Derivative: 3 × 3 Sobel. |
| `HeightSource` | type | `HeightPixels`, `ImageData`, or (in a browser) an `HTMLCanvasElement`, `OffscreenCanvas` or `ImageBitmap`, read through a 2D canvas. |
| `HeightPixels` | type | `{ width, height, data }`: one value per texel (`Float32Array` used as is, bytes ÷ 255) or RGBA bytes (`options.channel` holds the height). |
| `NormalMapOptions` | type | The options below. |
| `TexturePixels`, `TextureImage` | types | The texture sources above. |

| Option | Default | Meaning |
| --- | --- | --- |
| `strength` | required | Depth of the relief, height 0 to height 1, as a fraction of the texture's width: a texture covering 2 m at 0.01 has 2 cm bumps. Independent of resolution. Negative values sink the relief. Matching three.js's `bumpScale` where a texel covers one screen pixel: `bumpScale / width`. |
| `wrap` | `'repeat'` | `'repeat'` reads across to the opposite edge (a tiling texture, no seam); `'clamp'` takes one-sided differences at the edges. |
| `channel` | `'r'` | `'r'`, `'g'`, `'b'` or `'a'`: the channel of an RGBA source that holds the height. |
| `invertY` | `false` | Store green down (DirectX) for use outside the engine. |

Invalid input (no finite `strength`, an unknown `wrap` or `channel`, sizes below 1, a `data` length that is neither one value nor four bytes per texel, a non-finite height, a canvas outside a browser) throws an `EngineError`.

## Stats

`engine.stats` is a single preallocated `Stats` record; read it from the `after` callback or from your own loop. Every field is documented in [stats](stats.md). The `CpuSplit` type (`update`, `frame`, `transforms`, `cull`, `sort`, `drawList`, `encode`, `render`, `total`, `shadow`, `cluster`, `lifecycle`) is exported with `Stats`.

## Pack reader

`src/asset/pack-reader.ts`, exported by `zorzajs` and, without the renderer, by `zorzajs/asset`. No `node:` imports; it also runs under Node.

| Export | Signature | Meaning |
| --- | --- | --- |
| `fetchPackStream` | `(url, options?) => Promise<Pack>` | `fetch`es a pack and opens it as a stream. `options` may carry `init` (a `RequestInit`), `verify`, `onSection` and `onProgress`. Falls back to `openPack` when the response has no body. Throws a `PackError` on a non-OK status. |
| `openPackStream` | `(stream: ReadableStream<Uint8Array>, options?) => Promise<Pack>` | Resolves once the header and the TOC are parsed; sections become available as their bytes arrive. `pack.done` settles when the stream is consumed. |
| `openPack` | `(buffer: ArrayBuffer \| Uint8Array, options?) => Promise<Pack>` | A pack held completely in memory. Raw sections are zero-copy views. |
| `placeModel` | `(content, model, position, rotation = [0, 0, 0, 1], scale = 1) => StaticInstanceDesc[]` | One static placement for every static mesh of a model; `scale` is a number or three (per axis). Skinned meshes are skipped; spawn them. |
| `PackError` | class | Thrown for corrupt, truncated or unsupported packs. |

Options: `verify` (default `true`) checks the CRC-32 of every section and every index; `onProgress(loaded, total)` and `onSection(index, bytes)` are stream-mode callbacks.

| `Pack` member | Meaning |
| --- | --- |
| `toc`, `header`, `byteLength`, `verify` | The parsed table of contents (models, meshes, materials, textures, skeletons, clips, sections), the header, the file length, and whether sections are verified. |
| `done` | Settles when the whole pack has been received. |
| `content(modelNames?)` | `Promise<PackContent>`: meshes, textures and materials of the named models (default: all), with indices local to the returned arrays, plus `models` (per model: `meshes`, `skeleton`, `clips`) and `warnings` (material features the renderer cannot express). |
| `mesh(ref)`, `skeleton(index)`, `clip(index)`, `reducedClip(index)` | One mesh as a `MeshDesc`; a skeleton as `SkeletonData`; a clip as `ClipData` (sampled tracks; reduced clips are dequantised); a reduced clip as stored. |
| `modelIndex(name)`, `meshIndex(name)` | Look-ups that throw a `PackError` for an unknown name. |
| `section(index)` | Decoded bytes of one section, CRC-checked. |
| `release(indices?)` | Stream mode keeps every decoded section until released; release what has been uploaded. A no-op in buffer mode. |

## Physics

`src/physics/index.ts`. Not re-exported from `src/engine.ts`; it needs neither the renderer nor the browser and also runs under Node. Units, frame and quaternion order follow [§2](../../ARCHITECTURE.md#2-conventions). Body, collider and joint handles have the [§15](../../ARCHITECTURE.md#15-instance-lifecycle-and-attachments-srccorehandlets-srcrenderdynamic-drawsts-srcscene-srcanim) shape (slot and generation, never 0); with a dead handle reads answer false, 0 or −1 (or return false and leave `out` unchanged), writes and removals do nothing, and creating something on a dead body throws ([guide](../guides/physics.md#handles), [§12](../../ARCHITECTURE.md#handles)). Errors are `EngineError`s. Task-oriented introduction: [physics guide](../guides/physics.md).

```ts
new World(options?: WorldOptions): World
world.step(dt: number): void
world.createBody(def?: BodyDef): number
world.createJoint(def: JointDef): number
world.writeTransforms(out: Float32Array | Float64Array, stride = 7, offset = 0, interpolate = false): number
```

| `World` member | Signature or type |
| --- | --- |
| `config`, `events`, `shapes`, `bodies`, `colliders`, `contacts`, `joints` | The resolved `WorldConfig`; the `EventQueue`; the shapes in use; the structure-of-arrays stores (read-only use), indexed by slot, whose references to each other are slots too (`bodies.handle[slot]` is a slot's live handle, 0 while free). |
| `generationLimit` | Reuses of one slot before its handles repeat (131 071 with the default capacities). |
| `time`, `stepCount`, `alpha` | Simulated seconds, fixed steps run, interpolation fraction. |
| `step(dt)`, `fixedStep()` | See the guide: `step` clears and refills `events`; `fixedStep` does not clear them. |
| `createBody(def?): number`, `destroyBody(b): boolean`, `isValid(b): boolean`, `staticBody(): number` | `destroyBody` is false for a dead handle; `staticBody()` is a shared static body to join things to the world. |
| `slotOf(b)`, `colliderSlotOf(c)`, `jointSlotOf(j)`: `number` | Slot of a live handle, or −1 (`writeTransforms` and the stores). |
| `isColliderValid(c)`, `isJointValid(j)`: `boolean`; `getColliderBody(c): number` | Liveness of collider and joint handles; a collider's body handle, 0 for a dead collider. |
| `addCollider(b, shape, def?: ColliderDef): number`, `removeCollider(c): boolean` | Returns a collider handle; throws for a dead body. `removeCollider` is false for a dead handle. |
| `getPosition(b, out)`, `getRotation(b, out)`, `getCenterOfMass(b, out)`, `getLinearVelocity(b, out)`, `getAngularVelocity(b, out)`: `boolean` | `out`: `Float64Array`, `Float32Array` or `number[]`; false and `out` unchanged for a dead handle. |
| `getMass(b)`, `isAwake(b)` | 0 and false for a dead handle. |
| `setTransform(b, position, rotation?)`, `setLinearVelocity(b, x, y, z)`, `setAngularVelocity(b, x, y, z)` | |
| `applyForce(b, fx, fy, fz, point?)`, `applyTorque(b, tx, ty, tz)`, `applyImpulse(b, jx, jy, jz, point?)`, `applyAngularImpulse(b, jx, jy, jz)` | Forces act during the next fixed step; `point` is in world space. |
| `moveKinematic(b, position, rotation \| null, dt)` | |
| `setGravityScale(b, s)`, `setDamping(b, linear, angular)`, `setLocks(b, bits)`, `setBullet(b, on)` | |
| `wakeBody(b)`, `sleepBody(b)` | Per island. |
| `createJoint(def)`, `destroyJoint(j): boolean`, `setJointMotor(j, speed, maxForce, enable = true)`, `setJointLimits(j, lower, upper, enable = true)`, `setJointSpring(j, hertz, dampingRatio, length?)` | `createJoint` throws unless `def.bodyA` and `def.bodyB` are two different live bodies; `destroyJoint` is false for a dead handle. |
| `getJointValue(j)`, `getJointAnchors(j, out): boolean`, `getJointForce(j)`, `getJointTorque(j)`, `isJointBroken(j)` | 0, false (`out` unchanged), 0, 0 and false for a dead handle. |
| `rayCast(ox, oy, oz, dx, dy, dz, maxDistance, hit: RayHit, filter: QueryFilter \| null = null): boolean` | |
| `shapeCast(shape, position, rotation, dx, dy, dz, maxDistance, hit: ShapeHit, filter?): boolean` | Convex shapes; skips meshes and heightfields. |
| `overlapShape(shape, position, rotation, out: Int32Array, filter?): number` | Writes collider handles, returns how many. |
| `overlapAabb(minX, minY, minZ, maxX, maxY, maxZ, out: Int32Array, filter?): number` | Writes collider handles, returns how many. |
| `closestPoint(x, y, z, maxDistance, hit: PointHit, filter?): boolean` | Skips meshes and heightfields. |
| `writeTransforms(out, stride = 7, offset = 0, interpolate = false): number` | x y z qx qy qz qw at `offset + slotOf(handle) · stride`; returns the number of body slots. |
| `writeMatrices(bodies, count, out, offset = 0)` | 12 floats per listed body handle: a 3×4 row-major matrix; a dead handle's floats are left as they were. |
| `nextContactEdge(b, edge): number` | Walks a body's contacts: start with −2, −1 ends (at once for a dead handle); contact `edge >> 1` of `contacts`. |
| `hash(): number`, `snapshot(out?: Uint8Array): Uint8Array`, `snapshotSize`, `restore(buf)` | Determinism and replays. |
| `setClock(clock \| null)`, `timings`, `counters`, `stats: WorldStats` | Profiling: `timings[PHASE_*]` in the clock's unit, `counters[COUNT_*]`, and `bodies`, `awakeBodies`, `colliders`, `contacts`, `manifolds`, `constraints`, `joints`, `overflow`, `steps`, `generationWraps`. |

| Export | Kind | Meaning |
| --- | --- | --- |
| `BodyDef`, `BodyType`, `ColliderDef`, `ColliderMaterial`, `CombineRule` | types | Body and collider definitions ([guide](../guides/physics.md#bodies)). |
| `WorldOptions`, `WorldConfig` | types | Options and their resolved values ([guide](../guides/physics.md#world-options); every field is documented in `src/physics/config.ts`). |
| `JointDef`, `JointType` | types | `'fixed' \| 'ball' \| 'hinge' \| 'slider' \| 'distance' \| 'spring' \| 'cone'`. |
| `Shape`, `ShapeKind`, `CompoundChild` | class, types | Immutable shapes; `kind`, `isConvex`, `isStaticOnly`, `boundingRadius`, `volume`. |
| `sphere`, `box`, `capsule`, `cylinder`, `convexHull`, `hullFromData`, `buildHull`, `HullData`, `compound` | functions, type | Convex and compound shapes. |
| `plane`, `triangleMesh`, `MeshOptions`, `MeshData`, `heightfield`, `HeightfieldData` | functions, types | Shapes for static and kinematic bodies. |
| `SHAPE_SPHERE`, `SHAPE_CAPSULE`, `SHAPE_BOX`, `SHAPE_CYLINDER`, `SHAPE_HULL`, `SHAPE_PLANE`, `SHAPE_MESH`, `SHAPE_HEIGHTFIELD`, `SHAPE_COMPOUND` | constants | `Shape.type` values. |
| `BODY_STATIC`, `BODY_KINEMATIC`, `BODY_DYNAMIC` | constants | `world.bodies.type` values (`world.bodies.type[world.slotOf(b)]`). |
| `LOCK_TX`, `LOCK_TY`, `LOCK_TZ`, `LOCK_RX`, `LOCK_RY`, `LOCK_RZ` | constants | `locks` bits. |
| `EventQueue`, `EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_PERSIST`, `EVENT_CONTACT_END`, `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_JOINT_BREAK` | class, constants | `count`, `dropped`, `capacity`, `clear()`, and the arrays `type`, `colliderA`, `colliderB`, `bodyA`, `bodyB` (handles; a joint break has the joint's handle in `colliderA` and 0 in `colliderB`), `point`, `normal`, `impulse`, `speed`. |
| `QueryFilter`, `RayHit`, `ShapeHit`, `PointHit` | classes | Allocate once and reuse. The hit records' `collider` and `body` are handles (0 before a hit), and so are `QueryFilter.excludeBody` and `excludeBody2` (0, the default, for none). `rayCastCollider(world, collider, ox, oy, oz, dx, dy, dz, maxDistance, hit)` tests one collider (a handle; false for a dead one) without the broad phase. |
| `CharacterController`, `CharacterOptions` | class, type | `move(dx, dy, dz, dt): number` (the distance moved), `setPosition(x, y, z)`, `position`, `velocity`, `grounded`, `groundNormal`, `body`. |
| `stack`, `pyramid`, `chain`, `ChainOptions`, `ragdoll`, `Ragdoll`, `axisAngle`, `rotationFromTo` | functions, types | Set-up helpers. |
| `debugDraw`, `DEBUG_SHAPES`, `DEBUG_AABBS`, `DEBUG_CONTACTS`, `DEBUG_JOINTS`, `DEBUG_COLORS` | function, constants | `debugDraw(world, out, colors?, flags?, maxTriangles = 2000): number` (segments written). |
| `PHASE_BROAD`, `PHASE_NARROW`, `PHASE_SOLVER`, `PHASE_POSITIONS`, `PHASE_EVENTS`, `PHASE_ISLANDS`, `PHASE_SLEEP`, `PHASE_COUNT`, `PHASE_NAMES` | constants | Indices into `world.timings`. |
| `COUNT_NARROW`, `COUNT_CONSTRAINTS`, `COUNT_VISITS`, `COUNT_PASSES`, `COUNT_SIZE` | constants | Indices into `world.counters`. |
| `WorldStats` | type | What `world.stats` returns. |

## Other modules

These are not re-exported from `src/engine.ts`. Each has a package entry, an entry file in the repository and a guide; animation, audio, input, physics and math run without the renderer.

| Module | Package entry | Entry file | Main exports | Guide |
| --- | --- | --- | --- | --- |
| Animation | `zorzajs/anim` | `src/anim/index.ts` | `createSkeleton`, `createClip`, `clipMask`, `compileGraph`, `createAnimWorld` (with `AnimWorld.bindMorph`), `createTwoBoneIK`, `createLookAt`, `createSpringChain`, `createMask` | [Animation](../guides/animation.md) |
| Audio | `zorzajs/audio` | `src/audio/index.ts` | `createAudio`, `ZorzaAudio` (with `music` and `dialogue`), `scanLibrary`, `generateImpulse`, `dbToGain`, `gainToDb` | [Audio](../guides/audio.md) |
| Input | `zorzajs/input` | `src/input/index.ts` | `createInput`, `createActionMap`, `createLook`, `createTouchControls`, `createGestures`, the picking helpers, `Key` | [Input](../guides/input.md) |
| Physics | `zorzajs/physics` | `src/physics/index.ts` | `World`, the shape functions, `QueryFilter` and the hit records, `CharacterController`, the builders, `debugDraw` (listed [above](#physics)) | [Physics](../guides/physics.md) |
| Math | `zorzajs/core` | `src/core/index.ts` (the modules in `src/core/math/`) | `vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color` and `scalar`, as namespaces whose functions write into an `out` argument (`quat.fromEuler(out, x, y, z, order = 'XYZ')` is three.js's `setFromEuler`; `color.fromHex(out, 0xRRGGBB)` makes an sRGB hex colour linear); `EngineError` | [Conventions](../../ARCHITECTURE.md#2-conventions) |
| Orbit camera | `zorzajs` | `src/scene/orbit.ts` | `createOrbit`, `attachOrbit`, `updateOrbit`, `applyOrbit`, `focusOrbit`, `stopOrbit` (listed [above](#orbit-camera)) | [Input](../guides/input.md#orbit-camera-controls) |
| Meshes built in code | `zorzajs/geometry` | `src/asset/geometry.ts` | the primitives, the curves, `createModel`, `buildMesh`, `buildMeshes` (listed [above](#meshes-built-in-code)) | [Geometry built in code](../guides/geometry-in-code.md) |
