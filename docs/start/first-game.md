# Your first game

Build a small playable scene: a floor, a controllable cube, and a stack of crates you can ram into. Everything in the frame loop stays allocation-free.

## 1. Engine and materials

Start with a full-viewport `<canvas id="view">`, create the engine, and define three simple materials. Use `color.rgbaFromHex` to turn an sRGB hex color into a linear material color.

```ts
import { buildMesh, createEngine, geometry, type SceneContent } from 'zorzajs';
import { color } from 'zorzajs/core';
import { createActionMap, createInput } from 'zorzajs/input';
import { World, boxShape, EVENT_CONTACT_BEGIN } from 'zorzajs/physics';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const engine = await createEngine(canvas, { tier: 'high' });

const materials = [
  { name: 'floor', baseColorFactor: color.rgbaFromHex(0x5c6168), roughnessFactor: 0.9 },
  { name: 'player', baseColorFactor: color.rgbaFromHex(0x2d8cff), roughnessFactor: 0.35 },
  { name: 'crate', baseColorFactor: color.rgbaFromHex(0xd97336), roughnessFactor: 0.55 },
];
```

## 2. Scene, camera, and sun

Place the floor as a static (its top sits at `y = 0`) and leave the player and crate meshes ready to spawn:

```ts
const floorMesh = buildMesh({ name: 'floor', ...geometry.box(20, 1, 20), material: 0 });
const playerMesh = buildMesh({ name: 'player', ...geometry.box(0.8, 0.8, 0.8), material: 1 });
const crateMesh = buildMesh({ name: 'crate', ...geometry.box(0.8, 0.8, 0.8), material: 2 });

const content: SceneContent = {
  meshes: [floorMesh, playerMesh, crateMesh],
  materials,
  statics: [{ mesh: 0, position: [0, -0.5, 0] }],
  lights: [
    {
      kind: 'directional',
      direction: [-0.4, -1, -0.3],
      color: [1, 0.96, 0.9],
      intensity: 3,
      castShadows: true,
      shadow: { cascades: 2, distance: 30 },
    },
  ],
};

const scene = await engine.createScene(content);
const camera = engine.createCamera({ position: [0, 6, 11], target: [0, 1, 0] });

const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
resize();
new ResizeObserver(resize).observe(canvas);
```

## 3. Physics bodies paired with scene instances

Store each moving body with the scene instance that draws it. After each physics step, `scene.syncBody` copies its interpolated pose.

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
const movers = [{ body: playerBody, instance: scene.spawn('player') }];

const crateShape = boxShape(0.8, 0.8, 0.8);
for (let row = 0; row < 4; row++) {
  const body = world.createBody({ shape: crateShape, mass: 5, position: [0, 0.4 + row * 0.82, -1] });
  movers.push({ body, instance: scene.spawn('crate') });
}

const playerVel = new Float64Array(3);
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

Snapshot input first, apply forces and jump impulses, step physics, copy interpolated poses to the scene, and inspect contact events:

```ts
const MOVE_FORCE = 180;
const JUMP_IMPULSE = 65;

engine.start(scene, camera, (dt) => {
  input.beginFrame();

  const mx = actions.x(move);
  const my = actions.y(move);
  if (mx !== 0 || my !== 0) {
    // Forward is -Z, right is +X.
    world.applyForce(playerBody, mx * MOVE_FORCE, 0, -my * MOVE_FORCE);
  }

  if (actions.pressed(jump)) {
    world.getLinearVelocity(playerBody, playerVel);
    if (Math.abs(playerVel[1]) < 0.05) {
      world.applyImpulse(playerBody, 0, JUMP_IMPULSE, 0);
    }
  }

  world.step(dt);
  for (const { body, instance } of movers) scene.syncBody(instance, world, body);

  const ev = world.events;
  for (let k = 0; k < ev.count; k++) {
    if (ev.type[k] === EVENT_CONTACT_BEGIN && ev.speed[k] > 2.5) {
      // Good place to trigger a thud via zorzajs/audio.
    }
  }
});
```

### The same frame with the simulation helpers

`createSimulationUpdate` runs the same sequence: input snapshot, your logic, the step, the pose copies, then your event handling. `createBodyBindings` replaces the `movers` list. A bound instance whose body is destroyed, or a body whose instance is despawned, drops its binding instead of moving whatever reuses the slot. A follow camera stays behind the player and comes in when a wall would hide them:

```ts
import { createBodyBindings, createFollowCamera, createSimulationUpdate } from 'zorzajs';
import { cameraObstruction } from 'zorzajs/physics';

const bindings = createBodyBindings();
for (const { body, instance } of movers) bindings.bind(instance, body);

engine.start(scene, camera, createSimulationUpdate({
  scene, world, input, bindings,
  update: () => { /* forces and the jump impulse, as above */ },
  afterStep: () => { /* contact events, as above */ },
  follow: {
    rig: createFollowCamera({ offset: [0, 3, 7] }),
    camera,
    target: playerBody,
    obstruction: cameraObstruction(world, { filter: { excludeBody: playerBody } }),
  },
}));
```

Each piece also works alone in your own loop: `bindings.sync(scene, world)` after `world.step(dt)`, and `updateFollowCamera(rig, camera, pose, dt, obstruction)` with a pose from `world.writePose(playerBody, pose, true)`. See [Simulation helpers](../reference/api/engine-and-scene.md#simulation-helpers).

Next up: add sound effects with [Audio](../guides/audio.md), load glTF models via [Assets and packs](../guides/assets-and-packs.md), or read [Performance rules](../guides/performance.md) before scaling up your update loop.
