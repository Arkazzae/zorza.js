# Editing API

Rectangle selection, selected-object outlines and a transform gizmo, for editors. The [editing guide](../../guides/editing.md) shows them at work.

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
| `createOutline` | `(scene) => Promise<Outline>` | From 0.9.0. Outlines what you select. See [Outline](#outline). |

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

## Outline

From 0.9.0, `createOutline(scene)` draws a coloured line around selected objects, groups, instances and statics. The first call loads its code and compiles its pipelines. A scene has one outline: a later call returns it until it is destroyed.

```ts
import { createOutline } from 'zorzajs/editing';

const outline = await createOutline(scene);
const chosen = outline.createSet({ color: [1, 0.35, 0.01, 1], width: 3 });
if (scene.pick(ray, hit)) chosen.select(hit);
```

The line is drawn after temporal antialiasing, the screen passes and the output pass, so it enters no history and does not shimmer. It is drawn on the canvas, in every canvas view with that view's `mask`. A view into a texture has none. Where objects overlap, the set of the nearer one shows.

### Outline methods

| Method | What it does |
| --- | --- |
| `createSet(style?)` | Returns an empty `OutlineSet`. Throws past 8 live sets. |
| `clear()` | Empties every set. |
| `prepare()` | Compiles pipelines for meshes and materials that scene edits added. Until then such an object is left out, and reported once to `EngineOptions.onError`. |
| `destroy()` | Releases its targets and buffers. Its programs stay with the scene, for a later outline. A second call does nothing. |

### Outline style

<!-- members: zorzajs/editing OutlineStyle -->
| Field | Default | Meaning |
| --- | --- | --- |
| `color` | `[1, 0.35, 0.01, 1]` | Linear RGB and opacity, each channel drawn from 0 to 1. |
| `width` | `2` | Output pixels outside the object, above 0 and at most 16. |
| `occluded` | `0.35` | Opacity, times the colour's, where another surface hides the object. `0` hides it, `1` draws it as the rest. |

### Outline sets

| Member | What it does |
| --- | --- |
| `add(what)` | Adds an object, a group, a pick result, a block member or the index of a static. Returns `false` when it is held or names nothing. Allocates. |
| `addAll(picked)` | Adds the objects, members and statics of a `selectRect` result, but not its groups. Returns how many were new. Adds nothing when one is refused. |
| `delete(what)` | Removes what an earlier `add` of the same thing put in. Returns `false` when it was not there. |
| `select(what)` | Replaces the selection. |
| `clear()` | Empties the set. |
| `count` | Entries held. A group counts once. |
| `width`, `occluded`, `setColor(r, g, b, a?)` | Change the style. They allocate nothing. |
| `remove()` | Drops the set and frees its place. |

`what` is an `Instance`, a `SceneNode`, the index of a static or an `OutlinePick`. A `MeshHit` is an `OutlinePick`: `object`, `block` with `blockIndex`, or `staticIndex`, narrowed to one imported copy by `sourceNode` and `sourceInstance`. A member `{ block, index }` of a rectangle selection or a gizmo is one too. A group covers what is under it at each frame. A removed object leaves its set at the next frame.

Bad input throws `EngineError`: a width or opacity out of range, an object of another scene, a removed object, or a static that is not in the scene.

### What it costs and keeps

With nothing selected a frame has no extra pass or target. With a selection each view has three targets of its size. They are released when the view is resized, when the selection is empty, and by `destroy()` or `scene.destroy()`. Releasing a view list does not release them: clear the sets, or destroy the outline, to free them early.

### Outline limits

- A static needs `MeshDesc.pick` on its mesh. One whose mesh was merged into static geometry also needs `SceneOptions.keepMergedSources`.
- An editable scene outlines objects and blocks, not statics or imported instanced copies.
- Blended and glass surfaces are outlined by their full geometry. Cut-outs of `alphaMode: 'mask'` and vertex hooks are followed. A hook's own `discard` and the alpha of vertex colours are not.
- Impostors are left out.
- With `occluded` below 1, surfaces that write no depth, such as blended materials, do not count as hiding. A [water](water.md) writes depth, so what lies under it counts as hidden.
