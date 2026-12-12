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

## Driver smoke at 1280×720

Babylon.js WebGPU FAST ran in both capped and uncapped modes on the release Mac. Both launches requested and prepared all 16 GLBs, rendered the last view at frame 383, and replayed the initial view at frame 16 with a thumbnail correlation of 1 and MAD of 0. GPU errors were zero.

| Mode | Requests during timing | Tiles ready during timing | Tiles drawn during timing | Tiles prepared by verification |
| --- | ---: | ---: | ---: | ---: |
| Capped | 16 | 16 | 16 | 16 |
| Uncapped | 16 | 7 | 7 | 16 |

Both launches were marked DIRTY due to background load. The uncapped record also flags the seven tiles drawn during the measured windows. The remaining preparations and the last-frame check took place after timing stopped.

[Streaming workload](../render.md#streaming-a-camera-route)

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/050-stream-look-parity.json`.
