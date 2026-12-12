# WebGPU reference images on Linux, 12 December 2026

The [quality suite](../quality/README.md) rendered 51 cases at 1280 × 960 using the integration build with engine tree hash `4cee021d1f67d19a`. The host was a Ryzen 9 9900X with a Radeon AI PRO R9700, RADV GFX1201, Linux, Chrome 158.0.8127.107 through Xvfb and Vulkan, and Node 26.13.0. The references were three.js 0.187.0 and Babylon.js 9.38.0 on WebGPU. The source models were pinned to Khronos glTF Sample Assets revision `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea`.

All launches returned repeatable images. The twelve calibration models set tolerances of 6.16 mean and 18.45 local. There were 47 agreements, three disagreements between the references and one case outside tolerance. For those four cases the same suite ran on `v0.6.0` (`ec9611e1`) with the same host, models, reference versions and calibration. Both Zorza builds produced identical PNG bytes in all four cases.

| Model | Verdict on both builds | SHA-256 of both Zorza PNGs |
| --- | --- | --- |
| DispersionTest | References disagree | `28c7c1d40f6063942e166b494889f05dd6f63bb6e9f67a64c00ea7c66e15ed9a` |
| EnvironmentOrientation | References disagree | `dcfc8380a08f07944a31e0cd9f061526ec7250808de4dd58366635df30a3c56f` |
| EnvironmentSpecular | References disagree | `e2e3c65a83e0d7d3b9b379059b9bb8bafa17ea90d738c30786ee32b54db817d6` |
| PotOfCoalsAnimationPointer | Differs | `3d01183a8eb3564cb4a089a01b752c29dd6a4adf195a4b4d343a7b38e7cc31c1` |

For PotOfCoalsAnimationPointer, the local difference from Babylon.js was 20.58 after excluding disputed tiles. The reader also reported a dropped occlusion texture on both builds. The comparison establishes that the difference predates 0.7.0. It does not isolate its cause. Repeat the full suite on both backends after the remaining renderer changes.
