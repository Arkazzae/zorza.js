# Camera, views and labels API

Cameras and their projections, the orbit and follow cameras, camera views and portals, and HTML labels, exported from `zorzajs`.

## `Camera`

Readonly arrays: `position`, `target`, `up` (`Float32Array(3)`), `view`, `proj`, `viewProj`, `invViewProj` (`Float32Array(16)`), and `planes` (`Float32Array(24)`). Writable fields: `projection` (`'perspective' | 'orthographic'`, type `CameraProjection`), `fovY` (rad), `height` (m), `near` (m), `far` (m), `aspect`, and `mask`. Perspective reads `fovY` and `near`, and ignores `height` and `far`.

Call `lookAt(camera, ex, ey, ez, tx, ty, tz)` to set the eye and target, and `updateCamera(camera, aspect)` if you need recomputed matrices before the next render (for example, for picking).

Pass a world-space `up` vector to `engine.createCamera` to set the initial roll. It defaults to `[0, 1, 0]`. Change it later with `camera.up.set(...)`. A camera that looks straight down works with the default `up`: +z points up the screen and −x points right.

```ts
import { lookAt } from 'zorzajs';

lookAt(camera, 0, 25, 0, 0, 0, 0); // straight down: +z up the screen, -x to the right
camera.up.set([0, 0, -1]); // now -z is up the screen and +x to the right
```

Set `camera.safeArea` to a `{ x, y, width, height }` rectangle in output pixels measured from the top left of this camera's view. The camera target projects to the rectangle's center, keeping the view direction and scale. Update the rectangle with the layout when the view changes size. For picking before rendering, pass the output dimensions to `updateCamera(camera, width, height)`. Set `camera.safeArea = undefined` to restore the full view's center.

`createCamera` and `frameBounds` reject a safe area whose `x`, `y`, `width` or `height` is negative or not finite. Neither the update nor `engine.frame` throws for it: each update clamps the rectangle into the view instead. A rectangle that ends a fraction past the view, as one computed from CSS pixels × `devicePixelRatio` can against a rounded canvas size, is cut at the view's edge. A rectangle left narrower or lower than one pixel, such as a zero width or one placed entirely outside the view, becomes one pixel at its near edge (its left or top edge, kept inside the view). The optical center so stays inside the view and moves continuously as a panel closes. `updateCamera(camera, aspect)` has no output size to place the rectangle in and keeps the view centered.

`frameBounds(camera, bounds, { width, height, padding })` (`CameraFrameOptions`; `padding` is in output pixels) frames a box (`{ min, max }`) or a sphere (`{ center, radius }`) inside the padded safe area. Supply the view dimensions in output pixels. Padding defaults to zero. The function aims at the bounds center along the existing view direction, adjusts perspective distance or orthographic height, and updates the matrices. For an orbit, copy `camera.target` into `orbit.target` and assign the returned value to `orbit.distance`.

`camera.mask` (from 0.9.0) holds the visibility bits that `engine.frame(scene, camera)` and `engine.start` draw, and `createCamera({ mask })` sets it. It defaults to every bit, may be written at any time and holds from the next frame. A development build refuses a value that is not a 32-bit integer.

The camera leaves out an instance, static, particle emitter, line set, water or decal whose `visibility` shares no bit with the mask. Object events of a plain frame see only what the camera draws. `scene.pick` takes its own mask.

Shadows, probes, captures and global illumination ignore the camera's mask. In a view list the view's `mask` decides and the camera's is not read.

## Orthographic projection

`createCamera({ projection: 'orthographic', height: 20, near: 1, far: 200 })` shows a box `height` meters tall and `height × aspect` wide, from `near` to `far` along the view axis. The matrix is reverse-Z like the perspective one: `near` maps to depth 1 and `far` to 0, linearly. `projection` can change between frames. An orthographic camera needs `height > 0`, `near > 0` and a finite `far > near`. Other values throw `EngineError` from `createCamera` and from `updateCamera`.

- Culling has a real far plane (`planes[20..23]`), which the perspective camera lacks.
- Rays from `invViewProj` (`rayFromCss`, `rayFromPointer`, `ray.fromNdc`) start on the near plane under the pixel and all point along the view axis.
- Labels beyond `far` hide (`visible` is false), as they do in front of `near`.
- An orbit turns its `distance` into the zoom. It sets `height = 2 · distance · tan(fovY / 2)`, the height a perspective view shows at the target. It places the camera `(near + far) / 2` from the target, so zoom moves no geometry across a clipping plane. Pan and zoom to the cursor keep the grabbed point under the cursor.
- Lighting reads the view direction as the reversed view axis, and transparent draws, static blend chunks and particles sort along that axis.
- Fog depth is measured from the camera position. An orbit puts that position `(near + far) / 2` from the target, so lower the fog density or tighten `near` and `far` for a map view.
- For a room, pass `shadow: { fixedSphere: [x, y, z, radius] }` on the shadow-casting directional light. One fixed map covers the world-space sphere. Keep receivers and moving casters inside it. Camera motion can reuse that map. Moving the light invalidates it. Both backends can also reuse the static depth under moving casters.
- Directional shadow cascades cover the camera's `[near, far]`, narrowed to the depths where static geometry can be in view, and do not fade out inside that range. They also reach receivers up to `height / 2` nearer than that geometry, such as things above it. The light's `shadow.distance` applies only to perspective.
- Depth of field is skipped, because it models a lens.

## Orbit camera

`createOrbit` makes a camera that turns around a target point under mouse, touch, wheel and keys.

```ts
import { createOrbit } from 'zorzajs';

const camera = engine.createCamera();
const orbit = createOrbit(camera, canvas, { target: [0, 0.5, 0], distance: 6, damping: 0.08 });
engine.start(scene, camera, dt => {
  orbit.update(dt);
});
```

`createOrbit(camera, canvas, options?) => Orbit` writes the pose into `camera` at once, so the first frame is right. `canvas` takes the input; pass `null` for a camera that only your code moves. The options set the starting pose and any field below, and `keyTarget` (default: the canvas) is where keys are read when `enableKeys` is on. In the development copy, an option that is NaN, or a pose or speed that is not finite, throws `EngineError`.

On the canvas a left drag or one finger turns the camera. A right drag, a Shift drag or two fingers pan, and the wheel, a middle drag or a pinch zoom. The orbit sets the canvas's `touch-action` to `none` until `remove()`.

| Method | Meaning |
| --- | --- |
| `update(dt)` | Moves the pose by the motion due over `dt` seconds and writes it into the camera. Returns `true` while motion remains. Allocates nothing. |
| `focus([x, y, z], { distance?, time? })` | Moves the target, and the distance when given. `time` is the time constant in seconds (default `damping`); 0 jumps. |
| `stop()` | Drops input not yet eased in, a glide and a focus move. The pose stays. |
| `remove()` | Takes the listeners off, releases pointer capture and restores `touch-action`. `update` keeps working. A second call does nothing. |

The options set the initial orbit. Read `orbit.camera` for the camera it controls. Change the orbit fields and call `update` to apply them.

<!-- members: zorzajs OrbitOptions -->
| Field | Default | Meaning |
| --- | --- | --- |
| `yaw` | `0.6` | Radians about +Y. 0 puts the camera on the +Z side of the target. |
| `pitch` | `0.35` | Radians, positive above the target. |
| `distance` | `6` | World units from the target. On an orthographic camera it sets the zoom. |
| `target` | `[0, 0, 0]` | The point looked at, a `Float32Array`. Change it in place: `orbit.target.set([0, 1, 0])`. |
| `minDistance` | `0.5` | World units. |
| `maxDistance` | `100` | World units. |
| `minPitch` | `-1.45` | Radians, never below −(π/2 − 0.001). |
| `maxPitch` | `1.45` | Radians, never above π/2 − 0.001. |
| `minYaw` | `-Infinity` | Radians. |
| `maxYaw` | `Infinity` | Radians. |
| `minTarget` | `[-Infinity, -Infinity, -Infinity]` | Lower corner of the box the target stays in. |
| `maxTarget` | `[Infinity, Infinity, Infinity]` | Upper corner of that box. |
| `damping` | `0` | Seconds. Time constant for easing input in; 0 applies input at once. |
| `inertia` | `0` | Seconds. When longer than `damping`, a released drag glides on with this time constant. |
| `enableRotate` | `true` | Whether a left drag or one finger turns the camera. |
| `enablePan` | `true` | Whether a right drag, a Shift drag or two fingers pan. |
| `enableZoom` | `true` | Whether the wheel, a middle drag or a pinch zooms. |
| `enableKeys` | `false` | Whether arrows turn the camera, Shift and an arrow pans, and + and − zoom. |
| `rotateSpeed` | `0.005` | Radians per CSS pixel of drag. |
| `panSpeed` | `1` | At 1 the grabbed point stays under the cursor. |
| `zoomSpeed` | `0.001` | The distance is multiplied by `exp(deltaY × zoomSpeed)` per wheel event. |
| `zoomToCursor` | `false` | Whether the wheel and a pinch zoom towards the point under the cursor. With a safe area, the cursor is measured from where the target appears. |
| `claimPointer` | `null` | Lets another tool take a pointer before the orbit sees it. See [Claim a pointer](#claim-a-pointer). |
| `keyTarget` | the canvas | Where to listen for keyboard input when `enableKeys` is on. Set this at creation. |

To frame a sphere of radius `r`, call `orbit.focus(center, { distance: r / Math.sin(camera.fovY / 2) })`.

## Claim a pointer

`claimPointer` is a `PointerClaim`, `(event: PointerEvent) => boolean`, on the orbit and on the [flight, map and arcball controls](controls.md). It is asked at every `pointerdown` before the control looks at the event. Return `true` to take the pointer: the control ignores it until it lifts and drops motion still in progress.

```ts
orbit.claimPointer = event => gizmoHit(event.offsetX, event.offsetY);
```

## Follow camera

Exported from `zorzajs` (`src/scene/follow-camera.ts`). A camera on an arm behind a moving target, looking at an anchor point on it. It reads the target's pose and writes `camera.position` and `camera.target`, and never feeds back into the simulation. Allocation-free per frame.

| Function | Signature / Role |
| --- | --- |
| `createFollowCamera` | `(options?: FollowCameraOptions) => FollowCamera`; a bad option throws `EngineError` |
| `updateFollowCamera` | `(follow, camera, pose, dt, obstruction?) => void`; `pose` is `x, y, z, qx, qy, qz, qw`, as `world.writePose` writes it |
| `resetFollowCamera` | `(follow) => void`; the next update places the camera without smoothing (after a cut or a teleport) |

`FollowCameraOptions`:

- `anchor` (`[0, 1, 0]`): the point looked at, relative to the target's origin.
- `offset` (`[0, 2, 6]`): the camera relative to the anchor.
- `turnWithTarget` (`false`): turn the anchor and offset with the target's heading about +y, so the camera stays behind a target that faces −z.
- `turnTime` (`0.25` s) and `recoverTime` (`0.35` s): time constants for swinging round and for growing back.
- `margin` (`0.2` m): the gap kept from an obstruction.

`FollowCamera` exposes `options`, `distance` (the arm length used last) and `heading` (radians).

Pass an `ObstructionQuery` and the arm shortens at once to the nearest obstruction, less the margin, so the target stays in sight. Once the way clears, the arm grows back with the time constant `recoverTime`, along the same curve at 30, 60 or 120 frames per second. The query has the type `(arm: Float64Array) => void`. `arm` holds the anchor x, y, z, the unit direction towards the camera and the distance to search. The query lowers `arm[6]` to the nearest obstruction's distance and leaves it alone when the way is clear. `zorzajs/physics` supplies one, [`cameraObstruction`](physics.md#camera-obstruction).

## Camera views and portals

Check the target size before creating the scene. WebGL 2 needs `EXT_color_buffer_float` for these textures. Canvas views still work when the limit is zero. Use a single-camera shot or a material without the target in that case.

```ts
const limit = engine.caps.viewTargetMaxSize ?? 0;
const width = 1280, height = 536;
const portal = width <= limit && height <= limit
  ? { name: 'portal', usage: 'emissive' as const, target: { width, height } }
  : null;
```

A target takes positive integer dimensions and either `baseColor` or `emissive` usage. Check other scene constraints too. For instance, both backends reject these targets in a scene with `'srgb'` fog: `prepareViews` throws. Allocate large targets with the rest of the scene so allocation failures surface before playback.

Number targets from zero in their order among the scene's target textures. Give the first view `destination: 0` and a visibility mask that excludes the screen sampling it. Draw the consuming camera afterwards with the default canvas destination. A view's `rect` uses output pixels from the top left of its destination. Release the list with `list.release()` when finished.

Prepared views have independent `list.framesSince(i)` counters. A resize of that view or `list.cut(i)` restarts its counter. Views draw without jitter by default and preserve single-camera history between calls to `frame`.

A scene's particles draw in every view and move once a frame. See [particles in camera views](particles.md#camera-views).

`volumes: false` on a view leaves the scene's volumes out of it, so a mirror over a floor does not lay the mist twice. `volumeFade` materials and glass draw as without a medium. The flag is read every frame.

`list.setMask(i, mask)` changes which visibility bits view `i` draws, from the next frame, without a new list. A game that shows zones by bits keeps its targets, histories and pipelines at every door. `list.views[i].mask` reads the mask back.

A temporal view keeps the history of what stays visible; a surface newly shown or hidden fails the history's depth test and starts from the current frame. On WebGL 2 under MSAA the depth copy takes one sample, so a thin surface newly shown can fade in over a few frames.

The call allocates nothing unless the view then samples other view targets. The list is then planned again, and a mask under which it no longer holds is refused and changes nothing.

`temporalScale` alone decides which views get TAA: `engine.post.taa` neither turns it on nor off for them, and a temporal view reads `engine.post.taaBlend`. Set `temporalScale: 1` on a view for its own TAA. On a texture view, values from 0.5 to 1 select a fixed raster scale and reconstruct the full destination rectangle before a later camera samples it. A canvas view keeps the engine's render scale. Check `engine.caps.taa` first.

With [`zorzajs/upscale`](upscale.md#camera-views), canvas views without a `temporalScale` are rebuilt at their rectangle's size from several frames. `upscale: false` on a view turns that off.

The live `list.temporal(i)` reports history age, jitter and raster dimensions, or returns `null` for an unjittered view. See [Per-view temporal antialiasing](../../guides/views-portals-and-temporal.md#per-view-temporal-antialiasing-and-upscaling).

`list.gpu(i)` is view `i`'s GPU time, or `null` with `timestamps: false` or where the device or context has no timer queries. The record is live and fills a few frames late.

| Field | Meaning |
| --- | --- |
| `view`, `sampleFrame` | The view's index, and the engine frame of the newest span (0 before one arrives) |
| `spanMs` | GPU time of the view in that frame, shadows included |
| `beginNs`, `endNs` | Raw GPU timestamps in nanoseconds on WebGPU, 0 on WebGL 2 |
| `samples`, `dropped`, `expired` | Spans that arrived, frames not measured, and results thrown away |

WebGL 2 time queries cannot nest. A frame drawn inside a query of your own is counted in `dropped`.

`list.record(i)` is what view `i`'s last frame was drawn with and what the frame before left. The record is live. Do not write to it.

| Field | Meaning |
| --- | --- |
| `raster`, `previousRaster` | x, y, width, height in pixels of the view's own targets |
| `output`, `previousOutput` | x, y, width, height in pixels of its destination, from the top left |
| `view`, `proj`, `viewProj` and `previous…` | Column-major matrices, without jitter |
| `jitter`, `previousJitter` | Sub-pixel jitter in raster pixels, 0 without TAA |
| `planes` | The frustum planes culling used. With TAA they are widened by half a raster pixel. |
| `frame` | Engine frame of the last write |
| `colorValid`, `visibilityValid` | Whether the previous frame's colour, or a visibility result, may be used |
| `colorAge`, `visibilityAge` | Frames each history reaches back |
| `reason` | Why the last invalidation happened |

`reason` is one of `'first'`, `'cut'`, `'resize'`, `'camera'`, `'scene'`, `'projection'`, `'continuity'`, `'resolve'` (TAA did not run the frame before) and `'released'`. A changed lens ends the colour history only. Moving a rectangle without resizing it ends neither.

The camera stays unjittered, so picking and level of detail are unchanged.

When a list has a temporal view, `prepareViews` makes every opaque material whose base color is a target sample it without that frame's jitter, so a portal stays as sharp as the view that drew it. Masked, blended, additive, glass and impostor materials, a target in the emissive slot, and meshes with morph targets or a secondary UV set still sample it jittered. `prepareViews` refuses such a material when it also names a `hook`, animates its base color placement (`animatedUv`) or reads a `secondaryUv` set.

When the shot changes, call `engine.cut()` before resuming `frame`, even when reusing the same camera. In a view list, call `list.cut(i)` for the view whose shot changed. Helper constants and coordinate utilities exported from `zorzajs`: `CANVAS` (`-1`, default destination), `DEFAULT_VISIBILITY` (`1`), `ALL_VISIBILITY` (`0xffffffff`), `toOutputPixels(out, cssX, cssY, cssW, cssH, canvasW, canvasH)`, and `viewAt(views, plan, x, y)` (returns the view index under output pixel `(x, y)` or `-1`). See the [picking and lines guide](../../guides/picking-and-lines.md#picking-across-multiple-views).

## Values by view

A view may replace some of the scene's and the engine's values while it is drawn, so that each player of a split screen has a picture of their own.

```ts
const player = { camera, rect, exposure: 1.4, hookShared: { wet: 0 }, screenParams: { hurt: { amount: 0.6 } }, post: { focusDistance: 2 } };
const list = await engine.prepareViews(scene, [player, other]);
player.screenParams = { hurt: { amount: 0 } }; // read every frame
```

| Field | What it replaces |
| --- | --- |
| `exposure` | A factor on `scene.exposure`, default 1. With automatic exposure it applies on top: the meter reads the light before exposure. |
| `hookShared` | Values of [`HookDesc.shared`](shaders-and-hooks.md), by name |
| `screenParams` | Parameters of screen passes, by pass name (a single hook: the hook's name) |
| `post` | `toneMapper`, `bloom`, `bloomRadius`, `lutStrength`, `vignette`, `grain`, `grainSeed`, `dither`, `sharpen`, `taaBlend` |
| `post` | `focusDistance`, `aperture`, `maxBlur`, `exposureCompensation`, `autoExposureMin`, `autoExposureMax`, `adaptBrighter`, `adaptDarker` |

The other fields of `engine.post` size targets or pick passes, so they stay the engine's, as does the colour LUT. `prepareViews` refuses them by name.

The list reads each field from the object you gave it, every frame. A field must be there, not `undefined`, when the list is prepared to be read at all. Set it to `undefined` later and the view draws the scene's value again.

`exposure` and `post` are for canvas views. A view into a texture keeps scene-linear light, so the view that shows it applies them.

`hookShared` is for colour, in `surface`. A shadow drawn while the view is drawn reads the view's value too, and a kept shadow keeps what it was drawn with, so do not give a view its own value of anything that shapes geometry.

## Clip a view at a plane

A mirror camera stands behind its mirror and looks through it, so whatever lies behind the mirror is in its way: the floor's slab, the pipes under it. `CameraView.clip` takes a world plane `[nx, ny, nz, d]`, and the view draws only what has `n·p + d > 0`. It tilts the near plane of that view's projection onto the plane, so there is no other pass, shader or pipeline.

`ViewDesc` is a view without its camera: `destination`, `rect`, `mask`, `temporalScale` and `upscale`, as `CameraView` takes them.

```ts
import { reflectCamera } from 'zorzajs/materials';

const floor = [0, 1, 0, 0]; // n·p + d = 0
const mirror = engine.createCamera();
const clip = [0, 1, 0, -0.005]; // 5 mm above the floor
const views = await engine.prepareViews(scene, [
  { camera: mirror, destination: 0, mask: 1, clip },
  { camera },
]);
// Each frame:
reflectCamera(camera, mirror, floor);
engine.frameViews(scene, views, time);
```

The plane is read every frame, so writing into the array moves it, without a new list. The camera has to stand on the other side (`n·eye + d < 0`), as the camera of `reflectCamera` does while yours is above the floor. On a frame where it does not, the view is drawn whole; the development copy says so once.

- Depth fog, light clusters, shadow cascades, volumes, glass, particles and `volumeFade` materials are as in an unclipped view. A volume is seen from the plane on.
- Soft particles are drawn hard, because their fade reads the depth at another place than the particle.
- Screen passes that read depth and the screen effects run in it, also with `textureViews: true`. Its depth is its own, so a pass takes places from `sceneWorldAt`, never `near / depth`.
- With multisampling, a pass may find a place read back from depth off in a clipped view. It gets one sample's depth for the pixel, and here depth also changes across a pixel with the plane's tilt.
- The screen effects take each depth at the place it was read, so they are not off. Without multisampling a pass is not either.
- The camera's matrices stay clipped after the frame, until its next update.
- Depth is coarser in a clipped view, the more so the closer the camera is to the plane.

An unclipped view tells surfaces 0.3 mm apart from each other at 50 m. In a clipped view, facing surfaces need this much between them, measured on both backends at 4 samples:

| Camera above the plane | At 20 m | At 50 m |
| --- | --- | --- |
| 1.5 m | 1 mm | 1 cm |
| 5 cm | 10 cm | 30 cm |

The error of a place read from a multisampled depth is about `d² / (2500 h)` metres at 1080 rows and a 60° view, for a surface `d` metres away and a camera `h` metres from the plane. That is 3 cm at 10 m from 1.6 m up, and 80 cm from 5 cm up.

`prepareViews` refuses a `clip`:

- on a view into the canvas, or with a `temporalScale`;
- through a camera that is not a perspective one, which is checked again every frame;
- with a plane that is not four finite numbers with a nonzero normal.

## Labels

`createLabels(scene, options?)` moves HTML elements over the canvas with places and instances of a scene. After each rendered frame the engine moves every element to where its place is on the canvas, through the camera that drew the frame.

```ts
import { createLabels } from 'zorzajs';

const labels = createLabels(scene);
const name = labels.add(element, { follow: crate, offset: [0, 0.8, 0], anchor: [0.5, 1] });
const flag = labels.add(other, { position: [4, 2, 0] });
flag.position.y += 1;
name.remove();
```

| Member | What it does |
| --- | --- |
| `createLabels(scene, { container? })` | Creates the labels of `scene`. Throws for a destroyed scene, or one that has labels already. |
| `container` option | An element that covers the canvas and holds the labels. Default: a `<div>` after the canvas, with `pointer-events: none`. |
| `labels.add(element, options?)` | Moves `element` into the container and returns its `Label`. Load time: it allocates. |
| `follow` option | An instance of the scene. A removed instance removes its label. Default: `null`. |
| `position` option | The place in world units, for a label that follows nothing. Default: `[0, 0, 0]`. |
| `offset` option | The place in the followed instance's own space; it turns and scales with the instance. Default: `[0, 0, 0]`. |
| `anchor` option | The point of the element on the place, 0 to 1 of its width and height. Default: `[0.5, 0.5]`. |
| `enabled` option | Whether the label shows. Default: `true`. |
| `labels.container` | The element that holds the labels. |
| `labels.count` | The labels alive. |
| `labels.remove()` | Removes every label and the `<div>` createLabels made. Destroying the scene does the same. |
| `label.position` | The place: `x`, `y`, `z` and `set(x, y, z)`. The offset for a label that follows an instance. |
| `label.follow` | The instance the label follows, or `null`. |
| `label.element` | The element the label moves. |
| `label.visible` | Whether the place was in the camera's view at the last frame. |
| `label.x` | The place at the last frame, in CSS pixels from the canvas's left edge. |
| `label.y` | The place at the last frame, in CSS pixels from the canvas's top edge. |
| `label.enabled` | Whether the label shows. A disabled label is still placed. Default: `true`. |
| `label.removed` | Whether the label was removed. Writing to a removed label throws. |
| `label.remove()` | Takes the element out of the page. Safe to call twice. |

An element is written only when its place moved by more than 0.1 CSS pixels. A still camera writes nothing and allocates nothing. Under `engine.frameViews`, the labels follow the last view that draws into the canvas, inside its rectangle.
