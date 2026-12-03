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

## Directly lit stone faces

Ray intersection with the fixture's rotated boxes places pixel (180, 525) in frame 60 at (−42.471, 0.744, 4.251) m, 0.291 m inside the nearest face edge. The dot product of the surface normal and the direction toward the sun is 0.403. The ray from the surface to the sun meets no box, and the surface position is outside both spot cones. Pixel (180, 800) hits another stone face under the same visibility conditions, 0.547 m inside its edge.

| Pixel | Candidate | RGB without shadows | RGB with shadows |
| --- | --- | --- | --- |
| (180, 525) | Zorza.js | 113, 114, 110 | 113, 114, 110 |
| (180, 525) | Three.js WebGPU | 113, 114, 111 | 113, 114, 111 |
| (180, 525) | Babylon.js WebGPU | 113, 114, 110 | 84, 84, 82 |
| (180, 525) | PlayCanvas WebGPU | 116, 117, 113 | 85, 86, 83 |
| (180, 800) | Three.js WebGPU | 123, 124, 120 | 123, 124, 120 |
| (180, 800) | Babylon.js WebGPU | 122, 123, 120 | 93, 93, 91 |
| (180, 800) | PlayCanvas WebGPU | 126, 126, 123 | 102, 102, 99 |

Babylon.js produced the same differences in a repeat with back-face casters. These two lit face interiors are useful probes for testing directional normal bias in units of shadow texels. The same test can verify that the floor retains its contact shadows at the 98% mask threshold.

## Directional bias per cascade

Babylon.js now derives its directional normal offset from the world-space width of each shadow-map texel. The 1080p repeat completed all 30 captures and all nine unshadowed controls. The point at (180, 525) rose from RGB (84, 84, 82) to (96, 97, 94) under shadows. At (180, 800) it rose from (93, 93, 91) to (116, 117, 114).

| Frame | Reference mask agreement | Reference RGB before | Reference RGB after | Zorza.js vs Babylon.js after |
| --- | ---: | --- | --- | --- |
| 60 | 98.70% | 16.78 / 32.62 | 6.57 / 14.02 | 5.75 / 13.30 |
| 180 | 99.13% | 16.41 / 31.44 | 6.34 / 14.10 | 5.77 / 12.76 |
| 420 | 98.95% | 15.59 / 31.18 | 6.61 / 15.21 | 6.04 / 13.78 |

Babylon.js WebGL agrees with Babylon.js WebGPU on at least 99.98% of the mask pixels in each frame. Zorza.js fits the RGB tolerances against both references at all three frames. The reference mean still exceeds 6.17, so the overall verdict remains reference disagreement.

### Lighting and ground contact

An offline ray test sampled every eighth pixel in frames 60, 180 and 420. Rays intersected the same rotated caster boxes as the fixture. The analysis used points outside both spot cones and discarded pixels with a luminance step in the unshadowed reference. Open faces also needed a clear sun ray and a margin from the face edge. A ground sample counted as contact when the first blocker on its sun ray was within 0.7 m.

| Renderer | Mean luminance lost on open sides (18,947 samples) | Mean luminance lost on open tops (7,494 samples) | Contact samples below half their unshadowed luminance (357 samples) |
| --- | ---: | ---: | ---: |
| Zorza.js | 0.88 | 0.01 | 83.75% |
| Three.js WebGPU | 0.16 | 0.00 | 90.48% |
| Babylon.js WebGPU, fixed world offset | 20.33 | 27.45 | 84.87% |
| Babylon.js WebGPU, per-cascade offset | 8.08 | 7.57 | 78.15% |
| PlayCanvas WebGPU | 14.38 | 12.95 | 84.03% |

The per-cascade offset recovers direct light on the boxes and also lightens physically blocked ground near the casters. In the far cascade, 27 of 37 contact samples crossed the half-luminance threshold with Babylon.js's fixed offset. The per-cascade offset reduced that count to 17. PlayCanvas's open-top loss rises from 4.26 in cascade two to 16.39 in cascade four. This is consistent with depth-filtering and bias operating at different world scales. Additional normal offset risks losing more contact shadow. The recorded verdict is reference disagreement.

[Zorza.js repeat](release-050-s1-cascade-bias-zorza-look-parity.json) · [PlayCanvas repeat](release-050-s1-cascade-bias-playcanvas-webgpu-look-parity.json) · [Babylon.js WebGL repeat](release-050-s1-cascade-bias-babylon-webgl-look-parity.json)

[Zorza.js measurements](release-050-s1-far-only-zorza-look-parity.json) · [PlayCanvas measurements](release-050-s1-far-only-playcanvas-webgpu-look-parity.json)
