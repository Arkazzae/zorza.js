# Camera, views and anchors API

Cameras and their projections, the orbit and follow cameras, camera views and portals, and HTML anchors, exported from `zorzajs`.

## `Camera`

Readonly arrays: `position`, `target`, `up` (`Float32Array(3)`), `view`, `proj`, `viewProj`, `invViewProj` (`Float32Array(16)`), and `planes` (`Float32Array(24)`). Writable fields: `projection` (`'perspective' | 'orthographic'`, type `CameraProjection`), `fovY` (rad), `height` (m), `near` (m), `far` (m), and `aspect`. Perspective reads `fovY` and `near`, and ignores `height` and `far`.

Call `lookAt(camera, ex, ey, ez, tx, ty, tz)` to set the eye and target, and `updateCamera(camera, aspect)` if you need recomputed matrices before the next render (for example, for picking).

`up` defaults to `[0, 1, 0]`; change its contents with `camera.up.set(...)`. A camera that looks straight down works with the default `up`: +z points up the screen and −x points right.

```ts
import { lookAt } from 'zorzajs';

lookAt(camera, 0, 25, 0, 0, 0, 0); // straight down: +z up the screen, -x to the right
camera.up.set([0, 0, -1]); // now -z is up the screen and +x to the right
```

Set `camera.safeArea` to a `{ x, y, width, height }` rectangle in output pixels measured from the top left of this camera's view. The camera target projects to the rectangle's center, keeping the view direction and scale. Update the rectangle with the layout when the view changes size. For picking or anchor projection before rendering, pass the output dimensions to `updateCamera(camera, width, height)`. Set `camera.safeArea = undefined` to restore the full view's center.

`createCamera` and `frameBounds` reject a safe area whose `x`, `y`, `width` or `height` is negative or not finite. Neither the update nor `engine.frame` throws for it: each update clamps the rectangle into the view instead. A rectangle that ends a fraction past the view, as one computed from CSS pixels × `devicePixelRatio` can against a rounded canvas size, is cut at the view's edge. A rectangle left narrower or lower than one pixel, such as a zero width or one placed entirely outside the view, becomes one pixel at its near edge (its left or top edge, kept inside the view). The optical center so stays inside the view and moves continuously as a panel closes. `updateCamera(camera, aspect)` has no output size to place the rectangle in and keeps the view centered.

`frameBounds(camera, bounds, { width, height, padding })` frames a box (`{ min, max }`) or a sphere (`{ center, radius }`) inside the padded safe area. Supply the view dimensions in output pixels. Padding defaults to zero. The function aims at the bounds center along the existing view direction, adjusts perspective distance or orthographic height, and updates the matrices. For an orbit, copy `camera.target` into `orbit.target` and assign the returned value to `orbit.distance`.

## Orthographic projection

`createCamera({ projection: 'orthographic', height: 20, near: 1, far: 200 })` shows a box `height` meters tall and `height × aspect` wide, from `near` to `far` along the view axis. The matrix is reverse-Z like the perspective one: `near` maps to depth 1 and `far` to 0, linearly. `projection` can change between frames. An orthographic camera needs `height > 0`, `near > 0` and a finite `far > near`. Other values throw `EngineError` from `createCamera` and from `updateCamera`.

- Culling has a real far plane (`planes[20..23]`), which the perspective camera lacks.
- Rays from `invViewProj` (`rayFromCss`, `rayFromPointer`, `ray.fromNdc`) start on the near plane under the pixel and all point along the view axis.
- Anchors beyond `far` hide (`A_VISIBLE` = 0), as they do in front of `near`.
- `applyOrbit` turns the orbit's `distance` into the zoom. It sets `height = 2 · distance · tan(fovY / 2)`, the height a perspective view shows at the target. It places the camera `(near + far) / 2` from the target, so zoom moves no geometry across a clipping plane. Pan and zoom to the cursor keep the grabbed point under the cursor.
- Lighting reads the view direction as the reversed view axis, and transparent draws, static blend chunks and particles sort along that axis.
- Fog depth is measured from the camera position. An orbit puts that position `(near + far) / 2` from the target, so lower the fog density or tighten `near` and `far` for a map view.
- Directional shadow cascades cover the camera's `[near, far]`, narrowed to the depths where static geometry can be in view, and do not fade out inside that range. They also reach receivers up to `height / 2` nearer than that geometry, such as things above it. The light's `shadow.distance` applies only to perspective.
- Depth of field is skipped, because it models a lens.

## Orbit camera

Exported from `zorzajs` (`src/scene/orbit.ts`).

| Function | Signature / Role |
| --- | --- |
| `createOrbit` | `(yaw = 0.6, pitch = 0.35, distance = 6, options?: OrbitOptions) => Orbit` |
| `attachOrbit` | `(orbit, element, keyTarget?) => () => void` (returns detach cleanup) |
| `updateOrbit` | `(orbit, dt) => boolean` (advances damping, inertia, and `focusOrbit`; returns `true` while moving) |
| `applyOrbit` | `(orbit, camera) => void` (writes pose into camera and syncs `fovY`; sets an orthographic camera's `height` and places it halfway through its depth range; remembers the camera, so `zoomToCursor` measures the cursor from where its last update showed the target, the safe area's centre) |
| `focusOrbit` | `(orbit, x, y, z, distance?, time?) => void` (frames target with easing time constant) |
| `stopOrbit` | `(orbit) => void` (cancels active momentum) |

Default `Orbit` fields: `yaw` (`0.6`), `pitch` (`0.35`), `distance` (`6`), `target` (origin), `minDistance`/`maxDistance` (`0.5`/`100`), `minPitch`/`maxPitch` (`-1.45`/`1.45`), `minYaw`/`maxYaw` (`±∞`), `minTarget`/`maxTarget` (`±∞`), `damping` (`0` s), `inertia` (`0` s), `enableRotate`/`enablePan`/`enableZoom` (`true`), `enableKeys` (`false`), `rotateSpeed` (`0.005`), `panSpeed` (`1`), `zoomSpeed` (`0.001`), `zoomToCursor` (`false`), and `fovY` (`50°`).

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

`temporalScale` alone decides which views get TAA: `engine.post.taa` neither turns it on nor off for them, and a temporal view reads `engine.post.taaBlend`. Set `temporalScale: 1` on a view for its own TAA. On a texture view, values from 0.5 to 1 select a fixed raster scale and reconstruct the full destination rectangle before a later camera samples it. A canvas view keeps the engine's render scale. Check `engine.caps.taa` first.

The live `list.temporal(i)` reports history age, jitter and raster dimensions, or returns `null` for an unjittered view. See [Per-view temporal antialiasing](../../guides/views-portals-and-temporal.md#per-view-temporal-antialiasing-and-upscaling).

When a list has a temporal view, `prepareViews` makes every opaque material whose base color is a target sample it without that frame's jitter, so a portal stays as sharp as the view that drew it. Masked, blended, additive, glass and impostor materials, a target in the emissive slot, and meshes with morph targets or a secondary UV set still sample it jittered. `prepareViews` refuses such a material when it also names a `hook`, animates its base color placement (`animatedUv`) or reads a `secondaryUv` set.

When the shot changes, call `engine.cut()` before resuming `frame`, even when reusing the same camera. In a view list, call `list.cut(i)` for the view whose shot changed. Helper constants and coordinate utilities exported from `zorzajs`: `CANVAS` (`-1`, default destination), `DEFAULT_VISIBILITY` (`1`), `ALL_VISIBILITY` (`0xffffffff`), `toOutputPixels(out, cssX, cssY, cssW, cssH, canvasW, canvasH)`, and `viewAt(views, plan, x, y)` (returns the view index under output pixel `(x, y)` or `-1`). See the [picking and lines guide](../../guides/picking-and-lines.md#picking-across-multiple-views).

## Anchors

| Export | Signature |
| --- | --- |
| `createAnchors(capacity = 64)` | `Anchors` (standalone anchor store for 2D or custom projection) |
| `addWorldAnchor(anchors, x, y, z)` | `number` (anchor handle for a fixed world point) |
| `projectAnchors2D(anchors, camera, width, height)` | Projects `anchors` with a 2D camera into CSS pixel coordinates |
| `anchorOffset(anchors, anchor)` | `number` (`-1` if dead); index into `anchors.out` (`ANCHOR_FIELDS = 4`: `A_X`, `A_Y`, `A_DEPTH`, `A_VISIBLE`) |
| `isAnchorAlive(anchors, anchor)` | `boolean` |
| `createAnchorElements(anchors, capacity = 64, threshold = 0.1)` | `AnchorElements` |
| `bindAnchorElement(e, anchor, element)` | `number` (slot index) |
| `rebindAnchorElement(e, index, anchor)` | `void` |
| `applyAnchorElements(e)` | `number` (DOM style writes performed) |
