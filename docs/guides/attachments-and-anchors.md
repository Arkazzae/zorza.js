# Attachments and anchors

Attach dynamic instances to other instances or skeleton joints, and pin HTML overlay elements to 3D world points or moving objects.

## Instance attachments

An attachment makes a child instance inherit its parent's world transform, composed with an offset in parent space:

```ts
const cart = scene.spawn('cart');
const crate = scene.spawn('crate');

// offset layout: [px, py, pz, scale, qx, qy, qz, qw]
scene.attach(crate, cart, {
  offset: [0.3, 0.42, 0, 1, 0, 0.17, 0, 0.985],
});

scene.setPosition(cart, 4, 0, 1); // crate moves automatically
scene.setAttachmentOffset(crate, [0.3, 0.6, 0, 1, 0, 0, 0, 1]);
scene.detach(crate); // keeps its current world transform
```

| `AttachOptions` field | Default | Meaning |
| --- | --- | --- |
| `offset` | identity | `[px, py, pz, scale, qx, qy, qz, qw]` in parent space (plus 3 optional per-axis scale factors `[sx, sy, sz]` for stretched meshes). |
| `keepWorld` | `false` | Computes `offset` automatically so the child stays at its current world pose. Overrides `offset`. |
| `joint` | none | `{ source, index }` to follow joint `index` of an animated `AnimInstance` that skins `parent`. |
| `onParentRemoved` | `'remove'` | `'remove'` despawns children with the parent (cascades in one flush); `'detach'` leaves children in place. |

### Rules and limits

- `attach` returns `false` if either handle is dead, and throws `EngineError` on cycles or chains deeper than `MAX_ATTACH_DEPTH` (`8`).
- Re-attaching a child replaces its previous attachment. `scene.parentOf(child)` returns the parent handle or `0`.
- The resolver runs once per frame after `update` and the removal flush, composing chains in `Float64` so rounding to `Float32` happens once. When no parent moved, `stats.attachmentsVisited` is `0`.
- **Stretched parents:** A child of a mesh listed in `SceneOptions.stretch` must also be listed in `stretch`. Position, mirrors, and axis lengths stay exact; oblique shear is dropped and counted in `stats.attachmentsSheared`.

### Attaching to skeleton joints

Pass the skinned scene instance as `parent` and the `AnimInstance` + joint index in `joint`:

```ts
const hand = skeleton.index.get('hand.R')!;
const lamp = scene.spawn('lamp');

scene.attach(lamp, characterInstance, {
  joint: { source: animInstance, index: hand },
  offset: [0.1, -0.04, 0, 1, 0, 0, 0, 1],
  onParentRemoved: 'detach',
});
```

Node-animated glTF models (packed into a `nodes` skeleton) work the same way using the original glTF node names.

## Anchors for HTML interfaces

Build HUDs, nameplates, and tooltips in HTML over the canvas, and let the engine project their 3D anchor points to CSS pixels each frame.

Place an overlay `<div id="labels">` over your canvas (`position: absolute; inset: 0; pointer-events: none`), then bind elements to anchors:

```ts
import {
  applyAnchorElements,
  bindAnchorElement,
  createAnchorElements,
} from 'zorzajs';

const overlay = document.getElementById('labels')!;
const anchor = scene.addInstanceAnchor(crate, 0, 0.8, 0); // 0.8 m above crate origin
const labels = createAnchorElements(scene.anchors, 16);

const el = document.createElement('div');
el.style.cssText = 'position:absolute; left:0; top:0; will-change:transform';
el.textContent = 'Crate';
overlay.append(el);

const slot = bindAnchorElement(labels, anchor, el);

engine.start(scene, camera, update, () => {
  applyAnchorElements(labels); // only writes DOM styles when position changes > 0.1 CSS px
});
```

### Managing anchors

- **World anchor:** `scene.addAnchor(x, y, z)` and `scene.setAnchorPosition(anchor, x, y, z)`.
- **Instance anchor:** `scene.addInstanceAnchor(handle, ox, oy, oz)` tracks the instance's position, rotation, and scale; becomes invisible when the instance is despawned.
- **Rebinding and cleanup:** Call `rebindAnchorElement(labels, slot, newAnchor)` to reuse a DOM element, and `scene.removeAnchor(anchor)` to free the anchor slot.
- **Coordinates:** Reported in CSS pixels matching `engine.resize(cssWidth, cssHeight, dpr)`, regardless of device pixel ratio or `post.renderScale`. Center a label using an inner wrapper or CSS margin/transform.
- **Occlusion:** HTML renders on top of the WebGPU canvas. If you need 3D occlusion, test visibility with `pick()` from `zorzajs/input` or `world.rayCast()` from `zorzajs/physics`.
- **Reading raw values without the DOM helper:**

```ts
import { A_DEPTH, A_VISIBLE, A_X, A_Y, anchorOffset } from 'zorzajs';

const o = anchorOffset(scene.anchors, anchor);
if (o >= 0 && scene.anchors.out[o + A_VISIBLE] > 0) {
  const x = scene.anchors.out[o + A_X];
  const y = scene.anchors.out[o + A_Y];
  const depth = scene.anchors.out[o + A_DEPTH];
}
```
