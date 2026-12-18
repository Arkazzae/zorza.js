# Advanced 2D rendering

To draw many copies of one image, reserve a block of sprites with `addMany2D`. Use the canvas and `ship.png` from [the first 2D example](2d.md). Replace the contents of its module script with this code.

```js
import { addMany2D, createEngine2D } from 'zorzajs/2d';

async function main() {
  const canvas = document.querySelector('canvas');
  const engine = await createEngine2D(canvas);
  const scene = engine.createScene();
  const camera = engine.createCamera();
  const texture = await engine.loadTexture('./ship.png');
  const row = addMany2D(scene, texture, 8, { anchor: 0.5, width: 16, height: 16 });
  for (let i = 0; i < row.count; i++) row.poses[3 * i] = i * 24 - 84;
  row.changed();
  await scene.ready;
  engine.render(scene, camera);
}
main().catch(console.error);
```

## Move a crowd

Each member uses one sprite slot. The block stores x, y and clockwise rotation in radians for each sprite. You cannot pick individual members.

Replace everything after the `row` declaration in `main` with this animation.

```js
await scene.ready;
engine.start(scene, camera, (dt, time) => {
  for (let i = 0; i < row.count; i++) {
    row.poses[3 * i] = i * 24 - 84;
    row.poses[3 * i + 1] = 24 * Math.sin(time + i);
    row.poses[3 * i + 2] += dt;
  }
  row.changed();
});
```

If only the third sprite moves, call `row.changed(2, 1)` after editing its triple.

Set `row.count` to draw the first 0 to `row.capacity` sprites. With `visible: false`, the block starts with `row.count` at zero. By default, `row.changed()` applies only those first `row.count` poses. To position a hidden third sprite, call `row.changed(2, 1)` before raising `row.count` to 3.

## Composing a panel

Import `nineSlice` and `tile` from `zorzajs/2d`. Place the code below before `await scene.ready` in the first `main`. Use a 16 × 16 frame and an 8 × 8 pattern. The panel keeps its corners while the fill shows 52 of its 80 world units.

```js
const frame = await engine.loadTexture('./frame.png');
const pattern = await engine.loadTexture('./pattern.png');
const panel = nineSlice(scene, {
  texture: frame, width: 88, height: 40,
  left: 4, top: 4, right: 4, bottom: 4,
});
const fill = tile(scene, { texture: pattern, x: 4, y: 4, width: 80, height: 32 });
fill.clip = { x: 0, y: 0, width: 52, height: 32 };
```

The 80 × 32 fill uses 10 columns and 4 rows of sprites. Clipping leaves all 40 slots allocated. [Budget sprite slots](../reference/api/2d.md#nine-slice-and-tiled-panels) before tiling a large area. Set `fill.clip = null` to show the entire pattern. The [combined 2D check](../../examples/2d-features-check/index.html) uses a [coverage mask](../reference/api/2d.md#clipping-and-coverage-masks) to keep visible texels and pointer hits in sync.

## Draw a square in JavaScript

For a picture made of shapes, replace the module script with `<script type="module" src="./main.js"></script>` and save this as `main.js`.

```js
import { createEngine2D, createShapes } from 'zorzajs/2d';

async function main() {
  const canvas = document.querySelector('canvas');
  const engine = await createEngine2D(canvas);
  const camera = engine.createCamera();
  const shapes = createShapes({ capacity: 1 });
  const scene = engine.createScene({ shapes: [shapes] });
  await scene.ready;

  const stroke = { width: 3 };
  function draw(x, y) {
    shapes.clear();
    shapes.rect(x - 24, y - 24, 48, 48, stroke);
    engine.render(scene, camera);
  }
  draw(0, 0);
}
main().catch(console.error);
```

The [shape batch](../reference/api/2d.md#shapes-blend-modes-and-emission) needs one slot and no texture. `clear()` frees that slot for the next draw. The scene uses the default sprite and line capacities. For a shapes-only game, set `spriteCapacity: 0, lineCapacity: 0` alongside `shapes` to skip those pools.

### Move the square with the mouse and keyboard

Add `import { createInput } from 'zorzajs/input';` beside the other import. Insert the code below after `draw(0, 0)` inside `main`. Click to place the center of the square, then tap W, A, S or D to move it eight world units per press. `screenToWorld` takes canvas-relative CSS pixels, so pass the mouse position directly even on a high-density screen.

```js
const input = createInput({ element: canvas });
const { mouse, keyboard } = input;
const center = { x: 0, y: 0 };

function frame(now) {
  input.beginFrame(now);
  const { x, y } = center;
  if (mouse.pressed('left')) engine.screenToWorld(camera, mouse.x, mouse.y, center);
  if (keyboard.pressed('KeyW')) center.y -= 8;
  if (keyboard.pressed('KeyA')) center.x -= 8;
  if (keyboard.pressed('KeyS')) center.y += 8;
  if (keyboard.pressed('KeyD')) center.x += 8;
  if (center.x !== x || center.y !== y) draw(center.x, center.y);
  frameId = requestAnimationFrame(frame);
}
let frameId = requestAnimationFrame(frame);
```

Your application drives the loop. Call [`input.beginFrame`](input.md) once per frame. When you remove the game, call `cancelAnimationFrame(frameId)`, `input.detach()` and `engine.destroy()`.

## Updating a grid without repainting every cell

Read `engine.textureFormats` for the data formats on this backend. Data textures use nearest sampling.

The [two worlds example](../../examples/2d-worlds/README.md) draws a 448 × 252 sandbox and a larger tiled map. In the sandbox each cell holds a material index and a shade. Changing the palette can recolor the whole board without sending a new color for every cell.

1. Choose a format from [data textures and color maps](../reference/api/2d.md#data-textures-and-colour-maps). The sandbox uses `rg8` for two bytes per cell. Its palette texture maps the first byte to a column and the second to a row.
2. Declare the formats you intend to color with `colorMaps` on the scene. The scene prepares pipelines for those formats. Await `scene.ready` before drawing the first frame.
3. For a small board, send only the changed rectangle with `writeTextureRegion`. If rows in the source buffer are wider than the rectangle, supply the row stride instead of copying each row into a new buffer.
4. For a world spanning several texture pages, create a [chunked surface](../reference/api/2d.md#chunked-surfaces). Edit its data, mark each changed rectangle in surface coordinates and call `flush` once before drawing. It returns the bytes uploaded. A second flush without edits should return zero.

The tile size determines how much a small edit costs. A single cell in a 16 × 16 `rg8` tile dirties 512 bytes. An edit that straddles a corner can dirty four tiles. Measure the rectangles your game actually changes before choosing a tile size.

To paint a red tile on a dark board, import `createChunkedSurface` and `createColorMap` from `zorzajs/2d`. Replace the lines after engine creation inside the first `main` with this code.

```js
const scene = engine.createScene({ colorMaps: ['r8'] });
const palette = engine.createTexture({
  width: 2, height: 1, data: Uint8Array.of(30, 30, 30, 255, 255, 0, 0, 255),
});
const board = createChunkedSurface(scene, {
  width: 64, height: 64, tileSize: 16, format: 'r8', x: -32, y: -32,
  colorMap: createColorMap({ mode: 'index', palette }),
});
await scene.ready;
for (let y = 0; y < 16; y++) board.data.fill(1, y * 64, y * 64 + 16);
board.markDirty(0, 0, 16, 16);
board.flush();
engine.render(scene, engine.createCamera());
```

## Animate a sprite with a shader

To draw moving stripes, replace everything after the canvas lookup in the first `main`. The [sprite hook](../reference/api/2d.md#sprite-hooks) reads the horizontal texture coordinate and a phase you set each frame.

```js
const engine = await createEngine2D(canvas, {
  spriteHooks: [{
    name: 'stripes',
    params: { phase: 'f32' },
    wgsl: `fn sprite(i: SpriteHookIn) -> vec4f {
      let stripe = fract(i.uv.x * 4.0 + i.params.phase);
      return vec4f(0.0, stripe, 0.75, 1.0);
    }`,
  }],
});
const scene = engine.createScene();
const texture = await engine.loadTexture('./ship.png');
const banner = scene.addSprite({ texture, width: 192, height: 48, anchor: 0.5, hook: { name: 'stripes' } });
await scene.ready;
engine.start(scene, engine.createCamera(), (dt, time) => { banner.params.phase = time; });
```

## A minimap and an image export

Enable `renderTargets: true` in the engine options. In the first example, replace the final render with the following code. A second scene displays a miniature of the row in the upper left.

```js
const target = engine.createRenderTarget(128, 80);
const mapCamera = engine.createCamera({ zoom: 0.5 });
const display = engine.createScene();
display.addSprite({ texture: target, x: -152, y: -92 });
await display.ready;
engine.render(scene, mapCamera, target);
engine.render(display, camera);
```

Render the map before drawing any sprite that samples it. Keep that sprite out of the map scene to prevent it from sampling its own destination. Resizing the target keeps the sprite valid.

Use [capture](../reference/api/2d.md#render-targets-and-capture) for a one-off export. A 640 × 360 view captured at 1920 × 1080 keeps the same framing. Keep rendering while the readback is pending and wait for the promise before reusing its output buffer. HTML labels sit outside the canvas and are absent from its pixels.

See the [2D renderer API](../reference/api/2d.md) for [sprite blocks](../reference/api/2d.md#sprite-blocks), [texture batches](../reference/api/2d.md#texture-batches) and [chunked surfaces](../reference/api/2d.md#chunked-surfaces).
