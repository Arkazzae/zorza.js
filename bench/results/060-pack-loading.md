# Pack loading with compressed textures

This is the "Pack loading" release check of [plan 0.6.0](../../docs/development/plan-0.6.0.md#release-checks) for the plan row "GPU-compressed textures in packs". It was run at revision 2895925 (feat(scene): check each staged description as createScene does) on an Apple M5 in Chrome 158.0.8127.36 (headless, 1920 × 1080, DPR 1, tier `high`), with WebGPU on Metal and WebGL 2 on ANGLE's Metal renderer. The pack is the example [`foliage.bin`](../gen/compressed-pack.ts): a 512 × 512 masked leaf sheet (sRGB) and a 512 × 512 normal map, each with its BC7 or BC5 variant beside the PNG image.

## Loading

The viewer drew the pack through `createScene` (`scene=pack&file=packs/foliage.bin`) on each backend. Each backend ran twice: once on a device that samples BC, and once with BC switched off (`disable=texture-compression-bc` on WebGPU, `disable=EXT_texture_compression_bptc,EXT_texture_compression_rgtc` on WebGL 2), so the reader loaded the images. Each configuration ran 7 times, interleaved, with `tools/shot.ts --frames 30`. All 28 runs reported no late compiles and no GPU errors.

| Backend | Textures loaded as | Scene build, median (min–max) | Page ready, median | Resident texture bytes |
| --- | --- | ---: | ---: | ---: |
| WebGPU | BC7 + BC5 | 8.9 ms (8.7–14.8) | 221 ms | 1 269 826 |
| WebGPU | images | 9.8 ms (9.2–15.4) | 220 ms | 2 667 872 |
| WebGL 2 | BC7 + BC5 | 30.1 ms (28.6–39.3) | 245 ms | 1 257 524 |
| WebGL 2 | images | 35.2 ms (33.4–47.4) | 238 ms | 2 655 570 |

- **Transferred.** The pack is 489 857 bytes either way, because it carries the variants and the images. The variant-only pack (`foliage-lean.bin`, only for devices with BC) is 264 097 bytes.
- **Uploaded.** With BC, the two textures upload 699 104 bytes of levels, the whole chains as packed. With images, they upload their base levels and the engine generates the mips on the GPU. The leaf sheet's base level is 1 048 576 bytes as RGBA8. The normal map's is 524 288 bytes as RG8.
- **Resident.** The two textures take 699 104 bytes as variants and 2 097 150 bytes as images with their mips, a difference of 1 398 046 bytes. That is the whole difference between the rows of each backend; the rest is the viewer's environment and targets. `PackLevel.textureBytes` gives the same per-texture figures (`examples/compressed-check` checks them against the engine's memory counters).
- **Timing.** An earlier set of runs, taken while other test suites loaded the machine, showed outliers up to 335 ms of scene build. The interleaved runs above were taken at a load average of 3 to 13.

## Image quality

[`examples/compressed-check`](../../docs/development/gpu-testing.md) reads back every level of both textures after the engine uploads them. On both backends, the BC7 levels matched the reference decoder at every texel, and the BC5 levels were within 1/255 of it. With BC off, the images matched the source at their base level, and the mips the engine generated were within 3/255 of the packer's.

## Not yet covered

The release check also asks for shared texture lifetime after a region is evicted, on hardware. In Node, the streamed tiles of `test/scene/stream-packs.test.ts` share BC variants across regions by key and format and release them with the last region. On a GPU this waits for the scene edit appliers (RFC 22), through which streamed regions are published.

## Rerun

```sh
node tools/build.ts
node bench/gen/compressed-pack.ts dist/examples/viewer/packs
node tools/shot.ts --page examples/viewer/index.html --frames 30 \
  --url-params "scene=pack&file=packs/foliage.bin&backend=webgl2&shot=1"
node bench/gen/compressed-check.ts dist/examples/compressed-check
node tools/shot.ts --page examples/compressed-check/index.html --url-params "backend=webgl2"
```

Add the `disable=` parameter above for the image runs. Repeat with `backend=webgpu` for the WebGPU runs.
