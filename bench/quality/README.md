# Visual quality suite

Draws 51 test cases from 42 public [Khronos glTF Sample Assets](https://github.com/KhronosGroup/glTF-Sample-Assets) in Zorza.js, `three-webgpu`, and `babylon-webgpu` under identical conditions and compares the screenshots pixel by pixel. Nothing in this suite is timed.

## Running

```sh
sh bench/fetch-vendors.sh
sh bench/fetch-models.sh                                           # once (~50 MB into bench/.models/)
node tools/bench.ts --suite quality                                # all 51 cases x 3 engines (~10 min)
node tools/bench.ts --suite quality --models UnlitTest,BoxAnimated --tolerance-from <run>
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--models a,b` | all 51 cases | Run a subset of cases from `bench/quality/models.ts` |
| `--res WxH` | `1280x960` | Viewport dimensions at DPR 1 |
| `--out <name>` | UTC timestamp | Run name (`bench/.runs/<name>/quality/report.{json,md}`) |
| `--retries N` | `2` | Retries per failed launch |
| `--tolerance-from <run>` | none | Reuse tolerances from a full earlier run (required if < 5 calibration models run) |
| `--previous <run>` | none | Compare reference image SHA-256 hashes against an earlier run |
| `--launch-when '<cmd>'` | none | Poll a shell command until exit 0 before each Chrome launch |
| `--references a,b` | `three-webgpu,babylon-webgpu` | Reference engines (`three-webgl` is also bundled for fog checks) |
| `--zorza-backend` | `webgpu` | Backend Zorza is forced to: `webgpu` or `webgl2`. The references stay on WebGPU. The run stops if Zorza starts another backend. The report records the backend. |

> [!TIP]
> When running a subset with `--models` that includes fewer than 5 calibration models, pass `--tolerance-from <run>` to reuse tolerances from a full earlier run — otherwise cases come back `not judged`.

Reports land in `bench/.runs/<name>/quality/report.{json,md}`, per-tile raw sums in `bench/.runs/<name>/quality/raw/models.json`, and screenshots plus `4× |a - b|` diff images in `bench/.runs/<name>/quality/shots/<case>/`.

## Ambient and HDR lighting

The five lighting cases reuse the Khronos sphere grid with the same camera and geometry. The suite generates a deterministic 1024×512 Radiance RGBE panorama and serves it to each engine. Its blue upper sky and off-axis warm panel expose vertical or horizontal flips and yaw errors. Each engine filters the same input according to its own lighting implementation.

```sh
node tools/bench.ts --suite quality --models HemisphereOnly,EnvironmentDiffuse,EnvironmentSpecular,EnvironmentAndLights,EnvironmentOrientation \
  --tolerance-from <existing-full-run>
```

| Case | Lighting and materials |
| --- | --- |
| `HemisphereOnly` | Tilted sky/ground hemisphere on dielectrics with specular weight 0 |
| `EnvironmentDiffuse` | HDR irradiance on the same dielectrics |
| `EnvironmentSpecular` | HDR reflection on metals across the source roughness ramp |
| `EnvironmentAndLights` | The original metal and dielectric grid with the HDR panorama, hemisphere and three fitted point lights |
| `EnvironmentOrientation` | The specular case with the panorama yawed +90° about +Y |

Babylon.js takes the HDR through its stock texture loader. Its adapter suppresses the extra Z reflection in right-handed mode, applies the inverse yaw to sampling and sets PBR environment intensity. The hemisphere adapter divides the light intensity by π to match the shared Lambert scale. [Babylon.js HDR environment documentation](https://doc.babylonjs.com/features/featuresDeepDive/materials/using/HDREnvironment)

## Shared environment

The focused HDR comparison renders a rough dielectric, glossy metal, and rough metal in Zorza and three.js r187 WebGL. It feeds the same decoded linear pixels to both engines and uses a fixed camera and exposure with no direct light or fog.

```sh
node bench/quality/compare-environment.ts
node bench/quality/compare-environment.ts --source constant --out bench/.shots/environment-constant
node bench/quality/compare-environment.ts --rotation 0.75 --out bench/.shots/environment-rotated
node tools/build.ts
node tools/shot.ts --page examples/environment/index.html --url-params source=furnace --size 960x540 --frames 15
```

The command uses the three.js package from `sh bench/fetch-vendors.sh`. Pass `--three /path/to/three` to use an existing installation of 0.187.0. Results include both frames, a difference image, and mean absolute RGB error per probe and over covered pixels. The constant-source run removes spatial variation from the HDR so differences in shading can be investigated independently of the shape of the reflection lobe.

The white furnace separately checks 24 white-metal probes at six roughnesses and four view angles. It reads the linear scene target ahead of tone mapping and fails when any RGB channel differs from 1 by more than 0.004. The shot report includes every probe and the maximum error.

### Terrain comparison for 0.5.0

Run the terrain fixture with deterministic textures and a shared HDR panorama.

```sh
node bench/quality/compare-environment.ts --terrain
```

The stages render grass and dry soil at two distances. `hdr` uses the common environment only. `hemisphere` adds a fixed hemisphere light. `normal` adds the same baked normal map in both renderers. `height` compares a height texture in three.js `bumpMap` with the normal map baked from those pixels in Zorza. `fog` adds partial fog to `height`. `full-fog` checks the display colour within two RGB values on every probe.

The report reads linear floating-point RGB before tone mapping for the first four stages. Each probe samples 400 positions in its tile's interior. It records display RGB for every stage and the change from the parent stage so the effect can be measured independently of the starting difference. Frames, difference images and `comparison.json` go to `bench/.shots/terrain/` by default.

Pass `--terrain-textures /path/to/textures` to supply `grass.webp` and `soil.webp`. The fixture derives a 256² height image from albedo luminance and matches the normal scale at the camera's focus plane. Pass `--panorama /path/to/capture.json` to supply a shared equirectangular image. The metadata contains `width`, `height` and `sha256`. The adjacent `capture.rgbf` contains top-down interleaved little-endian float32 linear RGB. Run with `--source constant` for the uniform HDR control.

Run with `--terrain --fog-space srgb` to compare Zorza's display-space fog with Three.js WebGL. The fog stages read the shared sRGB fog colour directly, and the earlier stages still sample the linear scene targets. This run writes to `bench/.shots/terrain-srgb/` by default. The release Mac records are in the [terrain RGB report](../results/050-terrain-rgb.md).

## What's in the 51 cases

Models are pinned to Khronos `glTF-Sample-Assets` commit `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea` (fetched with each model's `LICENSE.md` and `metadata.json`, never committed):

- 42 source models (41 `.glb` files plus `TextureTransformTest`, assembled byte-for-byte from `.gltf` by `quality/glb-from-gltf.ts`) covering 21 feature categories: metallic-roughness PBR, normal maps and tangent handedness, UVs and samplers, alpha modes, emissive strength, unlit, texture transforms, vertex colors, clearcoat, transmission, volume, IOR, dispersion, specular, negative scale, node animation, skinning, morph targets, second UV set, GPU instancing, and required extensions.
- 3 fog cases reusing existing files as 3 receding copies with linear fog `[0.25, 0.30, 0.38]`: `AlphaBlendModeTestRow` (no-fog control), `AlphaBlendModeTestFog` (density `0.027`, `MatCutoff75` exempt), and `UnlitTestFog` (density `0.032`).
- 5 ambient and HDR lighting cases reusing `MetalRoughSpheresNoTextures`.
- 1 per-axis scale and mirror case (`CompareNormalStretch`): 4 copies of `CompareNormal` in a 2×2 grid with scales `(1.5, 0.7, 1)`, `(0.8, 1.3, 2.2)`, `(-1, 1.4, 0.8)`, and `(-1.2, -0.8, -1.5)`.

## Equal conditions

Camera, lights, and animation timestamps are computed once in Node from the GLB (`bench/quality/fit.ts`) and handed to all three adapters as plain numbers so no engine's loader shifts the framing.

The camera fits all 8 corners of the `POSITION` bounds (with transforms, instances, and joints), backed off 12% at 30° vertical FOV, looking from `[25°, 12°]` (head-on `[0°, 0°]` for flat test cards, `[80°, 5°]` for `CesiumMilkTruck`). Three point lights sit relative to the camera at `max(4 × boundingRadius, 1.0)` so centimetre-scale models don't hit different inverse-square clamps across engines, with intensity scaled by `distance²`, glTF falloff, and Lambert diffuse. Environment, ambient light, shadows, and file lights/cameras are off.

All three engines render at `1280×960` (DPR 1), 4× MSAA, Khronos PBR Neutral at exposure 1, sRGB output, black background (`clearColor` black and dither off in Zorza), anisotropy 8, and culling off in the references. Animated models are photographed at 35% of clip length using the same seconds in three.js (`AnimationMixer.setTime`), Babylon (`goToFrame`), and Zorza (`src/anim` with `clipMask` layers). Zorza always packs the GLB fresh through `tools/pack.ts` and records any packer or reader warnings.

Two adapter adjustments keep the two reference engines aligned: Babylon's glTF loader turns on normal-map derivative specular AA by default (and its transmission helper re-enables it in a deferred callback), so the adapter waits for that callback, disables it, and throws if any material still has it on. On fog cases, Babylon raises visibility and fog colors to `2.2`, so the adapter passes `ρ / √2.2` and `c^(1/2.2)` to match `three-webgpu`.

## Tolerance, disputed tiles, and verdicts

Metrics (`bench/quality/metrics.ts`) compare 0–255 display RGB over **covered pixels** (luma > 12 in either image). **Mean** is the mean absolute channel difference over all covered pixels; **local** is the worst mean absolute difference of any full `32×32` tile.

Twelve core glTF 2.0 **calibration models** (`calibration: true` in `models.ts`) set the tolerances directly as the largest difference between `three-webgpu` and `babylon-webgpu` with zero padding. The historical `g6-khronos-full` run measured a mean limit of 6.194612 on `DamagedHelmet` and a local limit of 18.475260 on `BoomBox`. Calculations use the full recorded precision. [Replay both calibrations](recalibrate.md) to compare a complete run with that baseline.

When the two references disagree on a feature, `bench/quality/verdict.ts` handles it tile by tile:

1. If the references differ by more than the mean limit overall, the case is `reference disagreement`.
2. Any `32×32` tile where the references differ by more than the local limit is marked disputed and grouped by 8-connectivity. If every covered tile is disputed, the case is `reference disagreement`.
3. Outside disputed tiles, Zorza must agree with both references.
4. Inside each disputed group, eligible references are those whose loader handles every non-neutral extension in the file (`KHR_xmp`, `KHR_xmp_json_ld`, `KHR_lights_punctual`, `KHR_materials_variants`). If none qualify, the case is `reference disagreement`. Otherwise the group is judged against whichever eligible reference Zorza is closer to (ties break against Zorza).

| Verdict / mark | Meaning |
| --- | --- |
| `agrees` | Within tolerance against both references. |
| `agrees*` | Agreed, with packer or reader warnings (review warnings). |
| `agrees†` | Agreed through at least one disputed-tile group (list each group, reference, and diff in change notes). |
| `differs` | Outside tolerance against at least one reference. |
| `reference disagreement` | References disagree too widely to judge. |
| `not packed` | `tools/pack.ts` refused the GLB (error printed in row). |
| `no picture` | Adapter failed to produce a valid, stable frame (`≥ 0.2%` lit pixels, repeated-shot max diff `≤ 2/255`). |
| `not judged` | Fewer than 5 calibration models ran and no `--tolerance-from` was supplied. |

Every image's RGB SHA-256 hash is saved so `--previous <run>` spots any non-deterministic reference changes. An engine marked `unsteady` on a model runs 3 launches with all comparisons resolved conservatively against Zorza (currently 0 models are marked unsteady).

## Known differences

Each report lists what the suite cannot make the same in every engine (`NOT_EQUALISED` in `bench/quality/report.ts`). Two of them decide a verdict.

### Normal maps on files without tangents

When a file has no `TANGENT` attribute, glTF asks for MikkTSpace tangents: a unit tangent and a unit bitangent at each vertex. Zorza's packer builds them (`src/asset/vertex-streams.ts`), as the Khronos sample viewer does. three.js 0.187 (`TangentUtils.js`) and Babylon.js 9.38 (`cotangent_frame`) build the frame in the shader instead, from screen-space derivatives. They scale both vectors by one shared factor, so the frame keeps the stretch of the UV layout. Where a texture is stretched along one axis of the surface, both references flatten the normal map along that axis. Zorza applies it as the file encodes it.

`PotOfCoalsAnimationPointer` shows this. On the copper pot's logo, the surface covers about 2.8 times more distance per unit of U than per unit of V (median ratio 0.353 over the 275 triangles there). Both references therefore apply about 35 % of the normal map's U slope. The logo's bevels run mostly along U, so in Zorza they are about three times steeper and darker on both sides of each stroke. Tile (448, 512) holds those edges and the coat's highlight. Its scores are 12.01 against three.js and 20.58 against Babylon.js, and the references differ from each other by 13.10 there. That tile alone makes the case `differs`, at 20.58 against the 18.46 limit.

Variants of the same file, each drawn by all three engines (Apple M5, Chrome 158, WebGPU; tile (448, 480) holds letter edges without the highlight):

| Variant of the copper pot | Tile (448, 512): Zorza–three / Zorza–Babylon / three–Babylon | Tile (448, 480) | Verdict |
| --- | --- | --- | --- |
| As published | 12.01 / 20.58 / 13.10 | 10.84 / 12.21 / 1.75 | `differs` |
| Without its occlusion texture | the same pictures, bit for bit: occlusion acts only on the environment and ambient light, which the suite turns off | | `differs` |
| Without its coat | 11.77 / 12.68 / 1.53 | 10.87 / 12.23 / 1.75 | `agrees†` |
| Without its normal map | not the worst tile | 0.67 / 1.49 / 1.46 | `agrees†` |
| With unit tangents supplied | 1.52 / 12.70 / 13.92 | 0.61 / 2.31 / 2.26 | `agrees†` |

With the tangents supplied, every engine uses the same unit frame. three.js then matches Zorza along the letter edges to the pixel, and Babylon.js comes within 2–3. Zorza's own picture does not change, because the supplied tangents are the ones its packer generates. What remains on the tile is the coat's highlight, where the references disagree by 10.6 of their 13.10 and Zorza lies between them. The case is evidence for the coat, not against it. `ClearCoatTest` and `CompareClearcoat` agree on both backends.

### `EnvironmentAndLights` on WebGL 2

On a Radeon under Linux this case scores a mean of 6.1660 against Babylon.js on WebGL 2, over the limit of 6.1644, and 5.9866 on WebGPU. Three.js and Babylon.js are 6.122 apart on it, so any engine sits close to the limit. Zorza's two backends differ for two reasons, neither of them in the shading:

- **Scene colour.** WebGPU renders into `rg11b10ufloat`, whose stores appear to round toward zero. That darkens the picture by about 0.4 of 255, blue by 0.7. With `rgba16float` on WebGPU, the signed difference between the backends falls from −0.42 / −0.39 / −0.72 to under 0.04 in every channel.
- **Multisampled edges.** Of what is left, 96% lies on the steepest tenth of the pixels and has no sign. Without multisampling the backends agree to a mean of 0.02. WebGL 2 resolves through `blitFramebuffer`. Whether the sample positions or the resolve differ has not been measured.

The edges alone add about 0.3 to the mean and put WebGL 2 over the limit by 0.0016. The [0.7.0 preflight](../results/070-quality-preflight.md) had the same case at 6.17.

## Instancing expansion

Run `node bench/quality/instancing-expansion.ts` after fetching the models. The command keeps the original `SimpleInstancing` sample and measures four additional grids that reuse its geometry with translation only. Each row gives the source bytes, packed file size, raw geometry sizes, section padding and hashes. The default run collects no timings.

The table uses Node 26.13.0 and the sample with SHA-256 `1c9425627481346a8c226118f7000db7cd7f80198e9f54331f8b664d16726f3f`. The source vertex and index streams occupy 576 and 144 bytes in every row. Each packed grid stores the transforms in baked vertex positions and has zero separate transform bytes.

| Copies | Source transforms | GLB bytes | Transform bytes in GLB | Pack bytes | Packed vertex bytes | Packed index bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 125 | Original translation, rotation and scale | 7,356 | 5,000 | 31,785 | 72,000 | 9,000 |
| 1 | Translation | 1,864 | 12 | 1,712 | 576 | 72 |
| 8 | Translation | 1,952 | 96 | 2,892 | 4,608 | 576 |
| 125 | Translation | 3,360 | 1,500 | 22,505 | 72,000 | 9,000 |
| 1,000 | Translation | 13,868 | 12,000 | 174,059 | 576,000 | 72,000 |

Each additional copy costs 648 raw geometry bytes on this fixture. A translation in the source costs 12 bytes. Measure packing and frame time separately before choosing how to draw these instances. These counts do not measure upload traffic or GPU memory.

### Frame cost of the expanded meshes

Run the following on an idle GPU host after [fetching the sample models](#instancing-expansion). Use a fresh output directory for each run. The build removes files outside the source tree, so copy the fixtures after building.

```sh
node tools/build.ts
mkdir -p dist/frames
cp bench/quality/instancing-frame.html dist/frames/index.html
cp bench/.models/SimpleInstancing/SimpleInstancing.glb dist/frames/
node bench/quality/instancing-expansion.ts --out dist/frames --pack-runs 21 > expansion.json
for backend in webgl2 webgpu
do
  node tools/shot.ts --root dist --page frames/index.html --mode plain \
    --url-params "backend=$backend" --size 1920x1080 --dpr 1 --frames 3 \
    --timeout 90 --out "$backend.png" > "$backend.json"
done
```

The [page](instancing-frame.html) fits each grid to the view, checks the visible geometry and records 60 frames after 30 warm-up frames. It allows another 12 frames for delayed GPU results. See `stats.results[].samples` for frame IDs, callback intervals, CPU submission times and GPU samples in milliseconds. The summary omits GPU percentiles when the timer misses a frame.

These are costs for a complete fixed view. Screen coverage and overdraw change between grids. Use the same grid and camera on both revisions to measure a change to the importer.
