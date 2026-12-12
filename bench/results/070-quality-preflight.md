# WebGPU and WebGL 2 reference images on Linux, 12 December 2026

The [quality suite](../quality/README.md) rendered 51 cases at 1280 × 960 per backend on the candidate `38e18926` (engine tree `946a4449ea47e0b9`) and the clean `v0.6.0` tag `ec9611e1` (`0c0d1d8053ba3b95`). The measured renderer and shader sources are identical at `5bcba056`. The host was a Ryzen 9 9900X with a Radeon AI PRO R9700, RADV GFX1201, Linux, Chrome 158.0.8127.107 through Xvfb and Vulkan, and Node 26.13.0. The references were three.js 0.187.0 and Babylon.js 9.38.0 on WebGPU. The source models were pinned to Khronos glTF Sample Assets revision `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea`.

The candidate matched all 102 Zorza images from 0.6.0 byte for byte, comparing each backend with itself. Every launch returned a repeatable image. The twelve calibration models set tolerances of 6.16 mean and 18.45 local. Comparing with the two reference engines gave the following results on both revisions.

| Zorza backend | Agreements | Reference disagreements | Outside tolerance | Identical PNGs across revisions |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 47 | 3 | 1 | 51/51 |
| WebGL 2 | 46 | 3 | 2 | 51/51 |

## WebGPU exceptions

| Model | Verdict on both builds | SHA-256 of both Zorza PNGs |
| --- | --- | --- |
| DispersionTest | References disagree | `28c7c1d40f6063942e166b494889f05dd6f63bb6e9f67a64c00ea7c66e15ed9a` |
| EnvironmentOrientation | References disagree | `dcfc8380a08f07944a31e0cd9f061526ec7250808de4dd58366635df30a3c56f` |
| EnvironmentSpecular | References disagree | `e2e3c65a83e0d7d3b9b379059b9bb8bafa17ea90d738c30786ee32b54db817d6` |
| PotOfCoalsAnimationPointer | Differs | `3d01183a8eb3564cb4a089a01b752c29dd6a4adf195a4b4d343a7b38e7cc31c1` |

For PotOfCoalsAnimationPointer, the local difference from Babylon.js was 20.58 after excluding disputed tiles. The reader also reported a dropped occlusion texture on both builds. The comparison establishes that the difference predates 0.7.0. It does not isolate its cause.

## WebGL 2 exceptions

The same three models produced disagreements between the two WebGPU references. After excluding disputed tiles, the local difference against Babylon.js was 20.74 for PotOfCoalsAnimationPointer and the mean difference was 6.17 for EnvironmentAndLights. Both were outside tolerance on both revisions.

## Reproduction

Use the [Linux environment](../qualification-070.md) with the pinned models and vendors. Run these commands in each checkout. The WebGPU references stay the same for both backends.

```sh
node tools/bench.ts --suite quality --zorza-backend webgpu --out quality-webgpu
node tools/bench.ts --suite quality --zorza-backend webgl2 --out quality-webgl2
```

From each report's `quality/shots` directory, `sha256sum */zorza.png | LC_ALL=C sort -k2 | sha256sum` hashes the 51 filenames and their digests in filename order. Both revisions produced the following manifest digests in the same locale.

| Backend | SHA-256 |
| --- | --- |
| WebGPU | `ef20a69f1fdd4f7bde4acb7d779ba98701d30f4f952637c04313eeac6dd5b1c3` |
| WebGL 2 | `e94f123175f9f6bece1888bfafa233ea0b22f9234b40cca952aaec08e46ee76b` |
