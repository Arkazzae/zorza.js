# Zorza.js 0.8.2 release notes

Zorza.js 0.8.2 adds a shorter way to start a 2D or 3D app. The glTF importer can now keep the scene hierarchy, cameras, lights and visibility you set in your editor. Existing engine calls and the default static import stay available.

[Implementation and checks](status-0.8.2.md) · [Previous release](release-notes-0.8.1.md)

## Start with a scene and camera

Use [`createApp2D`](../reference/api/2d.md#first-scene-and-camera) from `zorzajs/2d` or [`createApp3D`](../reference/api/engine.md#start-a-3d-app) from `zorzajs`. Both return an engine, a ready scene and a camera. In 3D, TypeScript keeps the names of the objects you supply.

```ts
import { createApp3D, geometry } from 'zorzajs';

const app = await createApp3D(document.querySelector('canvas')!, {
  objects: { cube: { geometry: geometry.box(), material: { unlit: true, color: '#cb613f' } } },
});
await app.start(dt => { app.objects.cube.rotation.y += dt; });
```

`await app.start(update)` schedules drawing. The first update runs on the next animation frame. Use `app.stop()` to pause, including while a 2D scene is preparing. Call `app.destroy()` to release the engine and its scenes.

## Upgrade from 0.8.1

With `ResizeObserver`, a visible 2D canvas now uses its CSS content size when engine creation finishes. If you positioned a camera using the canvas width and height attributes before the first observer callback, check the [initial viewport](../reference/api/2d.md#engine). Manual resizing remains available.

The original `createEngine` and `createEngine2D` entry points still support custom scene setup and frame scheduling. Use them for a game with its own loop or multiple views.

## Keep the scene from a glTF file

Choose a zero-based scene and request the metadata you need. This command packs the second scene and keeps the scalar key `tag`.

```sh
npx zorzajs pack door.glb --scene 1 --authored --extra tag --out door.bin
```

Use [`authoredCameras` and `addAuthoredModel`](../reference/api/pack-reader.md#authored-scenes) to restore cameras and place the model. A hidden parent hides its descendants from drawing and picking. You can show the branch again using its source node index. Points and lines use a separate API.

For a JSON `.gltf` with external images or buffers, supply a [resource resolver](../guides/json-gltf.md) to `glbFromGltf` from `zorzajs/pack`. The converter accepts data URIs, a byte limit and an abort signal. The browser packer remains experimental.

The importer preserves material variant names and bindings with the scene metadata. Rendering still uses the default material. Selecting or resetting a variant at runtime is outside this release.
