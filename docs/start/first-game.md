# Your first game

Build a small playable scene: a floor, a controllable cube, and a stack of crates you can ram into.

## 1. Engine and materials

Start with the [CSS-sized canvas](quick-start.md#1-render-a-spinning-crate), create the engine, and define three simple materials. A material color can be an sRGB hex string, which the engine turns into linear numbers.

```ts
import { createEngine, geometry } from 'zorzajs';
import { createActionMap, createInput } from 'zorzajs/input';
import { World, boxShape } from 'zorzajs/physics';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const engine = await createEngine(canvas, { tier: 'high' });

const materials = {
  stone: { color: '#5c6168', roughness: 0.9 },
  blue: { color: '#2d8cff', roughness: 0.35 },
  wood: { color: '#d97336', roughness: 0.55 },
};
```

## 2. Scene, camera, and sun

The floor stays still, so put it in `statics` with its top at `y = 0`. Give the player and crates the same shape with different materials. Add them to the scene when you create their physics bodies.

```ts
const cube = geometry.box(0.8, 0.8, 0.8);
const scene = await engine.createScene({
  meshes: {
    floor: { ...geometry.box(20, 1, 20), material: 'stone' },
    player: { ...cube, material: 'blue' },
    crate: { ...cube, material: 'wood' },
  },
  materials,
  statics: [{ mesh: 'floor', position: [0, -0.5, 0] }],
  lights: {
    sun: {
      kind: 'directional',
      direction: [-0.4, -1, -0.3],
      color: [1, 0.96, 0.9],
      intensity: 3,
      castShadows: true,
      shadow: { cascades: 2, distance: 30 },
    },
  },
});
const camera = engine.createCamera({ position: [0, 6, 11], target: [0, 1, 0] });
```

## 3. Physics bodies paired with scene instances

Call `follow` once for each moving body. Each frame the scene copies its interpolated pose before moving any children.

The render mesh and collider use the same full dimensions. An `0.8 m` cube uses `boxShape(0.8, 0.8, 0.8)`.

```ts
const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });

const playerBody = world.createBody({
  shape: boxShape(0.8, 0.8, 0.8),
  mass: 10,
  position: [0, 0.4, 3],
  linearDamping: 2,
});
scene.add('player').follow(playerBody);

const crateShape = boxShape(0.8, 0.8, 0.8);
for (let row = 0; row < 4; row++) {
  const body = world.createBody({ shape: crateShape, mass: 5, position: [0, 0.4 + row * 0.82, -1] });
  scene.add('crate').follow(body);
}
```

## 4. Controls

Bind WASD and the left gamepad stick to a 2D movement axis, and Space / PadA to jump:

```ts
const input = createInput({ element: canvas });
const actions = createActionMap(input);
const move = actions.action('move', { kind: 'axis2', bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'PadLStick'] });
const jump = actions.action('jump', { bindings: ['Space', 'PadA'] });
```

## 5. The frame loop

Listen for hard landings on the player. Each frame, read input, apply forces and step the world. The listener runs when the player starts touching another body. The scene copies the poses after the frame callback returns.

```ts
const MOVE_FORCE = 180;
const JUMP_IMPULSE = 65;

playerBody.on('contact', (hit) => {
  if (hit.speed > 2.5) {
    // Play a thud here with zorzajs/audio. Speed is in metres per second.
  }
});

engine.start(scene, camera, (dt) => {
  input.beginFrame();

  if (move.x !== 0 || move.y !== 0) {
    // Forward is -Z, right is +X.
    playerBody.applyForce(move.x * MOVE_FORCE, 0, -move.y * MOVE_FORCE);
  }

  if (jump.pressed) {
    if (Math.abs(playerBody.velocity.y) < 0.05) playerBody.applyImpulse(0, JUMP_IMPULSE, 0);
  }

  world.step(dt);
});
```

### The same frame with the simulation helpers

Use a follow camera to stay behind the player and move closer when a wall would hide them.

```ts
import { createFollowCamera, createSimulationUpdate } from 'zorzajs';
import { cameraObstruction } from 'zorzajs/physics';

engine.start(scene, camera, createSimulationUpdate({
  scene, world, input,
  update: () => { /* forces and the jump impulse, as above */ },
  follow: {
    rig: createFollowCamera({ offset: [0, 3, 7] }),
    camera,
    target: playerBody.id,
    obstruction: cameraObstruction(world, { filter: { excludeBody: playerBody } }),
  },
}));
```

In your own loop, call `updateFollowCamera(rig, camera, pose, dt, obstruction)` with a pose from `world.writePose(playerBody.id, pose, true)`. See [Simulation helpers](../reference/api/scene.md#simulation-helpers).

Next up: add sound effects with [Audio](../guides/audio.md), load glTF models via [Assets and packs](../guides/assets-and-packs.md), or read [Performance rules](../guides/performance.md) before scaling up your update loop.
