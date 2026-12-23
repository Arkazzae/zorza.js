# Editing API

Rectangle selection and a transform gizmo, for editors. The [editing guide](../../guides/editing.md) shows them at work.

```ts
import { createGizmo, selectRect } from 'zorzajs/editing';

const gizmo = createGizmo(scene, { camera, canvas });
const picked = selectRect(scene, { camera, canvas, rect: { x: 0, y: 0, width: 200, height: 100 } });
if (picked.objects[0]) gizmo.attach(picked.objects[0]);
```

| Function | Signature | Result |
| --- | --- | --- |
| `selectRect` | `(scene, query: RectQuery, out?: RectSelection) => RectSelection` | Returns what the rectangle touches. |
| `createRectSelection` | `() => RectSelection` | Returns an empty result to pass as `out`. |
| `createGizmo` | `(scene, options: GizmoOptions) => Gizmo` | Creates the handles. The scene needs `lines: true`. |
| `readTransform` | `(scene, object: GizmoObject, out?: GizmoTransform) => GizmoTransform` | Returns the pose of an object in its parent's space. |
| `applyTransform` | `(scene, object: GizmoObject, t: GizmoTransform) => void` | Writes a pose, only the parts that differ. |
| `createTransform` | `() => GizmoTransform` | Returns the identity pose. |

A bad option, a destroyed scene or a removed object throws `EngineError`.

## Rectangle queries

<!-- members: zorzajs/editing RectQuery -->
| Field | Default | Meaning |
| --- | --- | --- |
| `camera` | required | The camera of the view. |
| `canvas` | required | The canvas the view draws into. |
| `rect` | required | CSS pixels from the canvas's top left. A negative width or height is allowed. |
| `view` | `null` | The view's rectangle in output pixels, as `CameraView.rect`. Without one it is the whole canvas. |
| `mask` | every bit | The camera's visibility mask. Objects it does not draw are not selected. |
| `precision` | `'geometry'` | `'geometry'` tests the triangles of meshes with `pick: true` and the boxes of the rest. `'bounds'` tests boxes only. |

The test reads the poses of the last frame. It does not test what hides what. Rigid parts with `pick: true` are tested where their joints put them; other skinned or morphed meshes by their box at rest.

## Selection results

`selectRect` clears `out` and fills it. It allocates one record for each block member it finds.

| Field | Holds |
| --- | --- |
| `objects` | Objects of `scene.add`. A model is one object, whichever part is touched. |
| `members` | `{ block, index }` for instances of `addMany` blocks. |
| `statics` | Indices into `SceneContent.statics`, of meshes with `pick: true` only. |
| `groups` | Every group above a selected object, each once. |

## Gizmo options

<!-- members: zorzajs/editing GizmoOptions -->
| Field | Default | Meaning |
| --- | --- | --- |
| `camera` | required | The camera of the view. |
| `canvas` | required | The canvas the gizmo listens on. |
| `view` | `null` | The view's rectangle in output pixels. Without one it is the whole canvas. |
| `visibility` | every view | Visibility bits of the gizmo's lines. |
| `size` | `90` | Length of an axis handle in CSS pixels. |
| `width` | `2.5` | Line width in CSS pixels. |
| `mode` | `'translate'` | `'translate'`, `'rotate'` or `'scale'`. |
| `space` | `'world'` | Axes of the translate and rotate handles, `'world'` or `'local'`. Scale handles follow the object. |
| `snap` | off | `GizmoSnap`: the steps a drag moves in. |
| `keyTarget` | `window` | Where Escape and blur are heard. `null` hears neither. |
| `onStart` | none | A drag began. |
| `onChange` | none | The pose changed during a drag. |
| `onEnd` | none | The drag was released. |
| `onCancel` | none | The drag was abandoned and the start pose written back, where it still can be. |

<!-- members: zorzajs/editing GizmoSnap -->
| Field | Default | Meaning |
| --- | --- | --- |
| `translate` | `0` | Metres along each axis of the gizmo. |
| `rotate` | `0` | Radians. |
| `scale` | `0` | Step of the scale factor. A snapped factor is at least one step. |

## Gizmo

<!-- members: zorzajs/editing Gizmo -->
| Member | Meaning |
| --- | --- |
| `attach` | Moves this object from now on: an object of `scene.add`, a group, or `{ block, index }`. |
| `detach` | Cancels a drag and hides the handles. |
| `object` | The attached object, or `null`. |
| `mode` | Which handles show. |
| `space` | Which axes the handles follow. |
| `camera` | The camera of the view. |
| `view` | The view's rectangle in output pixels, or `null`. |
| `snap` | The steps, read at each pointer move. |
| `dragging` | Whether a handle is held. |
| `handle` | The handle under the pointer or held: `GizmoHandle` or `null`. |
| `claimPointer` | Pass it to a camera control, so a press on a handle leaves the camera still. |
| `update` | Call once a frame. It uploads nothing while the camera, the object and the pointer rest. |
| `cancel` | Writes the start pose back and ends the drag. |
| `remove` | Cancels, removes the listeners and frees the lines. A second call does nothing. |
| `alive` | `false` after `remove`. |

A write of `mode`, `space`, `camera` or `view` cancels a drag, as `attach` and `detach` do. Removing the attached object ends its drag with `onCancel`. So does linking it into or out of a group, or `follow(body)`: it then keeps the pose it has.

The gizmo stays on the object through `group.add` and `detach`, and moves it as it is linked at the press. While a live body moves it, a press on a handle is left to other listeners. `object` of a change is the object you attached, a member of a group too.

## Handles

| Mode | Handles |
| --- | --- |
| translate | `x`, `y`, `z`, the planes `xy`, `yz`, `zx`, and `free` in the screen's plane. |
| rotate | The rings `x`, `y`, `z`, the outer ring `screen`, and `free` inside the rings. |
| scale | `x`, `y`, `z`, the planes, and `uniform` at the centre. |

A press takes a handle within 7 CSS pixels, or 16 for touch. A drag never mirrors an object or scales it below 0.01 of its start.

## What can be scaled

| Attached object | Scale handles |
| --- | --- |
| An object of a mesh with `stretch: true` | One factor for each axis. |
| Any other object, a block member, a group with children | One factor for all axes. |
| A light or a camera in a group | None. |

A parent may be turned, scaled or mirrored: handles move the object where the pointer goes in the world. An object that follows a physics body is refused; call `follow(null)` first. A gizmo moves one object at a time.

## Changes

`onStart`, `onChange`, `onEnd` and `onCancel` receive one `GizmoChange` for each drag. You may keep it as an undo entry.

| Field | Holds |
| --- | --- |
| `object` | The object that was dragged. |
| `mode` | The mode of the drag. |
| `handle` | The handle held. |
| `before` | The pose at the press. |
| `after` | The pose now. |
| `changed` | Whether the two differ. |

A `GizmoTransform` holds `position`, `quaternion` and `scale` as `Float64Array`s, in the parent's space.
