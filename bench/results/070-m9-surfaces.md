# Chunked sandbox and artillery surfaces

The public [sandbox and artillery example](../../examples/2d-worlds/index.html) exercises the engine's chunked surfaces, palettes, camera helpers and shape batches. Its fixture passed on Apple M5 hardware WebGPU and WebGL 2, using Chrome 158.0.8127.36.

| Fixture | Verified on each backend |
| --- | --- |
| Fractional zoom and DPR | All 5,000 pixels matched the same surface drawn as a single texture. |
| Half-settled 448 × 252 sandbox | 114,688 bytes submitted, equal to 128 complete tile-marked rows of two-byte cells. A second flush submitted zero bytes. |
| 8192 × 2048 artillery terrain | The 1,024-texel page cap made 16 pages, four visible. Carving a crater across the page boundary submitted 65,536 bytes. A second flush submitted zero bytes. |
| GPU validation | Zero reported errors and late compiles. |

The browser check uses a fresh profile per backend. Node checks cover clipped page edges, typed-array offsets, destruction and retrying an upload that throws. The 896 × 504 workload has supplementary h3 timings. The release timing gate still needs paired comparisons on M5 under the official queue. [WebGPU report](070-m9-surfaces/webgpu.json) · [WebGL 2 report](070-m9-surfaces/webgl2.json) · [Artillery frame](070-m9-surfaces/webgpu.png)

```sh
npm run build
node tools/shot.ts --page examples/2d-worlds/index.html --url-params fixture=1\&backend=webgpu --size 640x360 --frames 2
```


## Half-settled board

The original h3 diagnostic used engine and harness revision `23f36b0ac2ac96092170870c3d1838bb5898f0ee`, Chrome 158.0.8127.107 and a Radeon AI PRO R9700. The board updates 252 rows of 896 RG8 cells. The 16-texel tile boundaries extend the upload to 256 rows. After initialization, every chunked frame uploaded 458,752 bytes, or 50.8% of the 903,168-byte full upload. All lanes matched the CPU image. [WebGPU runs](070-2d-feature-diagnostics/chunks-webgpu.json) · [WebGL 2 runs](070-2d-feature-diagnostics/chunks-webgl2.json)

| Backend | Chunked lane A CPU mean | Full RG8 CPU mean | Canvas2D CPU mean | Chunked minus full / Canvas2D |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 0.524 ms | 0.561 ms | 0.431 ms | −0.037 / +0.093 ms |
| WebGL 2 | 0.413 ms | 0.431 ms | 0.269 ms | −0.018 / +0.144 ms |

Across all three native control launches, chunked CPU means ranged from 0.524 to 0.588 ms on WebGPU and from 0.272 to 0.413 ms on WebGL 2. A single full-upload launch per backend fell within or close to the control spread. The Canvas2D means were lower than all observed native controls.

The earlier phase profile attributed about 0.358 ms on WebGPU and 0.342 ms on WebGL 2 to the fixture's cell writes. Dirty marking took about 0.011 and 0.013 ms. Flush and upload submission took 0.211 ms on WebGPU and 0.047 ms on WebGL 2. Joining all 16 horizontal runs into one page upload changed those costs to 0.212 and 0.039 ms with the same bytes and pixels. Frame CPU time did not improve in either backend's three interleaved pairs. This leaves WebGPU submission as the larger engine-owned cost. [Phase profile and prior vertical-merging trial](070-2d-feature-diagnostics.md#chunked-surface-phase-profile)

The same archive contains a separate single diagnostic group on baseline `8490dd91d63343931cb06e83d35e68f18ce77edc`. Chunked lane A, full RG8 and Canvas2D clocked 0.574, 0.646 and 0.568 ms on WebGPU and 0.449, 0.419 and 0.499 ms on WebGL 2. In its phase window, WebGPU flush and submission was 0.163 ms for chunks and 0.257 ms for a full upload. WebGL 2 measured 0.043 ms for both modes. Canvas2D recolouring took 0.463 ms on the WebGPU launch group and 0.381 ms on the WebGL 2 group. Its dirty `putImageData` was 0.049 and 0.042 ms, respectively. The ordering against Canvas2D and full uploads varied across diagnostic groups. [Comparator phase samples](070-2d-feature-diagnostics/m9-phases-h3.json)

## Bounded upload views

The trial keeps horizontal runs and uses a cached typed-array view for each full-width tile row. A full-width run occupies one contiguous byte range, so the trial passes that exact range with a zero source offset. The cache uses views of the original backing buffer and retains the caller's typed-array offset. Partial-width runs and paged terrain keep the original strided writes. The trial tests whether passing the whole backing view to the browser accounts for the WebGPU submission cost. [Reproduction patch](070-m9-surfaces/bounded-rows.patch)

The comparison uses clean archives of `8f914a51f77bb14e68c4c17c1e2ec6c761c6b50b`, with the patch applied to one archive only. Both variants use Linux h3, AMD Ryzen 9 9900X, Radeon AI PRO R9700 with RADV, and Chrome on Xvfb. The paired launches use the existing half-settled workload, with 24 warm-up frames, 72 timing frames and a separate 72-frame CPU phase window. Each variant is launched with a fresh browser profile.

Chrome 158.0.8127.107 resolves to Chromium `03768130ff041b65ae5b9ec12e4f1902756ffb44`. Blink offsets the input pointer before passing it to Dawn and caps the payload at the texture copy footprint. For a full-width 896 × 16 RG8 run that footprint is 28,672 bytes in both variants. A bounded view therefore submits the same renderer-to-GPU payload as the full backing view with an offset. [Queue implementation](https://chromium.googlesource.com/chromium/src/+/03768130ff041b65ae5b9ec12e4f1902756ffb44/third_party/blink/renderer/modules/webgpu/gpu_queue.cc#309) · [Copy footprint calculation](https://chromium.googlesource.com/chromium/src/+/03768130ff041b65ae5b9ec12e4f1902756ffb44/third_party/blink/renderer/modules/webgpu/texture_utils.cc#196)

Both variants matched the CPU image at all 451,584 board pixels and submitted 458,752 bytes on each measured draw. The moving-patch output matched and used 4,096 bytes. Both hardware backends also matched all 5,000 captured pixels after editing across both texture-page axes at fractional zoom and DPR. The seam edit submitted 576 bytes, the 448 × 252 sandbox submitted 114,688 bytes, and the artillery crater submitted 65,536 bytes on a 16-page map with four visible pages. All native fixtures reported zero GPU errors and late compiles. The baseline passed all three chunked-surface Node tests. The trial passed those and a fourth test that checks all five formats, pre-offset source arrays, clipped edge rows and reuse of a live backing view.

| Backend | Cell writes | Mark dirty | Flush and submission | Draw | CPU frame |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU | 0.354 / 0.338 | 0.001 / 0.010 | 0.192 / 0.193 | 0.047 / 0.049 | 0.626 / 0.676 |
| WebGL 2 | 0.319 / 0.349 | 0.007 / 0.010 | 0.044 / 0.049 | 0.032 / 0.029 | 0.458 / 0.393 |

Each cell shows baseline / bounded milliseconds per frame, using the median of three fresh-profile launch means. Launch order alternated within each pair. The uninstrumented CPU frame improved in all three WebGL 2 pairs, but median flush was 0.005 ms slower in its separate phase window. WebGPU flush was effectively flat and the median frame took 0.050 ms longer. The results did not establish that the bounded view improves the upload path, so the trial stays in the archive and the engine keeps the existing strided upload.

One fresh baseline comparator launch per backend measured 0.768 ms for a full upload and 0.482 ms for dirty Canvas2D on WebGPU, and 0.456 and 0.540 ms on WebGL 2. On WebGPU, the full upload spent 0.307 ms in flush and submission compared with the chunked baseline median of 0.192 ms. WebGL 2 full upload was 0.038 ms in that phase. These Linux samples are diagnostic and use no validated A/A margin. The official M5 comparison still determines the release gate. [All 24 browser launch records, image hashes and Node checks](070-m9-surfaces/bounded-rows-h3.json)

```sh
node --test test/2d/chunked-surface.test.ts
node --input-type=module -e 'import {build, SOURCE_DIRS} from "./tools/build.ts"; await build({root: process.cwd(), outDir: "dist", dirs: [...SOURCE_DIRS, "bench/render2d/workloads", "bench/harness"]})'
CHROME=tools/chrome-xvfb.sh CHROME_HEADLESS=0 \
CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist" \
node tools/shot.ts --page bench/render2d/workloads/index.html --mode plain --size 896x504 --frames 1 \
  --url-params 'fixture=chunks&backend=webgpu&timings=chunks&width=896&height=504'
```

## Staged transport diagnostic

The alternate COPY_SRC transport kept the same cell writes and image. It beat full RG8 on WebGPU and took longer than dirty Canvas2D in both groups. The standalone report records the phase split and the unchanged WebGL 2 controls. [Transport trial](070-m9-surfaces/transport-trial.md)
