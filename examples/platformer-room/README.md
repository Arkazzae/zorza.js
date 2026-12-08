# Platformer room

An end-to-end example of the 0.6.0 plan, built from the public package only. `room.ts` is the game: `main.ts` is the page that drives it and checks what it draws. This first slice covers the room's movement, physics, camera and streaming. The cloth, the extruded platform, the painted mark, the hinged door, two cameras and the return trip come in the next slices.

## What it shows

- A `CharacterController` walking through a narrow doorway into the next room. Gravity is integrated by the game, and `move` runs before the world steps. The rooms' colliders are boxes: the controller sweeps with `shapeCast`, which passes through triangle-mesh and heightfield colliders.
- A crate bound to its instance with `createBodyBindings`, falling once the hero passes a line.
- A follow camera (`createFollowCamera`) whose arm `cameraObstruction` pulls in where a wall would stand between it and the hero.
- Each room's art streamed into an editable scene as a region (`createWorldStreamer`, `createSceneStreamTarget`). The colliders are the game's own and stay put, so a replay meets the same physics whatever has loaded.
- The reference walk replayed from an `InputScript` recording, so a run is the same frame for frame.

## Minimal imports

```ts
import {
  createBodyBindings, createFollowCamera, createSceneStreamTarget, createWorldStreamer, distancePolicy, updateFollowCamera,
} from 'zorzajs';
import { boxShape, cameraObstruction, CharacterController, World } from 'zorzajs/physics';
import { createInput, Key } from 'zorzajs/input';
import { box, createModel } from 'zorzajs/geometry';
```

Each feature works on its own. Take the bindings, the follow camera or the streamer without the others.

## Frame order

One `engine.frame` (or `engine.start`) with the game's update runs:

1. `input.beginFrame()`.
2. The hero's `move(dx, dy, dz, dt)`, with the walk from the keys and the game's own gravity.
3. `world.step(dt)`.
4. `bindings.sync(scene, world)`: bound instances take their bodies' interpolated poses.
5. The hero's instance from `hero.position`. Its kinematic body lags the controller by up to a step, so it is not bound.
6. `updateFollowCamera(rig, camera, pose, dt, obstruction)`.
7. `streamer.update(camera, canvas.height, dt)`, after the camera, so regions load for where it now looks.

The engine draws after the update returns.

## Running it

```sh
node tools/build.ts
node tools/shot.ts --page examples/platformer-room/index.html --frames 3                          # WebGPU
node tools/shot.ts --page examples/platformer-room/index.html --frames 3 --url-params backend=webgl2
```

`?play=1` skips the checks and lets W A S D drive the hero. `test/examples/platformer-room.test.ts` runs the same game under Node.
