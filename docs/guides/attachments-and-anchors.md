# Attachments and anchors

Attachments link one dynamic instance to another (or to a skeleton joint) so it moves along automatically. Anchors project 3D points into CSS pixels so you can pin HTML labels and HUD elements over the canvas.

## Instance attachments

An attachment composes a child's local offset onto its parent's world transform:

```ts
const cart = scene.spawn('cart');
const crate = scene.spawn('crate');

scene.attach(crate, cart, {
  offset: { position: [0.3, 0.42, 0], euler: [0, Math.PI / 9, 0] },
});

scene.setPosition(cart, 4, 0, 1); // the crate follows automatically
scene.setAttachmentOffset(crate, { position: [0.3, 0.6, 0] });
scene.detach(crate); // stays at its current world pose
```

| `AttachOptions` field | Default | Meaning |
| --- | --- | --- |
| `offset` | identity | Local `position`, `euler` (radians) or `quaternion`, and `scale` (a number or three axis scales). |
| `keepWorld` | `false` | Calculates `offset` so the child stays where it is right now. Overrides `offset`. |
| `joint` | none | `{ source, index }` to follow joint `index` of an `AnimInstance` skinning `parent`. |
| `onParentRemoved` | `'remove'` | `'remove'` despawns children with the parent in the same flush; `'detach'` leaves them behind. |

`setAttachmentOffset` replaces the whole local transform. In the example the crate moves higher and its local rotation returns to identity. Both methods also accept packed arrays in the order `[px, py, pz, scale, qx, qy, qz, qw]`, optionally followed by three scale factors for a stretch-capable child.

`attach` returns `false` if either handle is dead, and throws `EngineError` on cycles or chains deeper than `MAX_ATTACH_DEPTH` (`8`). Re-attaching replaces the old parent, and `scene.parentOf(child)` returns the parent handle (or `0`).

The resolver runs once per frame after `update` and the removal flush, composing chains in `Float64` so float rounding happens once. When no parent moved, it skips the whole pass (`stats.attachmentsVisited === 0`). If a parent's mesh is listed in `SceneOptions.stretch`, its child's mesh must also be listed in `stretch`; position, mirrors, and axis lengths stay exact while oblique shear is dropped and counted in `stats.attachmentsSheared`.

### Attaching to skeleton joints

Pass the skinned scene instance as `parent` and the `AnimInstance` plus joint index in `joint`:

```ts
const hand = skeleton.index.get('hand.R')!;
const lamp = scene.spawn('lamp');

scene.attach(lamp, characterInstance, {
  joint: { source: animInstance, index: hand },
  offset: { position: [0.1, -0.04, 0] },
  onParentRemoved: 'detach',
});
```

Node-animated glTF models packed into a `nodes` skeleton work the exact same way using the original glTF node names.

### Selected model nodes

A placed model can expose parts that move independently, such as a door leaf or a camera mount. Select them when packing:

```sh
npx zorzajs pack house.glb --node DoorHinge --node CameraMount --out house.bin
```

Each selected node becomes a joint, and the geometry below it follows that joint. An empty transform can be selected too. `loadModelAnimations` returns the selection, and `nodeJoint` turns a name, or an id (the selection's order), into a joint index. Each placement gets its own `AnimInstance`, so each placement has its own pose:

```ts
import { nodeWorldPose } from 'zorzajs';
import { createAnimWorld, loadModelAnimations, nodeJoint } from 'zorzajs/anim';
import { quat } from 'zorzajs/core';

const { skeleton, nodes } = await loadModelAnimations(pack, 'house');
const hinge = nodeJoint(nodes, 'DoorHinge');
const mount = nodeJoint(nodes, 'CameraMount');

const anim = createAnimWorld();
const houseA = anim.add(skeleton, { sink: scene });
const meshA = scene.spawn(content.models.get('house')!.meshes[0], { jointOffset: houseA.jointOffset });

// Open A's door: its rest rotation, then a turn about the hinge's own Y axis. Other houses keep their doors shut.
const j = hinge * 4;
quat.rotateY(houseA.input.r.subarray(j, j + 4), skeleton.restR.subarray(j, j + 4), angle);
houseA.dirty = true;
anim.update(dt);

// Where the mount is now: px, py, pz, uniform scale, qx, qy, qz, qw. False if a handle went stale.
const pose = new Float32Array(8);
if (nodeWorldPose(scene, meshA, houseA, mount, pose)) placeCamera(pose);
```

`nodeWorldPose` uses the same math as an attachment to `joint: { source: houseA, index: mount }`, so a prop attached to the node and a camera read from it agree. It reads the pose from the last `AnimWorld.update` and ignores the placement's per-axis `stretch`.

A model with no skin and a selection is drawn as one skinned mesh (32 B vertices), even when nothing moves. It is not merged into static batches. `placeModel` skips skinned meshes, so spawn the model as shown above. Its cull bounds cover the rest pose and any clips. As with IK, widen `MeshDesc.boundsMin`/`boundsMax` before `createScene` if the game swings a part beyond them. For a large static level with one moving part, export that part as a GLB of its own and attach it instead. The level then keeps its static bake.

## Anchors for HTML interfaces

Rather than rendering text on the GPU, you can build crisp HUDs and tooltips in normal HTML over the canvas and let Zorza project their 3D coordinates every frame.

Put an overlay `<div id="labels">` on top of your canvas (`position: absolute; inset: 0; pointer-events: none`), then bind elements to anchors:

```ts
import {
  applyAnchorElements,
  bindAnchorElement,
  createAnchorElements,
} from 'zorzajs';

const overlay = document.getElementById('labels')!;
const anchor = scene.addInstanceAnchor(crate, 0, 0.8, 0); // 0.8 m above the crate
const labels = createAnchorElements(scene.anchors, 16);

const el = document.createElement('div');
el.style.cssText = 'position:absolute; left:0; top:0; will-change:transform';
el.textContent = 'Crate';
overlay.append(el);

const slot = bindAnchorElement(labels, anchor, el);

engine.start(scene, camera, update, () => {
  applyAnchorElements(labels); // skips DOM writes if movement <= 0.1 CSS px
});
```

Use `scene.addAnchor(x, y, z)` and `scene.setAnchorPosition(anchor, x, y, z)` for fixed world points, or `scene.addInstanceAnchor(handle, ox, oy, oz)` to track a moving instance (it hides automatically once the instance despawns). Call `rebindAnchorElement(labels, slot, newAnchor)` to recycle a DOM element, and `scene.removeAnchor(anchor)` when you're done with an anchor.

> [!NOTE]
> Anchor positions are always in CSS pixels matching `engine.resize(cssWidth, cssHeight, dpr)`, regardless of device pixel ratio or `post.renderScale`. Because HTML sits over the WebGPU canvas, scene meshes don't occlude labels automatically; if you need occlusion, raycast against simplified shapes with `pick()` from `zorzajs/input` or `world.rayCast()` from `zorzajs/physics`.

If you'd rather position elements yourself without the DOM helper, read `scene.anchors.out` directly:

```ts
import { A_DEPTH, A_VISIBLE, A_X, A_Y, anchorOffset } from 'zorzajs';

const o = anchorOffset(scene.anchors, anchor);
if (o >= 0 && scene.anchors.out[o + A_VISIBLE] > 0) {
  const x = scene.anchors.out[o + A_X];
  const y = scene.anchors.out[o + A_Y];
  const depth = scene.anchors.out[o + A_DEPTH];
}
```

## Framing a selection beside a panel

Suppose a 3D canvas is 960 × 540 CSS pixels and its output is 1920 × 1080. A 240 CSS pixel panel covers the left side. The visible rectangle starts at output x = 480 and has width 1440. Its centre sits at x = 1200. Set that rectangle as `camera.safeArea` so the target projects there. Pass the full output size to [`frameBounds`](../reference/api/engine-and-scene.md#camera-and-orbit-camera) when fitting a box or a sphere inside it.

Recompute the rectangle when the canvas or panel changes. Use the actual ratio between output and CSS dimensions on each axis. A 12 CSS pixel inset in this example is 24 output pixels. Update the camera with the view dimensions before picking or projecting labels outside the render loop.

For a 2D camera, `fitCamera` takes the world rectangle and CSS padding directly. Use 12 for that same inset. See [mapping pointer input](2d.md#drawing-sprites-and-lines-zorzajs2d).

## 2D world anchors

Use `createAnchors` to keep 2D world points in a reusable table. Set their z coordinate to zero. Call `projectAnchors2D` after updating the camera, with the same CSS dimensions you passed to `engine.resize` and the canvas's current backing dimensions. The optional last argument expands visibility by a margin in CSS pixels.

```ts
import {
  addWorldAnchor, applyAnchorElements, bindAnchorElement, createAnchorElements,
  createAnchors, projectAnchors2D,
} from 'zorzajs';

const anchors = createAnchors(1);
const cell = addWorldAnchor(anchors, 42.5, 68.5, 0);
const labels = createAnchorElements(anchors, 1);
bindAnchorElement(labels, cell, document.getElementById('inspector')!);

// Each frame, after updating the 2D camera:
projectAnchors2D(anchors, camera, cssWidth, cssHeight, canvas.width, canvas.height, 12);
applyAnchorElements(labels);
```

`setAnchorPosition(anchors, cell, x, y, 0)` moves the point. `removeAnchor(anchors, cell)` releases its slot and hides its bound element on the next apply. The projection uses the same CSS coordinates as `engine.worldToScreen`. It fills the existing anchor fields with a depth of zero and hides instance anchors. It needs no per-frame allocation or DOM reads. The DOM helper writes a new transform string when a visible label moves beyond its threshold.
