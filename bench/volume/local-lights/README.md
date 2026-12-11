# Corridor smoke local-light parity

The probe calls the timing fixture's backdrop, 32³ density generator and light placement builder at 1920 × 1080. It records full-frame RGB differences for the four smoke phases with 4, 16 and 64 lights. The check allows one display code per channel. Both frames must report the expected live light count, the requested culling mode, zero cluster overflow and exactly 32,768 bytes of density upload. The flat pass is also drawn once with each light muted at phase zero. A difference of more than one code in at least one pixel confirms that the light contributes to the flat reference.

Use a hardware WebGPU browser. On Linux, configure Chrome with the [GPU testing guide](../../../docs/development/gpu-testing.md). On a shared benchmark machine, hold its benchmark lock. Set `TMPDIR` to the intended scratch disk before creating the stage.

```sh
stage=$(mktemp -d)
node tools/build-package.ts --out "$stage/package"
npm pack "$stage/package" --quiet --pack-destination "$stage"
mkdir "$stage/unpacked"
tar -xzf "$stage/zorzajs-0.7.0-dev.tgz" -C "$stage/unpacked"
node --input-type=module -e '
  import { build } from "./tools/build.ts";
  await build({root: process.cwd(), outDir: process.argv[1],
    dirs: ["bench/volume", "examples/lifecycle"]});
' "$stage/site"
ln -s "$stage/unpacked/package/dist/src" "$stage/site/src"
ln -s "$stage/unpacked/package/dist/shaders" "$stage/site/shaders"
node tools/shot.ts --root "$stage/site" --mode plain --size 1920x1080 --frames 1 --timeout 150 \
  --page bench/volume/local-lights/index.html --out "$stage/smoke.png" > "$stage/parity.json"
```

The site serves the engine and shaders from the unpacked tarball at the paths consumed by the benchmark fixture. The image is a screenshot of the final clustered phase. GPU timing uses the separate [volume runner](../README.md).

## Flat reference coverage

The renderer writes the scene's live light count into `frame.counts.x`. The flat branch in the volume shader walks that many contiguous light records. The clustered branch takes a list of light indices for the sample's cell. The two branches share the same range, cone, layer, phase function and attenuation calculations. Overflow falls back to the full flat walk. [Renderer](../../../src/render/renderer.ts) · [Volume shader](../../../shaders/volume.wgsl.ts) · [Cluster overflow](../../../src/render/cluster-lights.ts)

The original fixture spaced columns by 1.24 units. The outer spot axes at x = −4.34 fell outside the smoke's x extent of ±4.10. On h3, muting those spots changed no pixel by more than one code. Their indices were 0 for 4 lights, 0 and 8 for 16 lights, and every eighth index starting at 0 for 64 lights. Every other index changed the image. Bringing the outer axes to x = ±3.85 restored a measured contribution except for two corner spots where the 3D field falls to zero. The final placement uses 1.0 × 0.52 spacing in x and y, with the most distant axes at x = ±3.50 and y = ±1.82. At that corner the sum of the normalized fourth powers of x and y is about 0.84, leaving density along the axis around z = 0. Historical timing captures used the original placement. [Original placement diagnostic](../../results/070-volume-diagnostics/lights-stock-placement-h3-parity.json) · [Horizontal-only diagnostic](../../results/070-volume-diagnostics/lights-horizontal-placement-h3-parity.json) · [Historical timing diagnostic](../../results/070-volume-diagnostics/lights64-mac-webgpu.json)

## Packaged result on h3

The probe passed 9 checks on Chrome 158.0.8127.107 and a hardware AMD RDNA 4 Vulkan adapter. Clustered and flat produced identical RGB bytes in all 12 frame comparisons at 1920 × 1080 across the three light counts and four smoke phases. Both modes reported the requested counts and 32,768 bytes of density upload per frame. The clustered pass reported zero overflows. All 84 single-light mute probes changed the flat image by more than one code. The table shows the light with the fewest affected pixels for each count.

| Lights | Cluster entries | Pixels changed by more than one code | Largest RGB difference for that light |
| ---: | ---: | ---: | ---: |
| 4 | 268 | 5,082 | 29 |
| 16 | 1,232 | 5,110 | 40 |
| 64 | 4,528 | 4,315 | 26 |

Across all 84 probes, the smallest per-light maximum was 23 codes on spot 48 in the 64-light scene, with 4,900 affected pixels. The run used the production tarball from `b1b98caab8bb68461e59aca5ed3b3759f37872e5` and the light placement at `559cfe3`. The tarball SHA-256 was `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`. The corrected scenes need a fresh performance run on the release machine. [Raw h3 report](../../results/070-volume-diagnostics/lights-h3-packaged-parity.json)
