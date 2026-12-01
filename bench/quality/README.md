# Visual quality suite

Draws 45 test cases from 41 public [Khronos glTF Sample Assets](https://github.com/KhronosGroup/glTF-Sample-Assets) in Zorza.js, `three-webgpu`, and `babylon-webgpu` under identical conditions and compares the screenshots pixel by pixel. Nothing in this suite is timed.

## Running

```sh
sh bench/fetch-models.sh                                           # once (~48 MB into bench/.models/)
node tools/bench.ts --suite quality                                # all 45 cases x 3 engines (~10 min)
node tools/bench.ts --suite quality --models UnlitTest,BoxAnimated --tolerance-from <run>
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--models a,b` | all 45 cases | Run a subset of cases from `bench/quality/models.ts` |
| `--res WxH` | `1280x960` | Viewport dimensions at DPR 1 |
| `--out <name>` | UTC timestamp | Output base name (`bench/results/<name>-quality.{json,md}`) |
| `--retries N` | `2` | Retries per failed launch |
| `--tolerance-from <run>` | none | Reuse tolerances from a full earlier run (required if < 5 calibration models run) |
| `--previous <run>` | none | Compare reference image SHA-256 hashes against an earlier run |
| `--launch-when '<cmd>'` | none | Poll a shell command until exit 0 before each Chrome launch |
| `--references a,b` | `three-webgpu,babylon-webgpu` | Reference engines (`three-webgl` is also bundled for fog checks) |

> [!TIP]
> When running a subset with `--models` that includes fewer than 5 calibration models, pass `--tolerance-from <run>` to reuse tolerances from a full earlier run — otherwise cases come back `not judged`.

Reports land in `bench/results/<name>-quality.{json,md}`, per-tile raw sums in `bench/results/raw/<name>-quality/models.json`, and screenshots plus `4× |a - b|` diff images in `bench/.shots/<name>-quality/<case>/`.

## What's in the 45 cases

Models are pinned to Khronos `glTF-Sample-Assets` commit `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea` (fetched with each model's `LICENSE.md` and `metadata.json`, never committed):

- 41 source models (40 `.glb` files plus `TextureTransformTest`, assembled byte-for-byte from `.gltf` by `quality/glb-from-gltf.ts`) covering 21 feature categories: metallic-roughness PBR, normal maps and tangent handedness, UVs and samplers, alpha modes, emissive strength, unlit, texture transforms, vertex colors, clearcoat, transmission, volume, IOR, specular, negative scale, node animation, skinning, morph targets, second UV set, GPU instancing, and required extensions.
- 3 fog cases reusing existing files as 3 receding copies with linear fog `[0.25, 0.30, 0.38]`: `AlphaBlendModeTestRow` (no-fog control), `AlphaBlendModeTestFog` (density `0.027`, `MatCutoff75` exempt), and `UnlitTestFog` (density `0.032`).
- 1 per-axis scale and mirror case (`CompareNormalStretch`): 4 copies of `CompareNormal` in a 2×2 grid with scales `(1.5, 0.7, 1)`, `(0.8, 1.3, 2.2)`, `(-1, 1.4, 0.8)`, and `(-1.2, -0.8, -1.5)`.

## Equal conditions

Camera, lights, and animation timestamps are computed once in Node from the GLB (`bench/quality/fit.ts`) and handed to all three adapters as plain numbers so no engine's loader shifts the framing.

The camera fits all 8 corners of the `POSITION` bounds (with transforms, instances, and joints), backed off 12% at 30° vertical FOV, looking from `[25°, 12°]` (head-on `[0°, 0°]` for flat test cards, `[80°, 5°]` for `CesiumMilkTruck`). Three point lights sit relative to the camera at `max(4 × boundingRadius, 1.0)` so centimetre-scale models don't hit different inverse-square clamps across engines, with intensity scaled by `distance²`, glTF falloff, and Lambert diffuse. Environment, ambient light, shadows, and file lights/cameras are off.

All three engines render at `1280×960` (DPR 1), 4× MSAA, Khronos PBR Neutral at exposure 1, sRGB output, black background (`clearColor` black and dither off in Zorza), anisotropy 8, and culling off in the references. Animated models are photographed at 35% of clip length using the same seconds in three.js (`AnimationMixer.setTime`), Babylon (`goToFrame`), and Zorza (`src/anim` with `clipMask` layers). Zorza always packs the GLB fresh through `tools/pack.ts` and records any packer or reader warnings.

Two adapter adjustments keep the two reference engines aligned: Babylon's glTF loader turns on normal-map derivative specular AA by default (and its transmission helper re-enables it in a deferred callback), so the adapter waits for that callback, disables it, and throws if any material still has it on. On fog cases, Babylon raises visibility and fog colors to `2.2`, so the adapter passes `ρ / √2.2` and `c^(1/2.2)` to match `three-webgpu`.

## Tolerance, disputed tiles, and verdicts

Metrics (`bench/quality/metrics.ts`) compare 0–255 display RGB over **covered pixels** (luma > 12 in either image). **Mean** is the mean absolute channel difference over all covered pixels; **local** is the worst mean absolute difference of any full `32×32` tile.

Twelve core glTF 2.0 **calibration models** (`calibration: true` in `models.ts`) set the tolerances directly as the largest difference between `three-webgpu` and `babylon-webgpu` with zero padding added: `6.17` mean (from `DamagedHelmet`) and `18.46` local (from `BoomBox`).

When the two references disagree on a feature, `bench/quality/verdict.ts` handles it tile by tile:

1. If the references differ by more than `6.17` mean overall, the case is `reference disagreement`.
2. Any `32×32` tile where the references differ by more than `18.46` is marked disputed and grouped by 8-connectivity. If every covered tile is disputed, the case is `reference disagreement`.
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
