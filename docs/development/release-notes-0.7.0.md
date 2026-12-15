# Zorza.js 0.7.0

See [Upgrading](#upgrading) for migration steps and [Performance qualification](#performance-qualification) for the limits of the hardware comparisons.

## What changed since 0.6.0

A simulation can keep a grid of numbers on the GPU and send just the cells that changed. The [two worlds example](../../examples/2d-worlds/README.md) shows how the same data drives a material view, a temperature view and a flow overlay. It also shows how to draw a minimap and capture a larger image.

[Watch Eclipse without lightning flashes](https://zorza-eclipse.vercel.app/?lightning=0) for a real-time 3D flight through a canyon and clouds. The [standard version](https://zorza-eclipse.vercel.app/) includes lightning flashes.

### Rendering a 2D world

- **Grid data.** Choose `r8`, `rg8`, `r16uint` or `r32float` for scalar and indexed textures. Use a colour map or a portable sprite hook to draw them. The default texture format remains sRGB `rgba8`. A [chunked surface](../reference/api/2d.md#chunked-surfaces) can cross texture pages and upload only dirty tiles.
- **Dynamic overlays.** Fill fixed-capacity shape batches with segments, arrows, discs or rings. Sprites, lines and shapes support alpha, additive and multiply blending. Emission can drive bloom. On HDR targets the first bloom pass applies the threshold to individual texels before downsampling. WebGL 2 can use an emission-only path when it cannot render into float colour targets.
- **Offscreen views.** Draw a scene into a texture, then sample it in a later pass. [Capture](../reference/api/2d.md#render-targets-and-capture) returns top-row-first sRGB RGBA8 bytes. The view keeps its framing when the output resolution changes. Use an encoder if you need a PNG.
- **Cameras and labels.** Fit a world rectangle, zoom about a pointer and clamp the camera to the world. [HTML anchors](../guides/attachments-and-anchors.md#2d-world-anchors) follow world points.

### Scenes and simulation

- Use [`camera.safeArea` and `frameBounds`](../guides/attachments-and-anchors.md#framing-a-selection-beside-a-panel) to frame a 3D selection beside a panel. Frame updates clamp a rectangle that extends past the view. A collapsed rectangle keeps one pixel at its near edge.
- Temporal antialiasing can now run on WebGL 2 when the required float targets are available. Check `engine.caps.taa` before budgeting for it. The option remains off by default. WebGL 2 tracks late links in the 2D variants and the moving-object pass.
- Editable scenes support camera views. A WebGPU scene edit can yield between slices of preparation. If the scene is destroyed or the edit is cancelled, the next checkpoint stops preparation. Work already issued to the browser can still take time to settle.
- [`Stepper` from `zorzajs/core`](../reference/api/modules.md#fixed-rate-stepping) advances your simulation at a fixed rate with a maximum step count, optional time budget, tempo, pause and single stepping. A pause requested inside the callback stops the remaining callbacks and retains the pending simulation time.
- Character controllers slide down steep slopes and respect the configured step height. An explicit material combine rule takes precedence over a default. Ray queries handle polygon and terrain vertices and shallow hits on rounded solids. Failed collider validation no longer leaves an extra body. Fast rotating bodies use a tighter collision bound.

## Upgrading

Install the 0.7.0 version explicitly after publication. A dependency range starting at `^0.6.0` stays on 0.6.x.

| If your game uses | What to check |
| --- | --- |
| Existing 2D sprites and lines | A scene without new declarations is ready immediately. |
| New 2D features | Declare shared resources and programs (`bloom`, `spriteHooks` and `renderTargets`) on the engine. Each scene selects its own `colorMaps`, `blendModes`, `emission` and `shapeBatches`. Await `scene.ready` before the first render or capture. A WebGL 2 hook must leave `bloomEmission` free. |
| Camera coordinates | `engine.fitCamera` uses the 2D viewport and takes padding in CSS pixels. `frameBounds` takes an explicit 3D view size and padding in output pixels. Set `camera.safeArea` in the same units. Recompute the rectangle when the layout changes. |
| Labels in a 2D view | Import `projectAnchors2D` and the shared anchor table helpers from `zorzajs`. Both projections use the same table and DOM bindings. Keep the 2D renderer import in `zorzajs/2d`. |
| An existing simulation clock | `Stepper` owns the accumulated time. Its `rate` is in steps per second. For a physics `timestep` in seconds use `rate = 1 / timestep`. Pass elapsed seconds to `advance` and call the fixed-step physics method in the callback. |
| Physics snapshots and replays | Collision results can change. Record new reference runs before comparing hashes across versions. |
| Error handling | Catch `EngineError` or `PackError` as appropriate. Production messages link to a versioned [error table](../reference/errors.md). A source file move preserves the code for an unchanged message. The table retains earlier anchors. |

## Performance qualification

The [limited review](../../bench/results/070-qualification.md#first-11-rows) covers 11 of 41 planned comparisons on Linux. WebGPU cameras passed. Variability in the control runs prevented a verdict for the other ten comparisons. The [seven supplementary results](../../bench/results/070-qualification.md#supplement) fall outside the review. The evidence does not establish a general speed advantage for the new APIs or timing parity with 0.6.0 for existing 2D scenes.

The separate [hardware checks](../../bench/results/070-gpu-preflight.md#full-hardware-rerun) passed all 114 cases. All 102 [reference images](../../bench/results/070-quality-preflight.md) matched the 0.6.0 renderer byte for byte.

## Features still under evaluation

**Diffuse GI is experimental.** The [`zorzajs/gi` producer](../reference/api/gi.md) computes a bounded diffuse irradiance grid on the CPU. Call `scene.updateIrradianceGrid` to copy a range of complete probes, including visibility when present, on either backend. Compared with early development builds, the bounce now includes the dielectric diffuse weight. The producer accepts up to 4,096 probes. Pass `start` and `count` from `gi.update()` to `scene.updateIrradianceGrid` as `firstProbe` and `probeCount`.

**Volumetric media are unqualified in 0.7.0.** The package includes density grids, shadows, local lights, glass interaction and volume packs. Use `scene.writeVolume` to replace the density bytes and `scene.writeVolumeRegion` to write a box of texels. These APIs may change in a later minor version. A 0.6.0 reader cannot read a pack with the new volume section. See the [volume reference](../reference/api/volumes-and-atmosphere.md#volumetric-media) and [diagnostic measurements](../../bench/results/070-volume-diagnostics.md).

## Follow-up work

The ray-query fixes address correctness. The traversal-order optimisation proposed in 0.6.0 remains open. The [esbuild goal of at most ten startup files](../../bench/results/060-size.md) also remains open. The minimal esbuild app at `38e18926` fetched 58 files on each backend in the first 30 frames. The package check measures [startup bytes under Vite](status-0.7.0.md#startup-downloads) separately. The full 3D comparison with three.js, Babylon.js and PlayCanvas follows this release.
