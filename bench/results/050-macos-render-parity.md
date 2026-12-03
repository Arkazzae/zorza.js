# macOS render comparisons for 0.5.0

Chrome 158.0.8127.36 on Apple M5 captured frames 60, 180 and 420 at 1920×1080. Each candidate shared the same three.js WebGPU and Babylon.js WebGPU reference captures. The first run used commit `ec07613` and engine hash `6ba788e870dadf47`. The Three.js WebGL fog and lighting recheck used `214d6ee`. Every frame must meet both the 6.17 mean and 18.46 local display-RGB error limits.

| Candidate | 500 HTML anchors | Live 1,000-box pile | Static field with fog |
| --- | ---: | ---: | ---: |
| [zorza](release-050-mac-scenes-zorza-look-parity.json) | 3/3 | 3/3 | 3/3 |
| [playcanvas-webgpu](release-050-mac-scenes-playcanvas-webgpu-look-parity.json) | 3/3 | 3/3 | 3/3 |
| [three-webgl](release-050-mac-scenes-three-webgl-look-parity.json) | 3/3 | 3/3 | [3/3](release-050-gl-fog-lights-look-parity.json) |
| [babylon-webgl](release-050-mac-scenes-babylon-webgl-look-parity.json) | 3/3 | 3/3 | 3/3 |
| [playcanvas-webgl](release-050-mac-scenes-playcanvas-webgl-look-parity.json) | 3/3 | 3/3 | 3/3 |

The anchor checks also verified all 500 label texts and visibility states, and each visible CSS position within 0.12 px of the scene camera. The physics scene advanced the same `pile1000` simulation in all seven backends.

The first Three.js WebGL fog run exceeded the local error limit on all three frames, with a worst tile score of 26.23 against Babylon.js. Applying fog in linear RGB before tone mapping brought that score down to 15.57. All five candidates now agree with both references in all three scenes.

Three.js WebGL also rendered all 500 moving point lights using the standard material with light records in data textures. All three frames agreed with both references. The maximum tile errors were 2.71 against Three.js WebGPU and 7.39 against Babylon.js WebGPU. [1080p recheck](release-050-gl-fog-lights-look-parity.json)

## Materials and instance replacement

Commit `a4aa1f2` passed all 36 candidate-frame comparisons for S3 and S8 at 1920×1080. The columns give the largest tile error against either reference over frames 60, 180 and 420. The limit was 18.46.

| Candidate and capture record | S3 material changes | S8 instance replacement |
| --- | ---: | ---: |
| [Zorza.js](release-050-materials-churn-zorza-look-parity.json) | 6.38 | 6.04 |
| [PlayCanvas WebGPU](release-050-materials-churn-playcanvas-webgpu-look-parity.json) | 5.77 | 5.68 |
| [Three.js WebGL](release-050-materials-churn-three-webgl-look-parity.json) | 6.19 | 6.50 |
| [Babylon.js WebGL](release-050-materials-churn-babylon-webgl-look-parity.json) | 6.51 | 7.43 |
| [PlayCanvas WebGL](release-050-materials-churn-playcanvas-webgl-look-parity.json) | 6.49 | 7.28 |
| [Babylon.js WebGPU FAST snapshot](release-050-materials-churn-babylon-webgpu%253Asnapshot%253Dfast-look-parity.json) | 6.26 | 5.91 |

S3 changes the material of 256 live drawables every frame across 256 uploaded 1024×1024 textures. S8 removes 2,000 of 50,000 live instances before adding their replacements each frame. All eight renderer configurations reported 48,000 live instances after removal and 50,000 after replacement. Rewinding from frame 420 to frame 60 reproduced the live instance fingerprint in every configuration. The maximum difference from the original frame was one RGB level.

## Blended panes and masked foliage

The original S4 reference images disagreed on all three frames. Babylon.js applied tone mapping before alpha compositing. Using a linear HDR target for compositing and applying Neutral tone mapping to the result reduced the worst reference tile error from 28.00 to 10.61. The scene uses the same 5,000 translucent panes and 2,000 alpha-masked leaves in both runs.

All 18 candidate-frame comparisons passed on commit `ce5611e`. The worst tile error against either reference was 11.79. [Zorza.js](release-050-linear-blend-zorza-look-parity.json) · [PlayCanvas WebGPU](release-050-linear-blend-playcanvas-webgpu-look-parity.json) · [Three.js WebGL](release-050-linear-blend-three-webgl-look-parity.json) · [Babylon.js WebGL](release-050-linear-blend-babylon-webgl-look-parity.json) · [PlayCanvas WebGL](release-050-linear-blend-playcanvas-webgl-look-parity.json) · [Babylon.js WebGPU FAST snapshot](release-050-linear-blend-babylon-webgpu%253Asnapshot%253Dfast-look-parity.json)
