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
