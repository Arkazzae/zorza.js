# Diffuse irradiance receiver checks

The controlled fixture exercised the public scene API at `d496ed5` on h3, Linux x86-64, a Ryzen 9 9900X and a hardware RDNA 4 adapter in Chrome 158.0.8127.107. The fixture rendered a white opaque receiver at the centre of a 2×2×2 grid, with direct, hemisphere and environment light off. This is a correctness diagnostic.

| Backend | Direct-only and all blocked, RGB8 | All clear and one visible corner, RGB8 | Resident grid bytes | Checks |
| --- | --- | --- | ---: | ---: |
| WebGPU | 0, 0, 0 | 137, 188, 99 | 1,088 | 7/7 |
| WebGL 2 | 0, 0, 0 | 137, 188, 99 | 4,096 | 7/7 |
| WebGL 2 with float colour targets masked | 0, 0, 0 | 137, 187, 98 | 4,096 | 7/7 |

The clear field used linear RGB irradiance divided by π of `[0.25, 0.5, 0.125]`. The partial case kept one of eight equal-weight corners visible and matched the entirely clear field. All blocked corners returned to the direct-only floor. An eight-probe update and a one-probe update uploaded exactly 1,152 bytes combined. Buffers, textures and render targets returned to their warmed totals after scene destruction. No GPU errors or late compiles were reported. [WebGPU](070-gi-receiver/webgpu.json) · [WebGL 2](070-gi-receiver/webgl2.json) · [WebGL 2 masked](070-gi-receiver/webgl2-limited.json)

This fixture isolates interpolation, energy and resource ownership. The dynamic room and matched-quality performance gates are tracked separately. [GI plan](../../docs/development/plan-0.7.0-gi.md)

Build a site containing `src`, `shaders`, `examples/lifecycle` and `bench/gi/receiver`. Then run the same page with forced `backend=webgpu` and `backend=webgl2`. Add `limited=1` to the WebGL 2 case to mask float colour targets.

```sh
node tools/shot.ts --root site --mode plain --size 120x100 \
  --page bench/gi/receiver/index.html --url-params backend=webgpu --frames 1
```
