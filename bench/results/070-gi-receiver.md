# Diffuse irradiance receiver checks

The controlled fixture exercised the public scene API from the installed tarball built at `77644de` on h3, Linux x86-64, a Ryzen 9 9900X and a hardware RDNA 4 adapter in Chrome 158.0.8127.107. The fixture rendered a white opaque receiver at the centre of a 2×2×2 grid, with direct, hemisphere and environment light off. This is a correctness diagnostic. The tarball SHA-256 is `9c0e220f4ab7a7ad2df7e1b4a7c015f0f89ac790e63e1d09eaba395cbf34e8eb`.

| Backend | Direct-only and all blocked, RGB8 | All clear and one visible corner, RGB8 | Resident grid bytes | Checks |
| --- | --- | --- | ---: | ---: |
| WebGPU | 0, 0, 0 | 137, 188, 99 | 1,088 | 7/7 |
| WebGL 2 | 0, 0, 0 | 137, 188, 99 | 4,096 | 7/7 |
| WebGL 2 with float colour targets masked | 0, 0, 0 | 137, 187, 98 | 4,096 | 7/7 |

The clear field used linear RGB irradiance divided by π of `[0.25, 0.5, 0.125]`. The partial case kept one of eight equal-weight corners visible and matched the entirely clear field. All blocked corners returned to the direct-only floor. An eight-probe update and a one-probe update uploaded exactly 1,152 bytes combined. Buffers, textures and render targets returned to their warmed totals after scene destruction. No GPU errors or late compiles were reported.

## Installed package

All 22 package checks passed at `77644de` on macOS with Node 26.13.0 and Vite 8.4.0, including the supported TypeScript consumer configurations and both backend startup budgets. The WebGPU start was 375,434 bytes minified and 116,962 bytes Brotli. The WebGL 2 start was 306,298 bytes minified and 98,805 bytes Brotli. Both compressed sizes pass with the existing 0.2% tolerance.

This fixture isolates interpolation, energy and resource ownership. The dynamic room and matched-quality performance gates are tracked separately. [GI plan](https://github.com/Arkazzae/zorza.js/blob/v0.7.0/docs/development/plan-0.7.0-gi.md)

Build a site containing `src`, `shaders`, `examples/lifecycle` and `bench/gi/receiver`. Then run the same page with forced `backend=webgpu` and `backend=webgl2`. Add `limited=1` to the WebGL 2 case to mask float colour targets.

```sh
node tools/shot.ts --root site --mode plain --size 120x100 \
  --page bench/gi/receiver/index.html --url-params backend=webgpu --frames 1
```

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-gi-receiver/`.
