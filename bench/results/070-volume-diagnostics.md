# Volume workload diagnostics

Chrome 158.0.8127.36 on Apple M5 hardware, on battery. Each timing column shows the median of 24 frame samples inside one launch. Three native launches show the variance of this diagnostic. The timing gate requires nine clean AC groups with validated native controls.

| Workload | RGB RMSE, volume / slices | Density RGB RMSE | Silhouette RGB RMSE | Native A / B / C ms | Slices | Slice ms | Backdrop ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 cloud, WebGPU | 0.515 / 0.464 | 0.299 / 0.588 | 0.626 / 0.534 | 5.112 / 7.012 / 6.128 | 10 | 3.146 | 0.983 |
| 2560 × 1664 cloud, WebGPU | 0.563 / 0.624 | 0.672 / 0.757 | 6.402 / 2.467 | 11.829 / 13.500 / 10.912 | 8 | 4.129 | 2.032 |
| 1920 × 1080 cloud, WebGL 2 | 0.637 / 0.464 | 0.300 / 0.588 | 0.626 / 0.534 | 6.579 / 5.770 / 4.333 | 10 | 5.569 | 3.335 |

The slice count met the independent error tolerance for the full frame, dense pixels and the silhouette of the building that clips the volume. The WebGPU volume lanes took longer than slices at both sizes. At 2560 × 1664, slices also produced a lower error around the building silhouette. WebGL 2 overlapped the control range. The full GPU measurement includes forward A, volume integration, compositing, forward B and final output. No first-frame compile or GPU error was observed.

[1080 WebGPU](070-volume-diagnostics/cloud1080-mac-webgpu.json) · [1664 WebGPU](070-volume-diagnostics/cloud1664-mac-webgpu.json) · [1080 WebGL 2](070-volume-diagnostics/cloud1080-mac-webgl2.json)
