# RFC 23: Ambient light and reflection environments (`src/render/`, `shaders/`)

Pieces `A1–A5` are built; `A6`, dynamic environments, is planned. The design has six pieces (`A1–A6`), backed by a Node CPU prototype verified against three.js 0.187 and Babylon.js 9.38. A1 is built and described in [Rendering pipeline internals](../architecture/rendering-pipeline.md#ambient-light-23-piece-a1). A2 (`parseRgbe`) and A3's static GPU path accept equirectangular images and cubemaps. A4 adds the five [ambient and HDR quality cases](../../bench/quality/README.md#ambient-and-hdr-lighting) and the opt-in frame benchmark. A5's energy-compensated BRDF runs on the custom environment path. A6 covers dynamic environments.

## Design decisions

### 1. Hemisphere ambient (`scene.ambient`, `SceneOptions.ambient`)

A live record `{ sky, ground, intensity = 0, direction = [0, 1, 0] }` matches three.js's formula `E(n) = intensity * mix(ground, sky, 0.5 * (n · d) + 0.5)`. It contributes diffuse light only (no specular or shadows) and is skipped on lightmapped instances. Because it folds into the per-scene ambient cube, it adds zero forward shader cost and uses zero feature-word bits.

As built in A1 (the RFC did not say): `sky` and `ground` default to white, three.js's defaults, and `direction` takes any non-zero length and is normalised. Bad values (a negative or non-finite colour or intensity, a zero direction) in `SceneOptions.ambient` make `createScene` throw naming the field. A bad write to the live record never throws in a frame (ARCHITECTURE §1): the cube keeps its last valid light and the problem, naming the field and value, is reported once per bad record through `EngineOptions.onError` (else the console), and the next valid write applies. The record's arrays can't be replaced, so a frame's check only ever reads numbers.

### 2. Per-scene `16²` `rgba16float` ambient cube (`12 KiB`, Group 0 binding 10)

Each texel stores `texel(d) = envIntensity * envIrradiance(d) + E(d) / π`. A 6-face ambient render pass updates the cube at scene build and only on frames where `envIntensity`, `scene.ambient`, or `env.version` changes. `frame.time.w` flags whether ambient or environment light is active, so `envIntensity === 0` with no hemisphere skips both cubemap lookups completely.

As built in A1: the scene's first frame makes the cube instead of the scene build (every viewer scene and the bench set `envIntensity` after `createScene`, so a build-time pass would always be redone), and no pass runs while the cube would be black, so the quality suite and the bench make none. The pass reads the irradiance cube through a nearest sampler (exactly its texel), interpolates each texel's unnormalised face direction across the triangle, and has GPU timer slot 7 (`stats.gpuMs.ambient`). Lit particles (§18) read the ambient cube too, under the same flag, so a hemisphere lights smoke as it lights the ground. Including the `rgba16float` rounding, the hemisphere stored at 16² measured within 1.14 % of the formula at worst (the prototype's 1.13 % without it; 3.6 % at 8²).

Against exact cosine convolution in the prototype, the `16²` cube measured `0.07–0.19` mean and `0.7–5.4` max error (out of 255), compared to `8.2–26.2` mean / `20.8–75.4` max for the current 1×1 fallback and `0.25–7.5` mean / `2–29.4` max for SH9.

### 3. Engine `Environment` objects (compute-free GPU render passes)

The static API exposes `await engine.createEnvironment(source, { size?, rotation?, maxRadiance? })`, `engine.defaultEnvironment`, and `SceneOptions.environment`. Sources are top-down equirectangular images or six square cube faces in WebGPU order. Both accept linear RGB floats or sRGB RGBA bytes. `parseRgbe` decodes `.hdr` into the same linear image shape. The engine retains the GPU maps while a scene loads or uses them. Calls to `env.destroy()` throw while the maps are in use. Call it after destroying the scenes to release both cubes. The scene's existing `envIntensity` controls both contributions, and the static draw bundles bind the selected environment when the scene loads.

The specular cube mip pyramid runs from `S` down to `8²` (`K = log2(S) - 3`, `r_k = 2^(k - K)`). For `r_k ≥ 0.2`, prefiltering integrates all texels of the `32²` source mip (`3,072` samples, `0.06–0.41%` error). For `r_k < 0.2`, it switches to 512-sample Hammersley filtered importance sampling (`0.85–1.5%` error). The `16²` irradiance cube reuses the same pass at `α = 1`, and the forward lookup evaluates `lod = K + 0.25 * log2(min(α² + k / κ, 1))` with `K` packed in `frame.exposure.z`.

The tier knob `environmentSize` defaults to `64` on `low`, `128` on `medium`, and `256` on `high` and `ultra`. The existing studio stays at `32` with its original pixels and roughness lookup. Environment pipelines compile on the first custom bake, whose reprojection textures and buffers are released after submission. A6 adds `dynamic: true` and `env.update(source)` (for [RFC 17](17-atmosphere.md) skies) with a retained source and double-buffered cubes, updating one face per frame plus budgeted mips before swapping atomically. Room and outdoor presets and [background hooks](20-custom-shaders.md) can provide additional sources over the same input conventions.

### 4. Energy-compensated environment BRDF

Custom environments share an engine-wide `64² rgba16float` (32 KiB) GGX table storing the directional albedo `E` and the grazing Fresnel share `B`. The first custom bake integrates both on the GPU with 2,048 visible-normal samples per texel. The lookup uses `sqrt(N·V)` to give grazing angles more resolution. The analytic direct-light fit remains in the direct BRDF.

The single-scattering term weights the sharp prefilter by `F0 * (E - B) + F90 * B`. The multiple-scattering term weights cosine-convolved environment radiance sampled along the normal. It approximates repeated bounces using the average Fresnel reflectance and the fraction `1 - E` of energy available for the next bounce. The diffuse term keeps the dielectric's remaining energy and applies it to the scene's ambient cube or lightmap. [Fdez-Agüera, A Multiple-Scattering Microfacet Model for Real-Time Image-Based Lighting](https://jcgt.org/published/0008/01/03/)

### 5. Compatibility tier

The WebGL 2 compat path uses standard render-to-cube-face-level passes and `textureLod`, adding one fragment texture unit (10 of 16 when specular is active). If `EXT_color_buffer_float` isn't available, it falls back to CPU prefiltering at size `64`.

## Verification and open items

### Shared source

The comparison feeds the same decoded HDR pixels to Zorza and Three.js WebGL with matching orientation and intensity. A fixed camera and exposure isolate the specular and diffuse response of three material probes. Uniform radiance removes spatial variation from the input. The [GPU example](../development/gpu-testing.md#example-test-pages-examples) also exercises cubemap orientation and rotation. Unit tests cover resource ownership across scene loads and two engines.

Shared-source runs at 960×540 in Chrome 158 on Apple Metal measured mean absolute display RGB error against Three.js r187 WebGL over the sphere interiors.

| Source | Rough dielectric | Glossy metal | Rough metal |
| --- | ---: | ---: | ---: |
| HDR panorama | 0.49 | 0.58 | 1.41 |
| Uniform HDR radiance `(2, 1, 0.5)` | 0.00 | 0.67 | 0.35 |
| HDR panorama with 0.75 rad yaw | 0.52 | 0.56 | 0.86 |

The A5 white furnace reads linear `rgba16float` scene colour. For unit radiance and a white metal, 24 combinations of roughness (0.045 through 1) and view cosine (0.05 through 1) read exactly 1 in every channel. C7 reproduced this result and rendered a rotated cubemap on the low tier and refractive glass under the custom HDR panorama on the high tier. Both scenes reported zero GPU errors and late compilations. At roughness 1 the earlier shader read 0.450. [Reproduction commands](../../bench/quality/README.md#shared-environment)

#### Terrain control

The [terrain fixture](../../bench/quality/README.md#terrain-comparison-for-050) uses shared textures on flat surfaces at two distances. It reads linear colour before adding fog. A supplied panorama or a uniform HDR source provides the environment control.

The custom environment samples its specular mip along `normalize(mix(reflect(-V, N), N, roughness⁴))`. Material roughness steers the direction and the normal footprint widens the mip selection.

Display fog uses `rgba16float` for working colours. At mid-range sRGB values, the compact HDR attachment quantizes the blue channel in roughly four 8-bit steps. The partial-fog run uses procedural textures and the same fog density in Zorza and Three.js r187 WebGL.

| Zorza fog space | Near grass | Near soil | Far grass | Far soil |
| --- | ---: | ---: | ---: | ---: |
| HDR | 38.83 | 42.93 | 64.11 | 68.86 |
| sRGB | 0.21 | 0.23 | 0.27 | 0.25 |

Both fog modes match the reference at the fully fogged endpoint `(205, 230, 245)`. [Fog API](../reference/api/scene-options.md#fog)

A1 was verified in `scene=daylight`, a hemisphere over the city of `scene=sun`. A4 extends the quality suite with the same sphere grid and a deterministic 1024×512 Radiance sky.

| Case | Zorza vs three.js mean / worst tile | Zorza vs Babylon.js mean / worst tile | Suite verdict |
| --- | ---: | ---: | --- |
| `HemisphereOnly` | 0.41 / 0.52 | 1.40 / 2.30 | Agrees |
| `EnvironmentDiffuse` | 0.46 / 0.69 | 5.37 / 9.04 | Reference disagreement |
| `EnvironmentSpecular` | 1.52 / 4.13 | 8.58 / 19.49 | Reference disagreement |
| `EnvironmentAndLights` | 1.43 / 4.40 | 6.04 / 20.48 | Reference disagreement |
| `EnvironmentOrientation` | 1.69 / 3.95 | 8.36 / 20.50 | Reference disagreement |

The 1280×960 run used Chrome 158 on Apple M5, three.js r187 WebGPU and Babylon.js 9.38 WebGPU. The calibrated limits were 3.86 mean and 13.29 worst tile in display RGB. Changing yaw by 90° changed mean covered RGB by 10.61, 10.36 and 9.56 for Zorza, three.js and Babylon.js. The six glass control cases retained identical RGB hashes across all three engines compared with the C6 run.

The [`ibl=1` frame variant](../../bench/README.md#hdr-lighting-in-the-frame-benchmark) rendered `static10k` in Zorza, three.js, Babylon.js and PlayCanvas on WebGPU. The `ibl=0` Zorza frame at 960×540 matched C6 pixel for pixel. The machine was on battery during the smoke runs, and the timing harness flagged all runs as dirty. The A4 tests detected eight injected faults in case isolation, HDR orientation, intensity or background behaviour. Environment lifetime tests also verify retry after invalid input, validation failure in the map bake and validation failure in the shared BRDF bake.

Open items include the roughness-to-LOD mapping on harsh HDR peaks, tuning the default studio, swapping the BRDF table for an analytic fit if measurements warrant it, compact texture formats, background blurriness, and pack-time prefiltering.
