# Platformer room

An end-to-end example of the 0.6.0 plan, built from the public package only. `room.ts` is the game: `main.ts` is the page that drives it and checks what it draws. These slices cover the room's movement, physics, camera and streaming, the cloth, the extruded platform and its painted mark, the return trip and a replay with two cameras sharing the canvas. The door on its retained hinge comes next.

## What it shows

- A `CharacterController` walking through a narrow doorway into the next room. Gravity is integrated by the game, and `move` runs before the world steps. The rooms' colliders are boxes: the controller sweeps with `shapeCast`, which passes through triangle-mesh and heightfield colliders.
- A crate bound to its instance with `createBodyBindings`, falling once the hero passes a line onto a platform.
- A platform built with `extrude` from a square outline with a square cutout. Its colliders are four boxes around the cutout, and its texture is `editable`: when the crate comes to rest, the game writes a dark ring under it with `writeTextureRegion` in a scene edit.
- A cloth hanging beside the doorway, a plane whose vertices carry bend weights as a vertex attribute (`bend`: 0 on the held top row, 1 at the hem). Its material's vertex hook (`SceneOptions.hooks`) moves each vertex along its normal by a sine of time scaled by its weight and the parameter `k`. Edits cannot add attribute meshes or hooked materials yet, so the cloth and the platform are in the scene's own content, not streamed.
- A follow camera (`createFollowCamera`) whose arm `cameraObstruction` pulls in where a wall would stand between it and the hero.
- Each room's art streamed into an editable scene as a region (`createWorldStreamer`, `createSceneStreamTarget`). The colliders are the game's own and stay put, so a replay meets the same physics whatever has loaded.
- The reference walk replayed from an `InputScript` recording: there, aside behind the wall, back and out, so the far room is evicted.
- The room put back as it was built (`resetRoom`: the world from its `World.snapshot`, the controller and the camera rig reset) and the same recording replayed, now with two cameras sharing the canvas (`engine.prepareViews`, `engine.frameViews`): the follow camera on the left, an overhead map tracking the hero on the right. Every pose matches the first run frame for frame.

## Minimal imports

```ts
import {
  buildMesh, createBodyBindings, createFollowCamera, createSceneStreamTarget, createWorldStreamer, distancePolicy, updateFollowCamera, type HookDesc,
} from 'zorzajs';
import { boxShape, cameraObstruction, CharacterController, World } from 'zorzajs/physics';
import { createInput, Key } from 'zorzajs/input';
import { box, createModel, extrude, plane } from 'zorzajs/geometry';
```

Each feature works on its own. Take the bindings, the follow camera or the streamer without the others.

## Frame order

One `engine.frame` (or `engine.start`) with the game's update runs:

1. `input.beginFrame()`.
2. The hero's `move(dx, dy, dz, dt)`, with the walk from the keys and the game's own gravity.
3. `world.step(dt)`.
4. `bindings.sync(scene, world)`: bound instances take their bodies' interpolated poses. Once the crate rests, the landing mark's edit is staged and committed here; it publishes on a later frame.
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
