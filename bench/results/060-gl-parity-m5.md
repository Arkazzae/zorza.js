# WebGL 2 against WebGPU: visual parity, Apple M5

The 0.6.0 release check "Visual parity" compares WebGL 2 with forced WebGPU at matched settings, against the display-RGB limits of 6.17 mean and 18.46 local, the shadow-mask check (98%) and the post checks (bloom within 5% overall and 10% in the worst ring, depth-of-field edges within 1 px). Every frame below is within, and every mask and post check agrees.

## What ran

- Tree: dev `d9f618cbc646c85fe711223a13effa99b109be30`, frozen as an archive for the whole run: both rows carry engine hash `529a9568a108`.
- Rows: `zorza` (WebGPU) and `zorza-webgl2` (the same bundle with `backend=webgl2`). `engine.backend` was `webgpu` and `webgl2` in every capture.
- Host: Apple M5, Chrome 158.0.8127.36. WebGPU on Metal (adapter `apple`, `metal-3`, not a fallback adapter), WebGL 2 on ANGLE over Metal.
- Bench scenes: `node tools/bench.ts --scenes <scene> --look-parity --look-engine zorza,zorza-webgl2 --res 1920x1080`, frames 60, 180 and 420, and the first completed frame of `load`. Adapter defaults: tier high, 4× MSAA, neutral tone mapping, post off except `post`.
- Viewer scenes: `examples/viewer` at 1280×720, frame 120 held, default tier, each with `shadows=0` as its control.
- Judged with `node bench/quality/zorza-compare.ts images|viewer`, the WebGPU row standing in for both references.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/060-gl-parity-m5-images.json` and `bench/results/060-gl-parity-m5-viewer.json`.

## Bench scenes

Worst frame of each scene:

| Scene | RGB mean / local | Further checks |
|---|---|---|
| static10k | 0.73 / 2.35 | – |
| instances100k | 2.25 / 10.56 | – |
| skinned200 | 0.73 / 1.81 | – |
| lights500 | 0.47 / 2.08 | – |
| load (first frame) | 0.51 / 1.25 | – |
| shadows (S1) | 0.90 / 2.60 | mask 99.96–99.97%; shadows-off control within |
| sway:hook=0 | 0.47 / 1.03 | mask 99.97–99.98%; shadows-off control within |
| post (bloom and depth of field) | 0.59 / 2.73 | bloom 0.88–1.15% overall, 6.08–7.52% in the worst ring; depth-of-field edges within 0.12 px |
| post, bloom only | 0.75 / 2.37 | as above |
| post, depth of field only | 0.44 / 2.69 | edges within 0.12 px |
| post, both off | 0.62 / 2.37 | – |

## Viewer scenes

| Scene | RGB mean / local | Mask agreement |
|---|---|---|
| fog | 0.48 / 1.28 | 100% |
| morph | 0.49 / 0.94 | 99.93% |
| particles | 0.88 / 6.12 | 99.99% |
| placement | 0.42 / 0.83 | 99.96% |
| shadows | 0.27 / 1.45 | 99.84% |
| specular | 0.51 / 1.16 | 99.95% |
| stretch | 0.47 / 1.19 | 99.94% |
| swap | 0.42 / 1.50 | 99.95% |
| unlit | 0.46 / 1.16 | 99.95% |
| uvanim | 0.39 / 0.72 | 99.99% |

Every shadows-off control is within the RGB limits as well.

## 2D

`examples/2d` at 448×252 on both backends, each mode held at frame 30 (`hold=30`): the probe swatches and painter order (`fixture`), the live surface upload (`surface`) and 44 sprites are equal to the pixel. With 1000 sprites, 79 of 112,896 pixels (0.07%) differ, each a whole-pixel coverage flip on a sprite edge at a fractional position: rasterization tie-breaking, not colour or order. Each backend against itself is equal to the pixel.

## The SDR path

`examples/sdr-check` (WebGL 2 without `EXT_color_buffer_float`, against a CPU twin of the 8-bit range compression): 11/11. The two paths differ by at most one 8-bit step on the opaque ramp, and by up to 31 (blended veil) and 67 (additive layer) steps where blending acts on the compressed range, as the twin predicts.
