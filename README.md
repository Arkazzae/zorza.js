# Zorza.js

A WebGPU game engine for the web, written in TypeScript with no dependencies.

> **Early development.** The source is being moved into this repository and nothing has been released yet. The API will change.

## Design

Zorza is built for games, around a few rules:

- **No allocation in the frame loop.** State lives in typed arrays sized at load time, which keeps garbage collection out of the frame.
- **No shader compilation after loading.** Every pipeline exists before the first frame.
- **Work is done ahead of time.** Assets are converted to a binary pack whose buffers go to the GPU as they are, with nothing to parse in the browser.
- **Cost follows what is visible and what changed,** not the size of the scene.
- **No dependencies.** No runtime or build-time packages, and no WebAssembly.

## What is in it

| Module | State |
| --- | --- |
| Rendering: forward HDR, PBR materials, instancing, culled static geometry | working |
| Asset packs and a glTF converter | working |
| Audio: buses, spatial sound, music, dialogue | working |
| Shadows, clustered lights, post-processing | in progress |
| Physics: 3D rigid bodies with a deterministic step | in progress |
| Animation: clips, blending, IK, spring bones | in progress |
| Input: action mapping for keyboard, pointer, gamepad and touch | in progress |

Each module can be used on its own. Physics and audio do not need the renderer.

## Performance

Zorza is measured against three.js, Babylon.js and PlayCanvas on the same scenes and the same hardware. The results will be published here once the suite is complete, including the scenes where Zorza loses.

## Requirements

A browser with WebGPU. A reduced WebGL 2 mode for older browsers is planned.

## Install

```sh
npm install zorzajs
```

The package currently only reserves the name. The first usable version will be `0.1.0`.

## Name

*Zorza* is Polish for aurora.

## License

[MIT](LICENSE)
