# 2D physics

`World2D` simulates rigid bodies in browsers and Node. To see a ball bounce, replace the contents of the module script in [the first 2D example](2d.md). Save a picture of a ball as `ball.png` beside the page.

```js
import { createEngine2D } from 'zorzajs/2d';
import { World2D, boxShape2D, circleShape2D } from 'zorzajs/physics2d';

async function main() {
  const engine = await createEngine2D(document.querySelector('canvas'));
  const scene = engine.createScene();
  const camera = engine.createCamera();
  const texture = await engine.loadTexture('./ball.png');
  const world = new World2D({ gravity: [0, -9.81] });
  world.createBody({ type: 'static', y: -2, shape: boxShape2D(16, 1) });
  const ball = world.createBody({ y: 2, shape: circleShape2D(0.4), restitution: 0.5, ccd: true });
  const icon = scene.addSprite({ texture, anchor: 0.5, width: 25.6, height: 25.6 });
  icon.follow(ball, { pixelsPerMeter: 32 });
  await scene.ready;
  engine.start(scene, camera, dt => world.step(dt));
}
main().catch(console.error);
```

The floor is a static box. Its top edge sits 1.5 metres below the origin. At 32 world units per metre, the ball's diameter of 0.8 metres covers 25.6 world units.

## Coordinate systems (read this first)

Rendering and physics use opposite vertical axes and rotation directions.

| Module | +X | +Y | Positive angle | Units |
| --- | --- | --- | --- | --- |
| `zorzajs/2d` | right | **down** | **clockwise** (rad) | 1 unit = 1 CSS pixel at zoom `1` |
| `zorzajs/physics2d` | right | **up** | **counterclockwise** (rad) | metres, seconds, radians |

`icon.follow(ball, { pixelsPerMeter: 32 })` reverses the y coordinate and rotation for you. Call `icon.follow(null)` before moving the sprite yourself.

For manual placement with the same scale, replace `icon.follow` with this function. Call `place()` after `world.step(dt)` in the update callback.

```js
function place() {
  icon.x = ball.x * 32;
  icon.y = -ball.y * 32;
  icon.rotation = -ball.rotation;
}
```

## Detect a sensor crossing

Insert a sensor across the ball's path before `engine.start`. The ball passes through it and changes color on entry.

```js
const goal = world.createBody({ type: 'static', shape: boxShape2D(2, 0.25), sensor: true });
goal.on('enter', hit => {
  if (hit.other === ball) icon.tint = '#80c0ff';
});
goal.on('exit', hit => {
  if (hit.other === ball) icon.tint = '#ffffff';
});
```

Contact listeners run after each tick. They can remove bodies. Wait until `step` returns before calling `step`, `stepFixed` or `restore` again.

## Move a crowd of bodies

Import `addMany2D` from `zorzajs/2d`. In the first example, keep the floor and replace the code from `const ball` up to the closing brace of `main`. Keep the body IDs in sprite order.

```js
const row = addMany2D(scene, texture, 8, { anchor: 0.5, width: 16, height: 16 });
const ids = new Uint32Array(row.count);
for (let i = 0; i < row.count; i++) {
  ids[i] = world.createBody({ x: i - 3.5, y: 2, shape: circleShape2D(0.25) }).id;
}
await scene.ready;
engine.start(scene, camera, dt => {
  world.step(dt);
  const poses = world.writePoses(ids, row.poses, row.count);
  for (let i = 0; i < row.count * 3; i += 3) {
    poses[i] *= 32;
    poses[i + 1] *= -32;
    poses[i + 2] *= -1;
  }
  row.changed();
});
```

The [sprite block](2d-advanced.md#move-a-crowd) reads the latest physics tick, like `follow` with `interpolate: false`. You cannot pick individual members. Use a physics query to find a body under the pointer.

## Sharing a fixed step with another simulation

Use `world.step(dt)` as above when physics owns the loop. It accumulates elapsed seconds and applies the world's `timestep` and `maxStepsPerCall`. To advance physics and a second simulation on the same ticks, create one `Stepper` from `zorzajs/core` and call `world.stepFixed()` once per callback. Read physics events inside that callback so you see events from each tick.

To advance a game clock alongside the ball, import `Stepper` from `zorzajs/core` and replace the original `engine.start` call.

```js
let gameSeconds = 0;
const stepper = new Stepper({ rate: 1 / world.timestep, maxSteps: 4 }, seconds => {
  gameSeconds += seconds;
  world.stepFixed();
});
engine.start(scene, camera, dt => stepper.advance(dt));
```

Pass elapsed frame time in seconds. After advancing, `steps` counts the simulation ticks, `droppedTime` measures discarded simulation seconds, and `fraction` gives the interpolation weight between the previous and current tick. Set `tempo` to change the rate while leaving each tick's duration fixed. Set `paused = true` to freeze accumulated time and call `singleStep()` to run a tick on demand.

To limit how much frame time stepping can use, pass `budgetMs` and a monotonic `now` function such as `() => performance.now()` in the options. A running tick can go past the budget. The stepper checks the clock before starting the next tick and retains up to one tick's worth of time for the next frame.

## Queries, polygons, debug lines and snapshots

Add `convexShape2D`, `debugDraw2D` and `RayHit2D` to the physics import. Inside `main`, add a triangular ramp and cast a ray through it. Query positions use metres.

```js
world.createBody({ type: 'static', x: 4, shape: convexShape2D([-1.5, 0, 1.5, 0, 1.5, 0.8]) });
const hit = new RayHit2D();
if (world.rayCast(4, 2, 4, -1, hit)) console.log(hit.body, hit.fraction, hit.x, hit.y);
const under = world.overlapPoint({ point: [4, 0.2] });
```

`world.overlapAabb({ min, max })` finds the bodies in a box. The forms with numbers write collider ids into a `Uint32Array` and allocate nothing.

`debugDraw2D(world, out)` writes collider outlines as `x0, y0, x1, y1` segments in metres and returns their count. For a [shape batch](2d-advanced.md#draw-a-square-in-javascript) named `batch`, reserve 64 shapes and create `const out = new Float32Array(64 * 4)` before the loop. After stepping, scale the endpoints to match the sprites.

```js
const count = debugDraw2D(world, out);
for (let i = 0; i < count * 4; i++) out[i] *= 32;
batch.clear();
batch.segments(out, count, undefined, true);
```

The last argument flips the vertical axis. To draw a flow overlay, use `batch.arrows(data, count, style, headLength)` with a reusable endpoint buffer.

`world.hash()` returns a 32-bit state hash. To replay from a saved tick, keep the original snapshot buffer and restore it to the same world after stepping.

```js
const saved = world.snapshot();
world.stepFixed();
world.restore(saved);
```

Keep the same `Uint8Array` to recover the original body objects. To reuse storage for the next save, pass `world.snapshot(saved)`. See the [2D physics API](../reference/api/physics2d.md#world2d) for restore rules and [Following physics bodies](../reference/api/2d.md#following-physics-bodies) for interpolation.
