# Camera controls API

Three camera controls with the shape of the [orbit](camera-and-views.md#orbit-camera): options, enable flags, `update(dt)`, `stop()` and `remove()`.

```ts
import { createMapControls } from 'zorzajs/controls';

const map = createMapControls(camera, canvas, { distance: 40, damping: 0.08 });
engine.start(scene, camera, dt => { map.update(dt); });
```

| Function | Signature | Camera |
| --- | --- | --- |
| `createFlight` | `(camera, canvas, options?: FlightOptions) => Flight` | Flies from where the camera is, along where it looks. |
| `createMapControls` | `(camera, canvas, options?: MapControlsOptions) => MapControls` | Looks down at the plane `y = groundHeight`. |
| `createArcball` | `(camera, canvas, options?: ArcballOptions) => Arcball` | Turns around a target with no pole. |
| `createStereoCamera` | `(options?: StereoCameraOptions) => StereoCamera` | A left and a right camera derived from one, from 0.9.0. |

A bad option throws `EngineError`. `canvas` may be `null` for a camera that only your code moves. `update(dt)` takes seconds, returns whether motion remains and allocates nothing of its own. A flight also returns true while a key, a stick, a trigger, a bumper in free mode or a pointer is held.

`remove()` takes every listener off and releases pointer capture; a second call does nothing. The canvas gets its own `touch-action` back when the last control or input on it is removed.

## Flight settings

A drag or one finger looks around. Two fingers move: spread them to go forward, drag them to strafe and rise. The wheel moves along the view. Keys are W A S D to move, Space and C to rise and fall, the arrows to turn, Q and E to roll, and Shift to go faster. A gamepad moves with the left stick, turns with the right, rises and falls with the triggers and rolls with the bumpers.

<!-- members: zorzajs/controls FlightOptions; omit: position, yaw, pitch, keyTarget, gamepads -->
| Field | Default | Meaning |
| --- | --- | --- |
| `upright` | `true` | Keeps the horizon level. `false` turns about the camera's own axes and enables roll. |
| `moveSpeed` | `5` | Metres per second. |
| `boost` | `4` | Factor on `moveSpeed` while Shift or the left stick button is held. |
| `turnSpeed` | `2` | Radians per second from the arrows and the right stick. |
| `rollSpeed` | `1.5` | Radians per second of roll, in free mode. |
| `lookSpeed` | `0.003` | Radians per CSS pixel of drag or locked mouse movement. |
| `damping` | `0` | Seconds. Time constant of speed and pointer input; 0 applies them at once. |
| `deadZone` | `0.15` | Stick travel read as zero, 0 to below 1. |
| `enableLook` | `true` | Whether a drag, one finger or the locked mouse looks around. |
| `enableMove` | `true` | Whether keys, sticks, the wheel and two fingers move. |
| `enableKeys` | `true` | Whether keys are read. The canvas then needs a `tabindex`, or set `keyTarget`. |
| `enableGamepad` | `true` | Whether the first connected gamepad is read in `update`. |
| `pointerLock` | `false` | Whether a mouse press locks the pointer, so the mouse looks without a button. A refused lock leaves drag-to-look; the document's `pointerlockerror` event reports it. |
| `claimPointer` | `null` | Lets another tool take a pointer first. |

At creation, `position`, `yaw` and `pitch` replace the camera's own pose, `keyTarget` sets where keys are read and `gamepads` replaces `navigator.getGamepads()`. Afterwards read and write `position` (metres), `yaw` and `pitch` (radians) and, in free mode, `orientation`, a camera-to-world quaternion.

## Map settings

A left drag or one finger pans, and the grabbed ground point stays under the pointer. The wheel and a middle drag zoom towards the pointer. A right or Shift drag turns and tilts. Two fingers pan, pinch to zoom and twist to turn.

<!-- members: zorzajs/controls MapControlsOptions; omit: yaw, pitch, distance, target, minTarget, maxTarget, keyTarget -->
| Field | Default | Meaning |
| --- | --- | --- |
| `groundHeight` | `0` | World `y` of the ground plane. |
| `minDistance` | `1` | Metres from the target. |
| `maxDistance` | `1000` | Metres from the target. |
| `minPitch` | `0.35` | Lowest elevation in radians, at least 0.01. |
| `maxPitch` | `π/2 − 0.001` | Highest elevation in radians; the default looks straight down. |
| `damping` | `0` | Seconds. Time constant of input; 0 applies it at once. |
| `enablePan` | `true` | Whether a drag, one finger, two fingers or the arrows pan. |
| `enableRotate` | `true` | Whether a right or Shift drag, or a twist, turns the heading. |
| `enableTilt` | `true` | Whether a right or Shift drag tilts. |
| `enableZoom` | `true` | Whether the wheel, a middle drag, a pinch or + and − zoom. |
| `enableKeys` | `false` | Whether the arrows pan and + and − zoom. |
| `rotateSpeed` | `0.005` | Radians per CSS pixel of drag. |
| `zoomSpeed` | `0.001` | The distance is multiplied by `exp(deltaY × zoomSpeed)` per wheel event. |
| `claimPointer` | `null` | Lets another tool take a pointer first. |

At creation, `yaw`, `pitch`, `distance` and `target` set the pose, `minTarget` and `maxTarget` bound the target and `keyTarget` sets where keys are read. Panning ignores a point near the horizon.

## Arcball settings

A left drag or one finger turns the view, and the grabbed point of a virtual sphere follows the pointer. A right or Shift drag pans. The wheel and a middle drag zoom. Two fingers pan, pinch and twist. The arcball also writes `camera.up`, so set it back to `[0, 1, 0]` before you hand the camera to an orbit.

<!-- members: zorzajs/controls ArcballOptions; omit: yaw, pitch, distance, target, keyTarget -->
| Field | Default | Meaning |
| --- | --- | --- |
| `minDistance` | `0.5` | Metres from the target. |
| `maxDistance` | `100` | Metres from the target. |
| `damping` | `0` | Seconds. Time constant of input; 0 applies it at once. |
| `radius` | `1` | The sphere's radius as a share of half the canvas's smaller side. |
| `enableRotate` | `true` | Whether a drag, one finger, a twist or the arrows turn. |
| `enablePan` | `true` | Whether a right or Shift drag, or two fingers, pan. |
| `enableZoom` | `true` | Whether the wheel, a middle drag, a pinch or + and − zoom. |
| `enableKeys` | `false` | Whether the arrows turn and + and − zoom. |
| `zoomSpeed` | `0.001` | The distance is multiplied by `exp(deltaY × zoomSpeed)` per wheel event. |
| `claimPointer` | `null` | Lets another tool take a pointer first. |

At creation, `yaw`, `pitch`, `distance` and `target` set the pose. Afterwards read and write `target`, `distance` and `orientation`.

## Stereo pair

The pair has two off-axis eyes, drawn as two [camera views](camera-and-views.md) with their own temporal histories. Call `update` each frame before `frameViews`.

```ts
import { createStereoCamera } from 'zorzajs/controls';

const stereo = createStereoCamera({ eyeDistance: 0.064, convergence: 3 });
const views = await engine.prepareViews(scene, stereo.sideBySide(canvas.width, canvas.height));
function tick(now: number): void {
  stereo.update(camera, canvas.width / 2 / canvas.height);
  engine.frameViews(scene, views, now);
}
```

<!-- members: zorzajs/controls StereoCameraOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `eyeDistance` | `0.064` | Distance between the eyes in world units, 0 or more |
| `convergence` | `Infinity` | Distance at which both pictures show a point in one place, above 0. `Infinity` keeps the views parallel |

<!-- members: zorzajs/controls StereoCamera -->
| Member | Meaning |
| --- | --- |
| `left`, `right` | The eyes, as cameras |
| `eyeDistance`, `convergence` | Live values; a bad one throws at the next `update` |
| `update(camera, aspect?)` | Places the eyes. `aspect` is one eye's. Needs a perspective camera unless projections were given. Allocates nothing |
| `setProjections(projections)` | Draws with two column-major reverse-Z matrices from outside, or with derived ones again for `null` |
| `sideBySide(width, height, temporal?)` | Two views over halves of the canvas. `temporal` adds temporal antialiasing |
| `intoTargets(left, right, temporalScale?)` | Two views into two view targets, `temporalScale` 0.5 to 1 |

Shadow cascades are fitted to the one camera, so both eyes get the same tiles. Each eye still culls, sorts, lights and draws on its own, so a pair costs about two views. A safe area of the camera is not applied to the eyes.

## Claim a pointer

Every control has a `claimPointer` option and field. See [Claim a pointer](camera-and-views.md#claim-a-pointer).
