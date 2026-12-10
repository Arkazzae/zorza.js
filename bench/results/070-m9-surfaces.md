# Chunked sandbox and artillery surfaces

The public [sandbox and artillery example](../../examples/2d-worlds/index.html) exercises the engine's chunked surfaces, palettes, camera helpers and shape batches. Its fixture passed on Apple M5 hardware WebGPU and WebGL 2, using Chrome 158.0.8127.36.

| Fixture | Verified on each backend |
| --- | --- |
| Fractional zoom and DPR | All 5,000 pixels matched the same surface drawn as a single texture. |
| Half-settled 448 × 252 sandbox | 114,688 bytes submitted, equal to 128 complete tile-marked rows of two-byte cells. A second flush submitted zero bytes. |
| 8192 × 2048 artillery terrain | The 1,024-texel page cap made 16 pages, four visible. Carving a crater across the page boundary submitted 65,536 bytes. A second flush submitted zero bytes. |
| GPU validation | Zero reported errors and late compiles. |

The browser check uses a fresh profile per backend. Node checks cover clipped page edges, typed-array offsets, destruction and retrying an upload that throws. The release timing gate still needs the 896 × 504 workload and the paired full-upload and Canvas2D comparisons. [WebGPU report](070-m9-surfaces/webgpu.json) · [WebGL 2 report](070-m9-surfaces/webgl2.json) · [Artillery frame](070-m9-surfaces/webgpu.png)

```sh
npm run build
node tools/shot.ts --page examples/2d-worlds/index.html --url-params fixture=1\&backend=webgpu --size 640x360 --frames 2
```
