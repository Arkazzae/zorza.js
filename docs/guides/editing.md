# Selecting and moving objects

`zorzajs/editing` holds the tools an editor needs: a rectangle selection, an outline around what is selected, and a gizmo that moves, turns and scales it. A scene that does not import it loads none of it.

```ts
import { createGizmo, selectRect, type GizmoChange } from 'zorzajs/editing';

const scene = await engine.createScene(content, { lines: true });
const undoStack: GizmoChange[] = [];
const gizmo = createGizmo(scene, { camera, canvas, onEnd: change => undoStack.push(change) });
const picked = selectRect(scene, { camera, canvas, rect: { x: 100, y: 80, width: 240, height: 160 } });
if (picked.objects[0]) gizmo.attach(picked.objects[0]);
engine.start(scene, camera, () => gizmo.update());
```

A gizmo needs a scene with `lines: true`. Call `update()` once a frame, so the handles follow the object and keep their size on the screen.

## Keep the camera still while dragging

Give `claimPointer` to the camera control. A press on a handle then moves the object and not the camera.

```ts
const orbit = createOrbit(camera, canvas, { claimPointer: gizmo.claimPointer });
```

A canvas with no camera control needs `touch-action: none` in its CSS, or the browser ends a touch drag to scroll the page.

With one gizmo for each view, claim for all of them: `event => left.claimPointer(event) || right.claimPointer(event)`.

## Show what is selected

`createOutline` draws a line around the selection, over the finished frame. It takes what `selectRect` returns.

```ts
import { createOutline } from 'zorzajs/editing';

const chosen = (await createOutline(scene)).createSet({ width: 3 });
chosen.clear();
chosen.addAll(picked);
```

Parts behind another surface show dimmed; set `occluded` to 0 to hide them.

## Undo and redo

A drag ends with one call of `onEnd`. Its change holds the pose before and after, so each drag is one entry of an undo stack.

```ts
import { applyTransform, type GizmoChange } from 'zorzajs/editing';

const undo = (change: GizmoChange) => applyTransform(scene, change.object, change.before);
const redo = (change: GizmoChange) => applyTransform(scene, change.object, change.after);
```

Escape, `pointercancel`, a lost pointer capture and `cancel()` put the object back and call `onCancel` instead.

## Work in a split screen

Give each gizmo the rectangle of its view and a visibility bit that only this view's mask holds.

```ts
const view = { x: 0, y: 0, width: canvas.width / 2, height: canvas.height };
const left = createGizmo(scene, { camera, canvas, view, visibility: 1 });
```

`selectRect` takes the same `view`. Its `rect` is in CSS pixels of the canvas, and the part outside the view is ignored.

## Snap a drag

Set `snap` when you create the gizmo, or write it during a drag, for example while Ctrl is held.

```ts
gizmo.snap = { translate: 0.5, rotate: Math.PI / 12, scale: 0.25 };
```

Steps count from the pose at the press. They do not align an object to a world grid.

> [!NOTE]
> `selectRect` does not test what hides what: an object behind a wall is selected too.

See the [editing reference](../reference/api/editing.md) for all options and limits.
