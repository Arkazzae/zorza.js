# RFC 23: Ambient light and reflection environments (`src/render/`, `shaders/`)

**Status:** Planned. 6 pieces (`A1–A6`); full Node CPU prototype verified against three.js 0.187 and Babylon.js 9.38.

## Design decisions

### 1. Hemisphere ambient (`scene.ambient`, `SceneOptions.ambient`)
- Live record `{ sky, ground, intensity = 0, direction = [0, 1, 0] }`.
- Matches three.js: `E(n) = intensity * mix(ground, sky, 0.5 * (n · d) + 0.5)` (diffuse only, no specular or shadows, skipped on lightmapped instances).
- Folded into the per-scene ambient cube → **zero forward shader cost and zero feature-word bits**.

### 2. Per-scene `16²` `rgba16float` ambient cube (`12 KiB`, Group 0 binding 10)
- `texel(d) = envIntensity * envIrradiance(d) + E(d) / π`.
- Updated by a 6-face ambient render pass at scene build and only on frames where `envIntensity`, `scene.ambient`, or `env.version` changes.
- `frame.time.w` flags non-black ambient/env so `envIntensity === 0` with no hemisphere skips both cubemap lookups completely.
- Prototype diffuse error vs exact cosine convolution: `16²` cube = `0.07–0.19` mean / `0.7–5.4` max (of 255), vs current 1×1 (`8.2–26.2 / 20.8–75.4`) and SH9 (`0.25–7.5 / 2–29.4`).

### 3. Engine `Environment` objects (compute-free GPU render passes)
- API: `engine.createEnvironment(source, { size?, rotation?, maxRadiance?, dynamic? })`, `env.update(source)`, `env.destroy()` (throws if bound to a live scene), `engine.defaultEnvironment`, `SceneOptions.environment`.
- Sources: equirectangular LDR (`-srgb`), equirectangular HDR (zero-dep `.hdr` `parseRgbe`), 6 cube faces, procedural built-ins (`'studio'`, `'room'`, `'outdoor'`), and later §20 `background` hooks.
- Specular cube mip pyramid `S … 8²` (`K = log2(S) - 3`, `r_k = 2^(k - K)`):
  - `r_k ≥ 0.2`: integrates all texels of the `32²` source mip (`3,072` samples, `0.06–0.41%` error).
  - `r_k < 0.2`: 512-sample Hammersley filtered importance sampling (`0.85–1.5%` error).
  - `16²` irradiance uses the same pass at `α = 1`.
  - Lookup: `lod = K + 0.25 * log2(min(α² + k / κ, 1))` (`K` in `frame.exposure.z`).
- Tier knob `environmentSize`: `low` 64 (`261 KiB`), `medium` 128 (`1 MiB`), `high`/`ultra` 256 (`4.2 MiB`); default `'studio'` stays 64 (`0.27 MiB`).
- `dynamic: true` (for [RFC 17](17-atmosphere.md) sky): keeps source + double-buffered specular/irradiance cubes, updates 1 face/frame + budgeted mips, swaps atomically on one frame.

### 4. Energy-compensated environment BRDF
- Reuses direct `E = specularAlbedo` and `ms = energyCompensation`, adding an analytic fit for Fresnel share `B` (`tools/brdf-fit.ts`: 32 coeffs ≤ `0.005` error for `N·V ≥ 0.02`, 50 coeffs ≤ `0.0015`).
- Specular: `prefiltered * envIntensity * ms * (f0 * min(E, 1) + (f90 - f0) * B)` → 100% white-metal furnace (vs Karis `45–97.5%`).
- Diffuse: `base * (1 - metallic) * (1 - S_d) * ambient(N)` (also weights lightmaps).

### 5. Compatibility tier
- Standard render-to-cube-face-level + `textureLod` (`+1` fragment texture unit → `10/16` with specular); CPU prefilter fallback for size `64` if `EXT_color_buffer_float` is absent.

## Verification and open items

- New quality suite cases (`HemisphereOnly`, `EnvironmentDiffuse`, `EnvironmentSpecular`, `EnvironmentAndLights` + orientation check) using a deterministic Node-generated `1024×512` smooth sky `.hdr`, 8 fault-injection tests, `ibl=1` bench variant, and off-proof when disabled.
- Open items: diffuse weight (`1 - S_d` vs direct integrated weight), `log2` vs three.js roughness-to-LOD mapping on harsh HDR peaks, default studio look, 32 vs 50 `B` coefficients, `rgba16float` vs `rg11b10ufloat`, background blurriness, and pack-time prefiltering.
