# Troubleshooting

Quick fixes for the most common setup, rendering, asset, and sandbox errors.

If the installed package prints a short code such as `ZEK65WU`, look up the code in the [error table](../reference/errors.md) for your package version. Read the values after the code in order, starting at `{0}`. For an older package, open its [release tag](https://github.com/Arkazzae/zorza.js/tags) and navigate to `docs/reference/errors.md`. Production builds print codes. The Vite dev server and `node --conditions=development` load the package's development copy, which prints the full message ([Error messages](../start/installing.md#error-messages)).

## WebGPU & startup errors

| Error / symptom | Cause & fix |
| --- | --- |
| `insecure-context` / `navigator.gpu is missing` on HTTP | Browsers expose WebGPU only on `https://` or `localhost`. Serve locally on `localhost` and over HTTPS in production. |
| `no-adapter` on Linux headless Chrome | Plain headless Chrome on Linux has no hardware Vulkan WebGPU adapter. Run via `tools/chrome-gamescope.sh` ([GPU testing](../development/gpu-testing.md)). |
| `adapter.fallback === true` (very slow rendering) | Browser fell back to software rasterization (SwiftShader). Enable hardware acceleration and update GPU drivers. |
| `createEngine` fails on a destroyed canvas | Do not reuse a canvas whose `engine.destroy()` was called without creating a fresh engine; inspect `checkSupport()` before startup. |

## Scene & handle errors

| Error / symptom | Cause & fix |
| --- | --- |
| `spawn` throws on a mesh that exists in `content.meshes` | Single-placement static meshes are merged into chunk geometry and not uploaded separately. Pass `keepMergedSources: true` in `SceneOptions` or remove the static placement. |
| An error starting `setScale:` names a mesh (from `setScale`, `setTransform`, `spawn`, `attach` or `setAttachmentOffset`) | Per-axis or negative scales require listing that mesh in `SceneOptions.stretch: ['meshName']` (or `true`). |
| `setMaterial` or `spawn({ materials })` throws about UV mismatch | A material whose glTF transform was baked into a specific mesh's vertices cannot be swapped onto unrelated geometry. |
| `setTransform` / `setTint` silently does nothing | The handle is dead (already despawned or scene destroyed). Check `scene.isAlive(handle)` or store `scene.handleEpoch(handle)` across long periods of heavy churn. |
| Direct writes to `scene.transforms` stop working after more spawns | Buffer growth replaces the `Float32Array` view. Always re-read `scene.transforms` (and `scene.stretch` / `scene.joints`) after calling `spawn` or `allocateJoints`. |
| Skinned or morphed mesh pops out of view while still on screen | Animation, IK, springs, or large morph weights pushed vertices outside the mesh's bind/clip culling box. Widen `MeshDesc.boundsMin` and `boundsMax` before `createScene`. |
| `stats.lateCompiles > 0` | A shader or pipeline compiled after frame 1. Declare fog, particles, stretch meshes, and all materials up front in `createScene`. |

```ts
// Common scene options that prevent spawn/scale errors:
const scene = await engine.createScene(content, {
  keepMergedSources: true,      // allow spawning meshes also placed in content.statics
  stretch: ['crate', 'door'],   // allow per-axis or negative scales on named meshes
});

// Always re-read typed-array views after spawn() or allocateJoints() grows buffers:
const handle = scene.spawn('crate');
const transforms = scene.transforms;
```

## Assets, textures, and colors

| Symptom | Cause & fix |
| --- | --- |
| Colors look washed out or too dark | All material factors, lights, tints, fog, and `clearColor` are **linear** RGB. Convert sRGB hex colors with `color.fromHex(out, 0xRRGGBB)`. |
| Textures appear upside down | Zorza uses glTF top-left UV origin (`flipY` is never applied). Built-in `geometry.*` primitives handle this automatically; custom three.js UVs need `v = 1 - v`. |
| `npx zorzajs pack` refuses a `.glb` | Check the error: external/data URIs, or unsupported `extensionsRequired` are rejected. Re-export as a standard GLB with embedded PNG/JPEG/WebP textures (meshopt-compressed buffers, Draco-compressed primitives and KTX2/Basis textures are read). A KTX2/Basis error names the image: a cube map, texture array, 3D texture or animation is refused. A meshopt error names the buffer view whose stream is broken, a Draco error the primitive. Re-export it. |
| `npx zorzajs pack` succeeded, but ambient occlusion or a material extension is missing | Check stderr warnings and `PackContent.warnings`. Separate occlusion and metallic-roughness maps must be packed into one ORM image (R=O, G=R, B=M), and unsupported optional extensions are skipped with a warning. A clear coat is drawn on both backends. |
| 2D canvas procedural textures are black in Linux `tools/shot.ts` | Accelerated 2D canvases read back as transparent black under headless Vulkan/gamescope. Pass `{ willReadFrequently: true }` to `canvas.getContext('2d', ...)`. |

## Physics & determinism

| Symptom | Cause & fix |
| --- | --- |
| Physics boxes look half or twice the rendered size | Pass the same full width, height and depth to `boxShape` and `geometry.box`. |
| Physics replay diverges between Node and Chrome | Native `Math.sin`/`Math.cos` differ by 1 ULP across JS engines. Build initial rotations with `axisAngle()` from `zorzajs/physics` instead of `Math.sin`/`Math.cos`. |
| Fast thin object tunnels through a wall | Enable `ccd: true` on `BodyDef` (or `world.setBullet(body, true)`). |

## Sandbox / embed & TypeScript issues

| Error / symptom | Cause & fix |
| --- | --- |
| Asset `fetch()` fails in `tools/serve.ts --mode opaque` | Hard-coded `/assets/...` paths break under launch-keyed bases, and custom headers trigger rejected CORS preflights. Use `new URL('./file.bin', import.meta.url).href` with no custom headers. |
| `TS` errors on WebGPU types or duplicate declarations | Use TypeScript 5.7.2+ with `"DOM"` in `compilerOptions.lib`. On TypeScript 5.x, install `@webgpu/types` and add `"@webgpu/types"` to `compilerOptions.types`; on TypeScript 6.0+, WebGPU types are built into `lib.dom`, so remove `@webgpu/types`. |
| `node tools/build.ts` rejects TypeScript syntax | Only erasable TypeScript is allowed inside this repository (no `enum`, `namespace`, parameter properties, or decorators). |

```ts
// Safe relative URL inside opaque-origin sandbox iframes (no custom headers):
const packUrl = new URL('./world.bin', import.meta.url).href;
const pack = await fetchPackStream(packUrl);
```
