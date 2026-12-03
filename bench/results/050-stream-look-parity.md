# Streaming comparisons on macOS

Chrome 158.0.8127.36 captured the streaming scene at 1920×1080 at frames 60, 180 and 420. The road uses 16 file-backed tiles and one continuous camera path. The last capture waits for every tile to finish loading. The GLBs and packs each contain 202,560 triangles across the 16 files, with the same six materials per tile. The GLBs total 14,271,440 bytes and the packs total 2,463,296 bytes.

| Candidate | Stream frame 60 | Stream frame 180 | Stream frame 420 | Cold load first frame |
| --- | ---: | ---: | ---: | ---: |
| Zorza.js | 3.55 / 5.88 | 3.62 / 5.88 | 3.59 / 5.88 | 2.50 / 5.95 |
| PlayCanvas WebGPU | 3.27 / 5.67 | 3.34 / 5.67 | 3.30 / 5.67 | 3.92 / 9.76 |
| Three.js WebGL | 3.30 / 5.69 | 3.36 / 5.69 | 3.33 / 5.67 | 2.94 / 6.28 |
| Babylon.js WebGL | 3.30 / 5.69 | 3.37 / 5.70 | 3.33 / 5.67 | 3.01 / 6.41 |
| PlayCanvas WebGL | 3.30 / 5.69 | 3.36 / 5.69 | 3.33 / 5.67 | 4.03 / 9.85 |
| Babylon.js WebGPU FAST | 3.27 / 5.67 | 3.34 / 5.67 | 3.31 / 5.67 | 2.93 / 6.37 |

Each cell gives the higher mean and the higher worst-tile RGB errors from its comparisons with three.js WebGPU and Babylon.js WebGPU on the 0–255 scale. The mean limit is 6.17 and the worst-tile limit is 18.46. All 18 streaming comparisons and all six cold-load comparisons pass. Babylon.js FAST was rechecked after restarting its snapshot for every active tile.

[Raw comparisons](050-stream-look-parity.json) · [Streaming workload](../render.md#streaming-a-camera-route)
