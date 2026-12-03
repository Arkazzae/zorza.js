# Shadow comparisons on macOS

Chrome 158.0.8127.36 captured frames 60, 180 and 420 at 1920×1080 with shadows enabled and disabled. All 24 captures completed. The fixture has 2,000 casters, four 1024² sun cascades spanning 120 m and two 1024² spot shadow maps.

The first run put the reference cameras' far plane at 180 m. It cut off a strip of the receiving floor in frame 180 and produced a worst-tile error of 59.26 between Zorza.js and three.js with shadows disabled. A 260 m far plane includes the whole floor and brings the same comparison to 3.19. All six candidate-frame controls now pass.

| Candidate | Frame | Mask agreement vs three.js / Babylon.js | RGB outside edge tiles vs three.js | RGB outside edge tiles vs Babylon.js |
| --- | ---: | --- | --- | --- |
| Zorza.js | 60 | 98.70% / 99.17% | 1.22 / 9.92 | 15.63 / 31.61 |
| Zorza.js | 180 | 99.12% / 99.42% | 1.02 / 8.22 | 15.66 / 31.43 |
| Zorza.js | 420 | 98.98% / 99.32% | 0.92 / 10.99 | 14.84 / 31.18 |
| PlayCanvas WebGPU | 60 | 98.59% / 99.08% | 9.44 / 19.32 | 9.40 / 21.58 |
| PlayCanvas WebGPU | 180 | 99.11% / 99.41% | 9.29 / 17.74 | 9.30 / 20.46 |
| PlayCanvas WebGPU | 420 | 98.84% / 99.22% | 8.84 / 17.78 | 8.81 / 20.38 |

RGB values are mean / worst tile on the 0–255 scale. Every measured mask pair reaches 98%. The three.js and Babylon.js references differ outside the shadow-edge tiles by a mean of 15.59–16.78, above the 6.17 limit. All six candidate-frame results therefore retain the reference-disagreement verdict.

[Zorza.js measurements](release-050-s1-far-only-zorza-look-parity.json) · [PlayCanvas measurements](release-050-s1-far-only-playcanvas-webgpu-look-parity.json)
