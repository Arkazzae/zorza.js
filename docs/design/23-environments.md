# RFC 23: Ambient light and reflection environments (`src/render/`, `shaders/`)

Planned as 6 pieces (`A1–A6`), backed by a full Node CPU prototype verified against three.js 0.187 and Babylon.js 9.38. Piece A1 (the hemisphere of decision 1 and the ambient cube of decision 2, over the built-in studio) is built (2026-12-01) and described as built in [Rendering pipeline internals](../architecture/rendering-pipeline.md#ambient-light-23-piece-a1); A2 (`parseRgbe`), A3 (environment objects and the GPU build), A4 (quality cases and bench variant), A5 (environment BRDF), and A6 (dynamic environments) remain planned.

## Design decisions

### 1. Hemisphere ambient (`scene.ambient`, `SceneOptions.ambient`)

A live record `{ sky, ground, intensity = 0, direction = [0, 1, 0] }` matches three.js's formula `E(n) = intensity * mix(ground, sky, 0.5 * (n · d) + 0.5)`. It contributes diffuse light only (no specular or shadows) and is skipped on lightmapped instances. Because it folds into the per-scene ambient cube, it adds zero forward shader cost and uses zero feature-word bits.

As built in A1 (the RFC did not say): `sky` and `ground` default to white, three.js's defaults, and `direction` takes any non-zero length and is normalised. Bad values (a negative or non-finite colour or intensity, a zero direction) in `SceneOptions.ambient` make `createScene` throw naming the field. A bad write to the live record never throws in a frame (ARCHITECTURE §1): the cube keeps its last valid light and the problem, naming the field and value, is reported once per bad record through `EngineOptions.onError` (else the console), and the next valid write applies. The record's arrays can't be replaced, so a frame's check only ever reads numbers.

### 2. Per-scene `16²` `rgba16float` ambient cube (`12 KiB`, Group 0 binding 10)

Each texel stores `texel(d) = envIntensity * envIrradiance(d) + E(d) / π`. A 6-face ambient render pass updates the cube at scene build and only on frames where `envIntensity`, `scene.ambient`, or `env.version` changes. `frame.time.w` flags whether ambient or environment light is active, so `envIntensity === 0` with no hemisphere skips both cubemap lookups completely.

As built in A1: the scene's first frame makes the cube instead of the scene build (every viewer scene and the bench set `envIntensity` after `createScene`, so a build-time pass would always be redone), and no pass runs while the cube would be black, so the quality suite and the bench make none. The pass reads the irradiance cube through a nearest sampler (exactly its texel), interpolates each texel's unnormalised face direction across the triangle, and has GPU timer slot 7 (`stats.gpuMs.ambient`). Lit particles (§18) read the ambient cube too, under the same flag, so a hemisphere lights smoke as it lights the ground. Including the `rgba16float` rounding, the hemisphere stored at 16² measured within 1.14 % of the formula at worst (the prototype's 1.13 % without it; 3.6 % at 8²).

Against exact cosine convolution in the prototype, the `16²` cube measured `0.07–0.19` mean and `0.7–5.4` max error (out of 255), compared to `8.2–26.2` mean / `20.8–75.4` max for the current 1×1 fallback and `0.25–7.5` mean / `2–29.4` max for SH9.

### 3. Engine `Environment` objects (compute-free GPU render passes)

The API exposes `engine.createEnvironment(source, { size?, rotation?, maxRadiance?, dynamic? })`, `env.update(source)`, `env.destroy()` (throws if bound to a live scene), `engine.defaultEnvironment`, and `SceneOptions.environment`. Sources can be equirectangular LDR (`-srgb`), equirectangular HDR via a zero-dependency `.hdr` `parseRgbe` loader, 6 cube faces, procedural built-ins (`'studio'`, `'room'`, `'outdoor'`), or later §20 `background` hooks.

The specular cube mip pyramid runs from `S` down to `8²` (`K = log2(S) - 3`, `r_k = 2^(k - K)`). For `r_k ≥ 0.2`, prefiltering integrates all texels of the `32²` source mip (`3,072` samples, `0.06–0.41%` error). For `r_k < 0.2`, it switches to 512-sample Hammersley filtered importance sampling (`0.85–1.5%` error). The `16²` irradiance cube reuses the same pass at `α = 1`, and the forward lookup evaluates `lod = K + 0.25 * log2(min(α² + k / κ, 1))` with `K` packed in `frame.exposure.z`.

The tier knob `environmentSize` defaults to `64` (`261 KiB`) on `low`, `128` (`1 MiB`) on `medium`, and `256` (`4.2 MiB`) on `high` and `ultra`, while the default `'studio'` environment stays at `64` (`0.27 MiB`). Setting `dynamic: true` (for [RFC 17](17-atmosphere.md) skies) keeps the source plus double-buffered specular and irradiance cubes, updating one face per frame plus budgeted mips before swapping atomically.

### 4. Energy-compensated environment BRDF

The environment BRDF reuses the direct-light `E = specularAlbedo` and `ms = energyCompensation` terms and adds an analytic fit for the Fresnel share `B` (`tools/brdf-fit.ts`: 32 coefficients hold error within `0.005` for `N·V ≥ 0.02`; 50 coefficients hold it within `0.0015`).

Specular evaluates `prefiltered * envIntensity * ms * (f0 * min(E, 1) + (f90 - f0) * B)`, which passes a 100% white-metal furnace test (compared to `45–97.5%` under Karis). Diffuse evaluates `base * (1 - metallic) * (1 - S_d) * ambient(N)`, which also weights lightmaps.

### 5. Compatibility tier

The WebGL 2 compat path uses standard render-to-cube-face-level passes and `textureLod`, adding one fragment texture unit (10 of 16 when specular is active). If `EXT_color_buffer_float` isn't available, it falls back to CPU prefiltering at size `64`.

## Verification and open items

A1 was proven with `scene=daylight` (a hemisphere over the city of `scene=sun`, with no fill light and no environment) instead of the planned `scene=outdoor`, which needs the outdoor environment and moves to A3; the `HemisphereOnly` quality case belongs to A4.

Verification adds four quality-suite cases (`HemisphereOnly`, `EnvironmentDiffuse`, `EnvironmentSpecular`, `EnvironmentAndLights` plus an orientation check) driven by a deterministic Node-generated `1024×512` smooth sky `.hdr`, along with 8 fault-injection tests, an `ibl=1` benchmark variant, and an off-proof when disabled.

Open items left to settle: whether diffuse weighting uses `1 - S_d` or a direct integrated weight, `log2` vs three.js roughness-to-LOD mapping on harsh HDR peaks, tuning the default studio look, choosing 32 vs 50 `B` coefficients, `rgba16float` vs `rg11b10ufloat`, background blurriness, and pack-time prefiltering.
