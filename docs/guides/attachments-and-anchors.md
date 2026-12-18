# Attachments and anchors

Attachments link one dynamic instance to another (or to a skeleton joint) so it moves along automatically. Use `createLabels(scene)` to pin HTML elements to world points or moving instances over the canvas.

## Instance attachments

An attachment composes a child's local offset onto its parent's world transform:

```ts
const cart = scene.add('cart');
const crate = scene.add('crate', {
  parent: cart, position: [0.3, 0.42, 0], rotation: [0, Math.PI / 9, 0],
  onParentRemoved: 'detach',
});
cart.position.set(4, 0, 1);
crate.position.y = 0.6;
crate.parent = null;
```

The crate's local position changes without resetting its rotation. Read `crate.worldPosition` to get its position in metres after the cart moves. Setting `parent` to null detaches it in place. The default removal policy removes the child with its parent. Cycles, parents from another scene and chains deeper than eight throw.

The resolver runs once per frame after `update` and the removal flush, composing chains in `Float64` so float rounding happens once. When no parent moved, it skips the whole pass (`stats.attachmentsVisited === 0`). If a parent's mesh has `stretch: true`, its child's mesh needs the same flag; position, mirrors, and axis lengths stay exact while oblique shear is dropped and counted in `stats.attachmentsSheared`.

### Attaching to skeleton joints

A packed model exposes its joints by name. Use `scene.add('lamp', { parent: actor.joint('hand.R') })` to place the lamp at the hand. For a manually animated mesh, give the parent its owner, animation source and joint index.

```ts
const hand = skeleton.index.get('hand.R')!;
const lamp = scene.add('lamp', {
  parent: { owner: characterInstance, source: animInstance, index: hand },
  position: [0.1, -0.04, 0],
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
const meshA = scene.add(content.models.get('house')!.meshes[0], { jointOffset: houseA.jointOffset });

// Open A's door: its rest rotation, then a turn about the hinge's own Y axis. Other houses keep their doors shut.
const j = hinge * 4;
quat.rotateY(houseA.input.r.subarray(j, j + 4), skeleton.restR.subarray(j, j + 4), angle);
houseA.dirty = true;
anim.update(dt);

// Where the mount is now: px, py, pz, uniform scale, qx, qy, qz, qw. False if either object was removed.
const pose = new Float32Array(8);
if (nodeWorldPose(scene, meshA, houseA, mount, pose)) placeCamera(pose);
```

`nodeWorldPose` uses the same math as an attachment to `parent: { owner: meshA, source: houseA, index: mount }`, so a prop attached to the node and a camera read from it agree. It reads the pose from the last `AnimWorld.update` and ignores the placement's per-axis `stretch`.

A model with no skin and a selection is drawn as one skinned mesh (32 B vertices), even when nothing moves. It is not merged into static batches. `placeModel` skips skinned meshes, so spawn the model as shown above. Its cull bounds cover the rest pose and any clips. As with IK, widen `MeshDesc.boundsMin`/`boundsMax` before `createScene` if the game swings a part beyond them. For a large static level with one moving part, export that part as a GLB of its own and attach it instead. The level then keeps its static bake.

## Labels for HTML interfaces

Use an instance from `scene.add` to keep a name above a moving object. The offset turns and scales with the instance. The label disappears when the instance is removed.

```ts
import { createLabels } from 'zorzajs';

const labels = createLabels(scene);
const el = document.createElement('span');
el.textContent = 'Crate';
const name = labels.add(el, { follow: crate, offset: [0, 0.8, 0], anchor: [0.5, 1] });
```

For a fixed point, use `labels.add(element, { position: [x, y, z] })`. Move it with `label.position.set(x, y, z)`. The engine updates the elements after drawing. Read `name.visible`, `name.x` and `name.y` in CSS pixels. Meshes do not occlude HTML. Set `name.enabled = false` to hide the element, or call `name.remove()` to take it out of the page.

## Framing a selection beside a panel

Suppose a 3D canvas is 960 × 540 CSS pixels and its output is 1920 × 1080. A 240 CSS pixel panel covers the left side. The visible rectangle starts at output x = 480 and has width 1440. Its center sits at x = 1200. Set that rectangle as `camera.safeArea` so the target projects there. Pass the full output size to [`frameBounds`](../reference/api/camera-and-views.md#camera) when fitting a box or a sphere inside it.

Recompute the rectangle when the canvas or panel changes. Use the actual ratio between output and CSS dimensions on each axis. A 12 CSS pixel inset in this example is 24 output pixels. Call `updateCamera(camera, width, height)` before picking outside the render loop. The engine positions labels after it draws the frame.

For a 2D camera, import `fitCamera` from `zorzajs/2d`. Call `fitCamera(engine, camera, bounds, { padding: 12 })` for the same inset in CSS pixels. See [Move the camera](2d.md#move-the-camera).

## 2D world anchors

Import `createLabels2D` from `zorzajs/2d`. A label can stand at a world point or follow a sprite through nested groups. The engine positions each HTML element after drawing the scene to the canvas.

```ts
import { createLabels2D } from 'zorzajs/2d';

const labels = createLabels2D(scene);
const cell = labels.add(document.getElementById('inspector')!, { position: [42.5, 68.5] });
const name = labels.add(document.getElementById('name')!, {
  follow: ship, offset: [0, -20], anchor: [0.5, 1],
});
```

Use `cell.position.set(x, y)` to move the world point. The name's offset starts at the sprite anchor and turns and scales with the sprite. Its HTML stays upright. Read `name.x` and `name.y` in CSS pixels after drawing. Call `name.remove()` to detach the element.

For an offscreen canvas, supply an overlay with `createLabels2D(scene, { container })`. Position the container over the entire canvas. Destroying the scene removes its labels.
