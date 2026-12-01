# Your first game

Build a small interactive scene combining rendering, keyboard controls, rigid-body physics, and a landing sound. Every per-frame call stays allocation-free.

## 1. Set up the engine and materials

Start with a standard `<canvas id="view">` filling the viewport, then initialize the engine and a pair of materials:

```ts
import {
  buildMesh,
  createEngine,
  geometry,
  lookAt,
  type MaterialDesc,
  type SceneContent,
} from 'zorzajs';
import { color } from 'zorzajs/core';
import { createActionMap, createInput } from 'zorzajs/input';
import { World, box as physBox, EVENT_CONTACT_BEGIN } from 'zorzajs/physics';

function makeMaterial(name: string, hex: number, roughness: number): MaterialDesc {
  const c = color.fromHex(new Float32Array(3), hex);
  return {
    name,
    baseColorFactor: [c[0], c[1], c[2], 1],
    emissiveFactor: [0, 0, 0],
    roughnessFactor: roughness,
    metallicFactor: 0,
    normalScale: 1,
    occlusionStrength: 1,
    alphaMode: 'opaque',
    alphaCutoff: 0.5,
    doubleSided: false,
  };
}

const canvas = document.getElementById('view') as HTMLCanvasElement;
const engine = await createEngine(canvas, { tier: 'high' });

const materials = [
  makeMaterial('floor', 0x5c6168, 0.9),
  makeMaterial('player', 0x2d8cff, 0.35),
  makeMaterial('crate', 0xd97336, 0.55),
];
```

## 2. Build the scene

Create a static floor, a player box, and a stack of physics crates, lit by a shadowed directional sun:

```ts
const floorMesh = buildMesh({ name: 'floor', ...geometry.box(20, 1, 20), material: 0 });
const playerMesh = buildMesh({ name: 'player', ...geometry.box(0.8, 0.8, 0.8), material: 1 });
const crateMesh = buildMesh({ name: 'crate', ...geometry.box(0.8, 0.8, 0.8), material: 2 });

const content: SceneContent = {
  meshes: [floorMesh, playerMesh, crateMesh],
  textures: [],
  materials,
  statics: [{ mesh: 0, position: [0, -0.5, 0], rotation: [0, 0, 0, 1], scale: 1 }],
  lights: [
    {
      kind: 'directional',
      position: [0, 0, 0],
      range: 0,
      direction: [-0.4, -1, -0.3],
      color: [1, 0.96, 0.9],
      intensity: 3,
      layer: 0,
      castShadows: true,
      shadow: { cascades: 2, distance: 30 },
    },
  ],
};

const scene = await engine.createScene(content);
const camera = engine.createCamera();
lookAt(camera, 0, 6, 11, 0, 1, 0);

const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
resize();
new ResizeObserver(resize).observe(canvas);
```

## 3. Add physics bodies and pair them with scene instances

Physics and rendering are separate modules. Keep parallel handle arrays to sync poses each frame.

Note that `zorzajs/physics` `box(hx, hy, hz)` takes **half extents**, whereas `geometry.box(w, h, d)` takes full sizes:

```ts
const world = new World();
world.createBody({ type: 'static', shape: physBox(10, 0.5, 10), position: [0, -0.5, 0] });

const bodyHandles: number[] = [];
const instanceHandles: number[] = [];

// Player (dynamic cube)
const playerBody = world.createBody({
  shape: physBox(0.4, 0.4, 0.4),
  mass: 10,
  position: [0, 0.4, 3],
  linearDamping: 2,
});
bodyHandles.push(playerBody);
instanceHandles.push(scene.spawn('player'));

// Stack of crates to push over
const crateShape = physBox(0.4, 0.4, 0.4);
for (let row = 0; row < 4; row++) {
  bodyHandles.push(
    world.createBody({ shape: crateShape, mass: 5, position: [0, 0.4 + row * 0.82, -1] }),
  );
  instanceHandles.push(scene.spawn('crate'));
}

// Preallocated pose buffer: 7 floats (px, py, pz, qx, qy, qz, qw) per body slot
const poses = new Float32Array(7 * 32);
const playerVel = new Float64Array(3);
```

## 4. Bind keyboard and gamepad controls

```ts
const input = createInput({ element: canvas });
const actions = createActionMap(input);
const play = actions.context('play');

const move = actions.action('move', { kind: 'axis2', context: play });
const jump = actions.action('jump', { context: play });

actions.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
actions.bind(move, 'PadLStick');
actions.bind(jump, 'Space');
actions.bind(jump, 'PadA');
```

## 5. Run the frame loop

Sample input first, apply forces/impulses, step physics, copy interpolated poses into the scene, and inspect contact events:

```ts
const MOVE_FORCE = 180;
const JUMP_IMPULSE = 65;

engine.start(scene, camera, (dt) => {
  input.beginFrame(performance.now());

  const mx = actions.x(move);
  const my = actions.y(move);
  if (mx !== 0 || my !== 0) {
    // Forward is -Z, right is +X
    world.applyForce(playerBody, mx * MOVE_FORCE, 0, -my * MOVE_FORCE);
  }

  if (actions.pressed(jump)) {
    world.getLinearVelocity(playerBody, playerVel);
    if (Math.abs(playerVel[1]) < 0.05) {
      world.applyImpulse(playerBody, 0, JUMP_IMPULSE, 0);
    }
  }

  world.step(dt);
  world.writeTransforms(poses, 7, 0, true);

  for (let i = 0; i < bodyHandles.length; i++) {
    const o = 7 * world.slotOf(bodyHandles[i]);
    scene.setTransform(
      instanceHandles[i],
      poses[o], poses[o + 1], poses[o + 2],
      poses[o + 3], poses[o + 4], poses[o + 5], poses[o + 6],
      1,
    );
  }

  // React to hard impacts (trigger audio here with zorzajs/audio)
  const ev = world.events;
  for (let k = 0; k < ev.count; k++) {
    if (ev.type[k] === EVENT_CONTACT_BEGIN && ev.speed[k] > 2.5) {
      // e.g. audio.play('crate/hit', { volume: Math.min(1, ev.speed[k] / 8) });
    }
  }
});
```

## Where to go next

- Add sound effects and spatial audio: [Audio](../guides/audio.md)
- Load animated glTF characters: [Assets and packs](../guides/assets-and-packs.md) and [Animation](../guides/animation.md)
- Keep your update loop GC-free as your game grows: [Performance rules](../guides/performance.md)
