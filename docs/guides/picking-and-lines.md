# 3D picking, points, and lines

Zorza.js provides allocation-free CPU ray picking against 3D meshes, screen-space picking for 3D points and lines, and helpers for mapping pointer coordinates across split-screen or multi-view layouts.

## Pick a point on a plane

For a single click, use the camera from the last rendered frame and canvas-local CSS coordinates.
The four plane values mean `nx * x + ny * y + nz * z + d = 0`. Use `[0, 1, 0, 0]` for the ground or
`[0, 0, 1, 0]` for a wall at Z = 0.

```ts
import { screenToPlane } from 'zorzajs/input';

const ground = [0, 1, 0, 0];
canvas.addEventListener('pointerdown', event => {
  const point = screenToPlane(camera, canvas, event.offsetX, event.offsetY, ground);
  if (point) console.log(point[0], point[2]);
});
```

For dragging, pass a reusable `Float32Array(3)` as the last argument. A miss returns `null` and leaves the array untouched.
The canvas supplies `clientWidth` and `clientHeight`. You can pass those two CSS dimensions in a plain object in a worker.

## Triangle picking on 3D meshes

Opt meshes into triangle picking with `pick: true` on each mesh, then reuse a single ray buffer and `MeshHit` record (`createMeshHit`) on pointer events.

```ts
import { createMeshHit } from 'zorzajs';
import { rayFromCss } from 'zorzajs/input';

// content is SceneContent. Of pack.content(), pass { meshes, textures, materials }.
for (const mesh of content.meshes) {
  if (mesh.name === 'tile' || mesh.name === 'piece') mesh.pick = true;
}
const scene = await engine.createScene(content);

const ray = new Float32Array(6);
const hit = createMeshHit();

canvas.addEventListener('pointerdown', (e) => {
  rayFromCss(ray, e.offsetX, e.offsetY, canvas.clientWidth, canvas.clientHeight, camera.invViewProj);
  if (scene.pick(ray, hit)) {
    // A static has a nonnegative staticIndex. Only scene.add gives an object.
    console.log({
      object: hit.object,
      staticIndex: hit.staticIndex,
      distance: hit.t,
      point: hit.point,
      normal: hit.normal,
      uv: hit.uv,
    });
  }
});
```

### Which part was hit

A rigid part is hit where its joint puts it now, so give the instance the `jointOffset` of its animation instance. `hit.object` alone does not say which instance of a bulk block or which imported copy it was:

```ts
if (scene.pick(ray, hit)) {
  if (hit.block === grass) removeBlade(hit.blockIndex);       // addMany
  if (hit.sourceInstance >= 0) select(hit.sourceNode, hit.sourceInstance); // EXT_mesh_gpu_instancing
}
```

### Practical notes

- **Static meshes and rigid parts.** Listed meshes are static, or rigid parts stored as joints (a door leaf packed with `--node`, a clip that moves whole nodes). From 0.9.0, `pick: 'posed'` takes bending and morphing meshes, and hits them as posed now, at a CPU cost. The scene builds a compact CPU BVH at load time (`scene.pickBytes` reports its size) and runs zero-allocation queries identically on WebGPU and WebGL 2.
- **Every hit.** `scene.pickAll(ray, hits)` fills your array of `MeshHit` records nearest first and returns how many the ray met.
- **Live transforms.** `scene.pick` sees pose changes, visibility changes, removal, and per-axis/mirrored scales immediately. Both sides of every triangle are tested regardless of material culling; hidden instances are skipped.
- **Resetting a hit.** A miss resets `hit` automatically (`t = Infinity`, `mesh = -1`). Call `resetMeshHit(hit)` if you need to clear a hit record manually.

## Picking across multiple views

When using split-screen or inset canvas views with `engine.prepareViews`, convert CSS pointer coordinates to output pixels with `toOutputPixels` and find which view lies under the cursor with `viewAt`:

```ts
import { toOutputPixels, viewAt } from 'zorzajs';

const px = new Float64Array(2);

canvas.addEventListener('pointerdown', (e) => {
  toOutputPixels(px, e.offsetX, e.offsetY, canvas.clientWidth, canvas.clientHeight, canvas.width, canvas.height);
  const viewIndex = viewAt(views.views, views, px[0], px[1]);
  if (viewIndex < 0) return;
  const activeCamera = views.views[viewIndex]!.camera;
  // Build a ray from activeCamera and views.rects[viewIndex]
});
```

## Drawing and picking 3D points and lines

For the edges of a mesh, `wireframeLines` of [`zorzajs/wireframe`](../reference/api/wireframe.md) gives the geometry.

Enable `SceneOptions.lines: true` to draw world-space point clouds, independent line segments, and connected strips with pixel-accurate sizes at any render scale.

```ts
import { createPrimitiveHit } from 'zorzajs';

const scene = await engine.createScene(content, { lines: true });

const route = scene.createLines(
  {
    kind: 'strip',
    positions: [0, 0.1, 0, 4, 0.1, 0, 4, 0.1, 3],
    color: [1, 0.8, 0.2, 1],
    size: 3,
  },
  { pickable: true, label: 'route' },
);

const waypoints = scene.createLines(
  {
    kind: 'points',
    positions: [0, 0.1, 0, 4, 0.1, 0, 4, 0.1, 3],
    color: [0.3, 0.9, 0.6, 1],
    size: 8,
    round: true,
  },
  { pickable: true, label: 'waypoints' },
);

// Update geometry, transform, or visibility at runtime:
route.update({ kind: 'strip', positions: nextPositions, size: 3 });
waypoints.visible = true;

// Pick under a cursor (radius padding in output pixels):
const lineHit = createPrimitiveHit();
const view = { x: 0, y: 0, width: canvas.width, height: canvas.height };
canvas.addEventListener('pointerdown', (e) => {
  const x = (e.offsetX * canvas.width) / canvas.clientWidth;
  const y = (e.offsetY * canvas.height) / canvas.clientHeight;
  if (scene.pickLines(camera, view, x, y, lineHit, 4)) {
    console.log({ handle: lineHit.handle, kind: lineHit.kind, ordinal: lineHit.ordinal });
  }
});
```

- **Opaque vs. translucent sets.** Sets with alpha `1` draw opaque and write depth; lower alphas draw translucent without writing depth (disable `joins: false` on translucent strips to avoid double-blending at vertices).
- **glTF lines.** If a packed `.glb` contains `POINTS`, `LINES`, `LINE_STRIP`, or `LINE_LOOP` primitives, read them with `await pack.lines(modelName)` and pass each description straight to `scene.createLines`.
- **Resetting a hit.** Call `resetPrimitiveHit(lineHit)` to clear a `PrimitiveHit` manually.

## Outline what was picked

`createOutline` from `zorzajs/editing` draws a line around the selection, over the finished frame.

```ts
import { createOutline } from 'zorzajs/editing';

const outline = await createOutline(scene);
const chosen = outline.createSet({ width: 3, occluded: 0.35 });
if (scene.pick(ray, hit)) chosen.select(hit);
else chosen.clear();
```

Hidden parts show dimmed; set `occluded` to 0 to hide them. With nothing selected a frame draws nothing extra. See [Outline](../reference/api/editing.md#outline) for groups, instances and limits.

## Show guides while building a scene

`scene.createGuides` draws a grid, axes, bounds, camera frusta, light shapes, skeletons and normals from the line sets above. In a split screen, give the guides the mask of the view that should show them.

```ts
const guides = await scene.createGuides({ mask: 2 });
guides.grid({ spacing: 1, extent: 10 });
const frustum = guides.frustum(camera, { length: 5 });
frustum.update();
```

See [Mesh picking](../reference/api/scene.md#mesh-picking) and [Points and lines](../reference/api/scene.md#points-and-lines) for all options and limits.
