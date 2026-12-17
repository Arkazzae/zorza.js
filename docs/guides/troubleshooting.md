# Troubleshooting

Find what you see in the first column. The second column says how to confirm the cause, and the third what to change.

Start with `checkSupport()` when the engine does not start or runs slowly. It names the problem before you create an engine:

```ts
import { checkSupport } from 'zorzajs';

const support = await checkSupport();
console.log(support.status, support.message); // 'ok', 'fallback-adapter', 'insecure-context', 'no-webgpu' or 'no-adapter'
```

A production build prints a short code, the values and a link, such as `EngineError: ZEW5LEC crate https://…#zew5lec`. Open the link, or look the code up in the [error table](../reference/errors.md). The values fill `{0}`, `{1}` and so on, in order. The Vite dev server and `node --conditions=development` print the full message instead ([Error messages](../start/installing.md#error-messages)).

## WebGPU & startup errors

| What you see | How to confirm | What to change |
| --- | --- | --- |
| On an `http://` page, `engine.backend` is `'webgl2'`, or `createEngine` with `backend: 'webgpu'` throws | `checkSupport()` returns status `'insecure-context'` | Serve the page from `localhost` while you develop and over `https://` in production. Browsers offer WebGPU only there. |
| In headless Chrome on Linux, `engine.backend` is `'webgl2'`, or a `'webgpu'` start throws | `checkSupport()` returns status `'no-adapter'` | Plain headless Chrome on Linux has no hardware Vulkan adapter. Run Chrome under a compositor, such as the repository's `tools/chrome-gamescope.sh` ([GPU testing](../development/gpu-testing.md)). |
| `engine.backend` is `'webgl2'`, or a `'webgpu'` start throws, in an older browser | `checkSupport()` returns status `'no-webgpu'`: `navigator.gpu` is missing | Use a current browser with WebGPU switched on. |
| Frames are very slow | `checkSupport()` returns status `'fallback-adapter'`, or `engine.caps.isFallbackAdapter` is `true` | The browser draws in software. Turn on hardware acceleration in the browser settings and update the GPU driver. |
| `createEngine` throws on a canvas an earlier engine used | The message says a canvas keeps the first context type it was given: WebGPU or WebGL 2 | Create a new `<canvas>` for every new engine, also after `engine.destroy()` and when you change `backend`. |

## Scene & handle errors

| What you see | How to confirm | What to change |
| --- | --- | --- |
| `spawn` throws on a mesh that is in `content.meshes` | The message says "was merged into static geometry and not uploaded" | Pass `keepMergedSources: true` to `createScene`, or remove the mesh's only static placement. |
| An error starting `setScale:` names a mesh | The message says "unequal or negative components need the mesh listed in SceneOptions.stretch" | List the mesh in `stretch: ['meshName']` (or pass `true`) in `createScene`. `setScale`, `setTransform`, `spawn`, `attach` and `setAttachmentOffset` all check this. |
| `setMaterial` or `spawn({ materials })` throws "so its textures would be misplaced here" | The message says the texture transform was written into the UVs of one material's geometry | Swap only between materials packed with the same texture transform, or remove the rotation or mirroring from the texture transform in your exporter. |
| `setTransform` or `setTint` does nothing | `scene.isAlive(handle)` is `false`: the instance was despawned or the scene destroyed | Drop handles of things you despawn. For a handle you keep for long, store `scene.handleEpoch(handle)` and test it with `scene.isAliveSince`. |
| Writes to `scene.transforms` stop showing after more spawns | `scene.transforms` is no longer the array you stored | Read `scene.transforms` again after `spawn` or `allocateJoints`; growth replaces the array. The same holds for `scene.stretch` and `scene.joints`. |
| A skinned or morphed mesh disappears while still on screen | It happens only in some poses: animation, IK, springs or large morph weights move vertices outside the culling box | Widen `MeshDesc.boundsMin` and `boundsMax` before `createScene`. |
| `engine.stats.lateCompiles` is above `0` | A shader or pipeline compiled after frame 1. Read the count after the first frames and again after an effect first shows | Declare fog, particles, stretch meshes and every material in `createScene`. |

```ts
const scene = await engine.createScene(content, {
  keepMergedSources: true,      // spawn meshes that are also placed in content.statics
  stretch: ['crate', 'door'],   // allow per-axis or negative scales on these meshes
});

const handle = scene.spawn('crate');
const transforms = scene.transforms; // read again after every spawn() or allocateJoints()
```

## Assets, textures, and colors

| What you see | How to confirm | What to change |
| --- | --- | --- |
| Colors look washed out or too dark | You passed sRGB values, such as a hex color from a design tool | Material factors, lights, tints, fog and `clearColor` are linear RGB. Convert with `color.fromHex(out, 0xRRGGBB)` from `zorzajs/core`. |
| Textures are upside down | The mesh is your own, with UVs from three.js or another bottom-left convention | Zorza uses the glTF top-left UV origin and never applies `flipY`. Write `v = 1 - v`; `geometry.*` primitives already use top-left. |
| `npx zorzajs pack` refuses a `.glb` | The error names what it refused | See [The packer refuses a GLB](#the-packer-refuses-a-glb). |
| `npx zorzajs pack` succeeds, but ambient occlusion or a material extension is missing | stderr `warning:` lines, or `PackContent.warnings` after loading | Pack occlusion and metallic-roughness into one ORM image (R occlusion, G roughness, B metallic). The packer skips unsupported optional extensions with a warning. |
| A 2D canvas texture is black in headless Chrome on Linux | It happens only under headless Vulkan or gamescope, where an accelerated 2D canvas reads back as transparent black | Pass `{ willReadFrequently: true }` to `canvas.getContext('2d', …)`. |

A clear coat is drawn on both backends.

## The packer refuses a GLB

The packer reads meshopt-compressed buffers, Draco-compressed primitives, and PNG, JPEG, WebP and KTX2/Basis textures. Its error names what it refused. Re-export from your tool as a GLB with embedded textures, then match the error:

| The error says | What to change |
| --- | --- |
| "external and data URIs are not supported" | Embed the buffers and images in the GLB. |
| "requires extension …, which the packer does not support" | The GLB lists it in `extensionsRequired`. Turn it off in the exporter. |
| A KTX2/Basis image "is a cube map", a texture array, a 3D texture or "an animation" | Export that image as one 2D texture. |
| It names a meshopt buffer view or a Draco primitive | The compressed stream is broken. Re-export it. |

## Physics & determinism

| What you see | How to confirm | What to change |
| --- | --- | --- |
| Physics boxes look half or twice the rendered size | Compare the numbers passed to `boxShape` and `geometry.box` | Pass the same full width, height and depth to both. |
| A physics replay diverges between Node and Chrome | Initial rotations come from `Math.sin` or `Math.cos`, which differ by 1 ULP between JavaScript engines | Build them with `axisAngle()` from `zorzajs/physics`. |
| A fast thin object passes through a wall | In one step it moves farther than its own thickness | Set `ccd: true` on its `BodyDef`, or call `world.setBullet(body, true)`. |

## Sandbox / embed & TypeScript issues

| What you see | How to confirm | What to change |
| --- | --- | --- |
| An asset fetch fails inside a portal's sandboxed iframe | The browser's Network panel shows a `/assets/...` path, or a CORS preflight caused by a custom header | Use `new URL('./file.bin', import.meta.url).href` with no custom headers ([Restrictive embeds](restrictive-embeds.md)). |
| TypeScript errors on WebGPU types, or duplicate declarations | Check the TypeScript version and `compilerOptions.types` | Use TypeScript 5.7.2 or later with `"DOM"` in `lib`. On 5.x, install `@webgpu/types` and list it in `types`. On 6.0 and later, remove `@webgpu/types`: `lib.dom` has the types. |
| In a clone of the repository, `node tools/build.ts` rejects TypeScript syntax | The code uses `enum`, `namespace`, parameter properties or decorators | Write only erasable TypeScript inside the repository. |

```ts
// A relative URL works inside an opaque-origin sandbox iframe. Send no custom headers.
const packUrl = new URL('./world.bin', import.meta.url).href;
const pack = await fetchPackStream(packUrl);
```
