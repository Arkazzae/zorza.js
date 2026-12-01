# Visual quality suite

Compares Zorza.js pixel by pixel against two reference WebGPU engines (`three-webgpu` and `babylon-webgpu`) on **45 test cases** derived from 41 public [Khronos glTF Sample Assets](https://github.com/KhronosGroup/glTF-Sample-Assets). Nothing is timed.

## Running

```sh
sh bench/fetch-models.sh                                           # once (~48 MB into bench/.models/)
node tools/bench.ts --suite quality                                # all 45 cases x 3 engines (~10 min)
node tools/bench.ts --suite quality --models UnlitTest,BoxAnimated --tolerance-from <run>
```

### Quality CLI flags (`tools/bench.ts`)

| Flag | Default | Meaning |
| --- | --- | --- |
| `--models a,b` | all 45 cases | Subset of case names from `bench/quality/models.ts` |
| `--res WxH` | `1280x960` | Viewport size (DPR 1) |
| `--out <name>` | UTC timestamp | Output base name (`bench/results/<name>-quality.{json,md}`) |
| `--retries N` | `2` | Retries per failed launch |
| `--tolerance-from <run>` | none | Reuse tolerance from an earlier full run (required when < 5 calibration models run) |
| `--previous <run>` | none | Diff reference picture SHA-256 hashes against an earlier run |
| `--launch-when '<cmd>'` | none | Poll shell command until exit 0 before each browser launch |
| `--references a,b` | `three-webgpu,babylon-webgpu` | Reference engines (`three-webgl` is also bundled for fog studies) |

Outputs: `bench/results/<name>-quality.{json,md}`, per-tile raw data in `bench/results/raw/<name>-quality/models.json`, and 3 PNGs + 3 amplified (`4× |a - b|`) diff PNGs per case in `bench/.shots/<name>-quality/<case>/`.

## Test cases (45 total)

Pinned to Khronos `glTF-Sample-Assets` commit `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea` (each model keeps its own `LICENSE.md` and `metadata.json` in `bench/.models/`, never committed):

- **41 source models** (40 `.glb` files + `TextureTransformTest` assembled byte-for-byte from `.gltf` via `quality/glb-from-gltf.ts`) covering 21 feature categories: metallic-roughness PBR, normal maps and tangent handedness, UVs/samplers, alpha modes, emissive strength, unlit, texture transforms, vertex colors, clearcoat, transmission, volume, IOR, specular, negative scale, node animation, skinning, morph targets, second UV set, GPU instancing, and required extensions.
- **4 derived multi-copy cases** reusing 3 source models:
  - **Fog** (3 copies receding in depth, linear fog `[0.25, 0.30, 0.38]`): `AlphaBlendModeTestRow` (control, no fog), `AlphaBlendModeTestFog` (density `0.027`, `MatCutoff75` exempt), `UnlitTestFog` (density `0.032`).
  - **Per-axis scale & mirrors** (4 copies in 2×2 grid with scales `(1.5, 0.7, 1)`, `(0.8, 1.3, 2.2)`, `(-1, 1.4, 0.8)`, `(-1.2, -0.8, -1.5)`): `CompareNormalStretch`.

## Equal conditions

Computed once in Node from the GLB (`bench/quality/fit.ts`) and passed as numbers to all three adapters:

- **Camera:** Fits the 8 corners of `POSITION` bounds (with transforms, instances, and joints), backed off 12%; 30° vFOV; `[25°, 12°]` three-quarter view (head-on `[0°, 0°]` for flat cards, `[80°, 5°]` for `CesiumMilkTruck`).
- **Lights:** 3 point lights relative to camera (warm key upper-right, cool fill left, white rim behind) at `max(4 × boundingRadius, 1.0)` so centimetre-scale models avoid inverse-square clamp differences between engines. Intensity scales with `distance²`, falloff `I / d² · (1 - (d/r)⁴)²`, Lambert diffuse. No environment, ambient, shadows, or file lights/cameras.
- **Rendering:** Khronos PBR Neutral at exposure 1, sRGB output, black background (`clearColor` black, Zorza dither off), `1280×960` @ DPR 1, 4× MSAA, anisotropy 8, frustum culling off in references.
- **Babylon specular AA:** Disabled in the adapter (Babylon's glTF loader enables normal-map derivative widening by default, and its transmission helper re-enables it in a deferred callback; the adapter waits for that callback before disabling and asserts it stays off).
- **Babylon fog mapping:** Babylon raises visibility to `2.2` and colors to `2.2`; the adapter maps density by `ρ / √2.2` and color by `c^(1/2.2)` so both references match.
- **Animation:** Photographed at 35% of clip duration using identical timestamps across three (`AnimationMixer.setTime`), Babylon (`goToFrame`), and Zorza (`src/anim` graph with `clipMask` layers).
- **Zorza pipeline:** Packs every GLB fresh via `tools/pack.ts` and loads through the public API; packer and reader warnings are recorded.

## Calibration tolerance and measures

Metrics (`bench/quality/metrics.ts`) operate on 0–255 display RGB over **covered pixels** (luma > 12 in either image):

- **Mean:** mean absolute channel difference over all covered pixels.
- **Local:** highest mean absolute difference of any full `32×32` tile.

Twelve core glTF 2.0 **calibration models** (`calibration: true` in `models.ts`) set the tolerance automatically as the worst reference-vs-reference difference (zero padding added):

- **Mean limit:** `6.17` (set by `DamagedHelmet`)
- **Local limit:** `18.46` (set by `BoomBox`)

## Disputed tiles, verdicts, and marks

Because two reference engines occasionally disagree on a feature (`bench/quality/verdict.ts`):

1. If the two references differ by more than the **mean limit** (`6.17`) overall → **`reference disagreement`**.
2. Any `32×32` tile where references differ by more than the **local limit** (`18.46`) is marked **disputed** and grouped by 8-connectivity.
3. If every covered tile is disputed → **`reference disagreement`**.
4. Outside disputed tiles, Zorza must match **both** references within tolerance.
5. On each disputed group, candidate references are those whose loader supports every non-neutral extension in the file (`NEUTRAL_EXTENSIONS`: `KHR_xmp`, `KHR_xmp_json_ld`, `KHR_lights_punctual`, `KHR_materials_variants`). If none qualify → `reference disagreement`. Otherwise the group is judged against the nearer candidate (ties broken against Zorza).

| Verdict / mark | Meaning |
| --- | --- |
| `agrees` | Matches both references within tolerance. |
| `agrees*` | Agreed, with packer or reader warnings (must be audited). |
| `agrees†` | Agreed via ≥ 1 disputed-tile group (change notes must list each group, reference, and diff). |
| `differs` | Outside tolerance against at least one reference. |
| `reference disagreement` | References disagree too widely to judge. |
| `not packed` | `tools/pack.ts` refused the file (error shown in row). |
| `no picture` | Adapter failed to produce a valid, stable image (`≥ 0.2%` lit pixels, repeated shot max diff `≤ 2/255`). |
| `not judged` | Fewer than 5 calibration models ran and no `--tolerance-from` was given. |

## Unsteady reference handling

Every picture's RGB SHA-256 hash is recorded (`--previous <run>` flags changes across runs). Any engine marked `unsteady` on a model runs `3` launches and all comparisons resolve conservatively against Zorza (max Zorza distance, min ref-vs-ref distance). Currently **0 models** are marked unsteady.
