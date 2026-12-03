# macOS render comparisons for 0.5.0

Chrome 158.0.8127.36 on Apple M5 captured frames 60, 180 and 420 at 1920×1080. Each candidate shared the same three.js WebGPU and Babylon.js WebGPU reference captures. Results below use commit `ec07613` and engine hash `6ba788e870dadf47`. Every frame must meet both the 6.17 mean and 18.46 local display-RGB error limits.

| Candidate | 500 HTML anchors | Live 1,000-box pile | Static field with fog |
| --- | ---: | ---: | ---: |
| [zorza](release-050-mac-scenes-zorza-look-parity.json) | 3/3 | 3/3 | 3/3 |
| [playcanvas-webgpu](release-050-mac-scenes-playcanvas-webgpu-look-parity.json) | 3/3 | 3/3 | 3/3 |
| [three-webgl](release-050-mac-scenes-three-webgl-look-parity.json) | 3/3 | 3/3 | 0/3 |
| [babylon-webgl](release-050-mac-scenes-babylon-webgl-look-parity.json) | 3/3 | 3/3 | 3/3 |
| [playcanvas-webgl](release-050-mac-scenes-playcanvas-webgl-look-parity.json) | 3/3 | 3/3 | 3/3 |

The anchor checks also verified all 500 label texts and visibility states, and each visible CSS position within 0.12 px of the scene camera. The physics scene advanced the same `pile1000` simulation in all seven backends.

The three.js WebGL fog row exceeded the local error limit against Babylon.js on all three frames. Its worst tile scored 26.23. The stock WebGL shader applies fog after the sRGB conversion, whereas the WebGPU references blend in linear space.
