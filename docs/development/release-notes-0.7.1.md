# Zorza.js 0.7.1 release notes

[Upgrade from 0.7.0](#changes-for-existing-scenes) · [Verification record](status-0.7.1.md) · [Previous release](release-notes-0.7.0.md)

Use a height map to change a static mesh's silhouette at load time, share one UV adjustment across material maps, or fade refraction near the edge of a camera view. Existing asset packs work unchanged. The fixes below apply to existing scenes automatically.

## Install

```sh
npm install zorzajs@0.7.1
```

If your project already accepts `^0.7.0`, run `npm update zorzajs` and check your lockfile for 0.7.1.

## Try a local build

From a clean source checkout with development dependencies installed, build and check the package. The second command keeps the tested tarball in the specified directory.

```sh
node tools/build-package.ts
node tools/check-package.ts --out .shots/package-071
```

In a separate test project, replace the path below with the path to that tarball. This leaves the project's manifest and lockfile unchanged.

```sh
npm install --no-save --package-lock=false /path/to/zorzajs-0.7.1.tgz
```

For registry installs, see [Installing](../start/installing.md). Check the version in the lockfile when comparing with the [Eclipse reference flight](https://zorza-eclipse.vercel.app/?lightning=0), whose deployment can change independently of the engine.

## Changes for existing scenes

- WebGL 2 emits only the helpers reachable from each shader stage. A wind vertex hook can now coexist with a fragment helper that takes derivatives. A derivative on the vertex path fails validation before GPU compilation. Missing hook descriptions and conflicts with generated shader symbols also fail at registration.
- Camera and shadow culling account for the displacement of the materials assigned to each instance. A rain emitter with a large displacement leaves adjacent rocks' bounds unchanged. WebGL 2 includes the last static instance when fitting shadows.
- Reentering a streamed area on WebGPU can reuse a retired mesh row. Static draws now follow the actual row assigned by the allocator. A repeated high → low → high terrain switch reproduces the old missing draw.
- Animation graph conditions now parse long inputs without excessive backtracking. The clip sampler validates track indices before updating cursors. Both fixes apply automatically, including when a JavaScript caller supplies a clip directly.
- Other [compatibility fixes](status-0.7.1.md#source-and-compatibility) cover input, shader validation, 2D drawing order, UI handles, inverse kinematics and continuous collision detection.
- After a failed or concurrent scene load, WebGPU can prepare the remaining shadow variants and fill missing entries on retry. WebGL 2 shares the resolved scene description with its editor. HDR baking and morph storage load with the features that need them.

## Giving a surface a silhouette

Use [`tessellate`](../reference/api/content-and-geometry.md#tessellation-and-height-displacement) during loading on static meshes. It produces ordinary mesh inputs, so the same shape reaches the shadow, depth and colour passes on both backends. Height and scale are independent of texture colour space.

```ts
import { plane, tessellate, buildMesh } from 'zorzajs/geometry';

const bank = buildMesh(tessellate({ name: 'bank', ...plane(8, 4, 8, 4) }, {
  levels: 3, maxEdgeLength: 0.22, maxTriangles: 4096,
  region: [-2, -2, -1, 2, 2, 1],
  displacement: {
    width: 3, height: 2, data: new Uint8Array([128, 255, 128, 128, 192, 128]),
    address: 'clamp', reference: 128 / 255, scale: 0.2,
  },
}));
```

The box limits edge subdivision in local coordinates. Displacement still applies across the mesh. Use the same positions and input normals at the two sides of a smooth UV seam. Set a triangle budget before processing large scans. A model that is already skinned needs a separate preparation path. See the [silhouette test](../../examples/tessellation-check/main.ts).

For finer detail, opt in to the experimental [surface frame](../reference/api/shaders-and-hooks.md#portable-shader-hooks) with `surfaceFrame: true` and implement `adjustUv`. The [relief example](../../examples/parallax-check/parallax.ts) uses one height lookup sequence for all stock PBR maps. The view and tangent basis come from the active camera. Preserve the shared UV layout and use the original UV on degenerate charts. Keep alpha masks on the original sampling path.

## Lighting, glass and cameras

| To use | Migration from 0.7.0 |
| --- | --- |
| [Stretched instances](../reference/api/engine-and-scene.md) | For per-axis scaling confined to static placements, set `stretch: 'static'`. Dynamic instances then use uniform scale. Keep `stretch: true` or list the meshes for runtime scale changes. Remove the corresponding scale from the hook and keep `maxDisplacement` in mesh units. Check winding, motion, shadows and bounds. |
| [Indirect diffuse light](../reference/api/gi.md) | Set `receiveIrradianceGrid: true` on eligible lit hooks. Remove any previous manual contribution from those materials to avoid double lighting. Supply a single grid as before or use up to four regions with IDs, fades and overlap weights. Check the scene's receiver capabilities. |
| [Water at a screen edge](../reference/api/content-and-geometry.md) | Try `glass.refractionEdgeFade: 0.06`. Remove camera-dependent thickness reductions after comparing at grazing angles. Keep physical thickness for absorption. Foam and animated overlays remain application draws. |
| [Narrow lights in fog](../reference/api/volumes-and-atmosphere.md#volumetric-media) | Try `localLights: true, localLightSteps: 24` on the affected field and compare with 64 samples. Omit the sample count to retain the previous tier cadence. |
| [Portal transitions](../reference/api/engine-and-scene.md#camera-views-and-portals) | Compare both target dimensions with `engine.caps.viewTargetMaxSize`. Zero means unavailable. Cut history explicitly on a discontinuity. A prepared list can alternate with a continuous single-camera shot. |
| [Application timing](../reference/stats.md) | Keep the normal animation loop by default. For manual back-pressure, call `await engine.prepareFrameQueue?.()`, check availability and handle a refused draw. Attribute a delayed GPU result to `gpuSampleFrame` and `gpuSampleView`. Keep missing times empty. |

The frame queue, diffuse GI, surface frame and volumetric media are experimental and opt-in. The [terrain selector](../../bench/cluster-lod/README.md), [temporal comparison](../../examples/flight-check/README.md), [screen helpers](screens-0.7.1.md) and [weather alternatives](../../examples/weather-check/README.md) remain experiments. They add no automatic passes to existing scenes. Startup byte counts and timings from individual runs do not establish a general frame-rate improvement.
