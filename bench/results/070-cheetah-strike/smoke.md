# Cheetah Strike smoke and frame composition

The isolated render fixture targets the public package. It uses synthetic occupancy and original test geometry, so it needs no game assets or gameplay modules. The audited renderer is Cheetah Strike `7202f094`. The real renderer supplies an X-fast R8 grid, 53 × 21 × 53, with 0.4 m voxels. Its texture origin starts half a voxel before the first cell centre. The fixture applies the same separable `[1 2 1] / 4` smoothing and maps the first cell centre to the installed engine's volume centre and half extents. A direct run of the game's smoothing function produced the same bytes from the fixture's synthetic occupancy. [Voxel layout](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/smoke-volume.js) · [Texture upload and smoothing](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/render/volsmoke.js)

## Original frame order and adaptation

| Original game path | Installed-package check and limit |
| --- | --- |
| The map's first draw invokes a separate 3D skybox scene with a copied camera pose and extended clip range, then clears depth ahead of the opaque world. With AO enabled, the AO beauty target supplies world depth. Otherwise the composer's read buffer supplies it. | The fixture uses one scene with an opaque wall and a depth-clipped volume. The original map, 3D skybox with depth reset and AO depth transfer remain outside the pilot. [Skybox camera and depth reset](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/cs2/skybox3d.js#L164) |
| Smoke marches through smoothed occupancy in a half-resolution HDR target. It clips the ray at opaque scene depth, composites premultiplied output, and handles a camera inside the smoke bounds. | Zorza uploads the packed R8 grid and uses its volume and depth composite. The fixture covers the occluding wall and an inside perspective camera. The Three.js shader's animated edge distortion, bespoke self-lighting and density masking remain game-specific. |
| `SmokePass` draws transparent FX after smoke. In the AO path it copies the beauty depth into the composite target first. The game accounts for smoke attenuation separately when preparing its effects. | The fixture verifies alpha and additive markers in front, inside and behind the volume and behind the opaque wall. Marks opt into `volumeFade` when the selected tier supports it. The forced SDR run checks its declared capability and same-depth ordering. |
| `ViewmodelPass` clears depth in the same HDR target and draws with its separate foreground camera before tone mapping. | The optional composition probe uses a transparent engine canvas and an independent projection and depth buffer for the weapon. It controls the weapon FOV and depth order and verifies that the weapon covers the world wall and smoke-attenuated FX. The shared HDR colour target and in-place depth reset remain integration gaps. |
| The map-specific CS2 exposure, curve, bloom and LUT or the fallback ACES output follows the weapon. Optional optical sight, Draft backdrop blur and SMAA follow output. | The additional probe switches the ordinary Zorza world output between no tone mapping and ACES. It uses display-space composition, so it leaves shared exposure and bloom, the map's grading, optical sight, Draft backdrop blur and SMAA outside the test. |
| ESP draws to the game's separate 2D overlay after the composer, and the HTML HUD is updated after that. Post-composer UI also includes scope and flash overlays. | A Canvas2D HUD marker is drawn over both cameras and retains its colour when the world's tone mapping changes. The game's ESP, DOM HUD, scope and flash overlays, and input are outside the test. |

[Original composer and cameras](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/render/renderer.js#L439) · [Smoke and transparent FX depth](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/render/volsmoke.js#L425) · [Foreground depth reset](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/render/cs2post.js#L146) · [ESP and HUD order](https://github.com/Arkazzae/stellar-activities-registry/blob/7202f094/cheetah-strike/src/main.js#L2905)

The public camera-view API resolves scene-linear colour to an optional texture or outputs a view into a canvas rectangle. It gives each view its own depth and targets. It offers no mode to load the previous view's HDR colour and reset only its depth in place. The fixture therefore uses separate engine canvases to test visible ordering independently of the exact Three.js HDR operation. [Public camera views](../../../src/engine.ts#L139) · [WebGPU view targets](../../../src/render/views-webgpu.ts#L14) · [WebGL 2 view targets](../../../src/render/gl/views-gl.ts#L9)

The existing engine fixture has separate coverage for directional and clustered lights, glass and particle fading. This pilot instead checks the game's grid dimensions and texture address convention in an installed consumer. [Shared volume fixture](../../../examples/volume-check/main.ts) · [Build and launch steps](../../volume/cheetah-smoke/README.md)

## Hardware probes

Chrome 158.0.8127.107 on h3 used the installed `zorzajs@0.7.0-dev` package built from `29b6570`. Forced hardware WebGPU, WebGL 2 HDR and WebGL 2 with float colour disabled each passed eleven checks, with zero GPU errors and late compiles. The renderer uploaded 58,989 R8 bytes once after the density write and no further density bytes on the next frame.

| Probe | WebGPU | WebGL 2 HDR | WebGL 2 SDR |
| --- | ---: | ---: | ---: |
| Wall red with smoke behind it / empty reference | 89 / 89 | 89 / 89 | 89 / 89 |
| Visible smoke red outside / inside | 177 / 163 | 177 / 163 | 177 / 163 |
| Alpha marker blue in front / inside / behind | 155 / 119 / 99 | 156 / 119 / 99 | 183 / 183 / 183 |
| Additive marker blue in front / inside / behind | 160 / 121 / 99 | 161 / 122 / 100 | 216 / 216 / 216 |

The SDR tier composites smoke before the markers and reports no depth-aware FX fade. All three paths still depth-tested markers against the opaque wall. Destroying the scene released the density, mesh buffers and scene-owned volume targets. Engine-level targets and common textures remained until engine teardown. The captured panels show the occluding wall, camera inside, and alpha marker overlap from left to right. These are correctness diagnostics. [Raw probes and source digests](smoke.json) · [WebGPU](smoke-webgpu.png) · [WebGL 2 HDR](smoke-webgl2.png) · [WebGL 2 SDR](smoke-webgl2-sdr.png)

On Apple M5, the installed tarball from `34bb523` passed all 11 checks on each of WebGPU, WebGL 2 HDR and forced WebGL 2 SDR. All three launches reported zero GPU errors and late compiles. [Mac captures and package digest](smoke-m5.json)

## Weapon and UI composition on h3

The public `zorzajs@0.7.0-dev` tarball from `1cc968eb` ran the composition fixture from `7fc2398` in Chrome 158.0.8127.107 on the Radeon AI Pro R9700. The output was 768 × 192 at DPR 1, with three 256 × 192 panels. Forced WebGPU, WebGL 2 HDR and WebGL 2 SDR each passed all 16 checks, including the 11 smoke checks. Both engine instances reported zero GPU errors and late compiles. Destroying the weapon engine reduced its buffer, texture and target counters to zero in all three launches. [Raw pixel probes, package digest and hardware](composition-h3.json)

| Pixel probe (8-bit channel values) | WebGPU | WebGL 2 HDR | WebGL 2 SDR |
| --- | ---: | ---: | ---: |
| Weapon alpha over the wall, 90° / 30° vertical FOV | 0 / 255 | 0 / 255 | 0 / 255 |
| Weapon green, small marker behind / in front of large marker | 39 / 211 | 39 / 211 | 38 / 209 |
| World blue at the overlap, FX off / on / covered by weapon | 79 / 119 / 39 | 80 / 119 / 39 | 79 / 183 / 39 |
| Exposed world red, tone mapping off / ACES | 177 / 154 | 177 / 154 | 177 / 154 |
| HUD RGBA with either world tone setting | 255, 64, 224, 255 | 255, 64, 224, 255 | 255, 64, 224, 255 |

The captures show the graded world, the independent weapon output and the composited UI, in that order. [WebGPU](composition-webgpu.png) · [WebGL 2 HDR](composition-webgl2.png) · [WebGL 2 SDR](composition-webgl2-sdr.png) · [Reproduction steps](../../volume/cheetah-smoke/README.md)
