# Cold load of the 128³ density grid

The M12 gate compares a production-predicted Zorza pack with a grayscale PNG slice sheet of the same R8 grid. The release queue selects `--pack-stream` on WebGPU and WebGL 2. A win requires a qualified paired time-to-pixel comparison and a payload no larger than the PNG. The Apple M5 on AC is the release hardware. [Queue](../qualification-070.md) · [Volume benchmark](../volume/README.md)

## Measurement contract

Each launch starts a fresh Chrome profile and loopback plain server. Both lanes fetch once with `cache: 'no-store'`. The server also sends `Cache-Control: no-store`. The generated files can benefit from the host’s filesystem cache. The streamed lane passes the response stream to the production pack parser, awaits the 128³ section and awaits stream completion. The buffered pack control and PNG lane await an entire `ArrayBuffer`. The PNG lane then decodes and extracts the same R8 slice order. The server serves both assets as full files with the same loopback conditions and no network throttling. The benchmark models one complete density asset. The weather example consumes its cloud as soon as the named section resolves, which could matter for a pack with later sections. [Cold fixture](../volume/load.ts) · [Test server](../../tools/serve.ts) · [Weather loader](../../examples/weather-map/main.ts)

At `88477b6` the fixture requires a single browser Resource Timing fetch for the exact URL. It verifies HTTP 200, positive observed `encodedBodySize` equal to the expected asset length, the same `decodedBodySize` for the uncompressed HTTP response, and `transferSize` larger than the body. The gate's existing `payloadBytes` field uses observed `encodedBodySize`. The report also retains `transferSize`, the browser’s response transfer accounting including header overhead. Missing entries, mismatches and zero-transfer cache responses fail the launch before a verdict can qualify. [Transfer check](../volume/load.ts)

The timer ends after the first submitted volume frame yields a readable center RGBA pixel. The raster sample verifies volume emission before the report can qualify. The unlit backdrop’s maximum linear red is 0.11, about 93.2 in sRGB8 with tone mapping disabled. Requiring red above 100 and alpha 255 leaves room for quantization and rejects the backdrop alone. The driver requires identical first RGBA samples within a run and checks the decoded SHA-256 against the R8 generator. This measures fetch to canvas readback. The later browser screenshot is a separate compositor capture after the warm-up. [Backdrop](../volume/field.ts) · [Fixture settings](../volume/page.ts) · [Result checks](../volume/run.ts)

The older h3 diagnostic recorded 214,705 pack bytes and 285,898 PNG bytes at `e28904c`. Whole-page response payload totals were 1,935,592 and 2,006,785 bytes with 162 HTTP 200 responses each. Their delta equals the 71,193-byte asset-size delta. That diagnostic used lengths from pack metadata or the decoded response buffer for its per-asset result.

## h3 diagnostic at `88477b6`

All 20 launches completed at 640 × 360 on the medium tier in headful Chrome 158.0.8127.107 under Xvfb. Both hardware backends used Radeon AI Pro R9700 with RADV. All lanes read first-pixel RGBA `207/211/222/255` and reproduced R8 SHA-256 `baad72d3ff45e451d4d505ba4c4e0d256ccd41900218b9bb2f13facfd6a0efb9`. Chrome and Zorza recorded zero GPU errors and late compiles.

| Asset | File encoding | Encoded body bytes | Decoded HTTP body bytes | Browser transfer bytes |
| --- | --- | ---: | ---: | ---: |
| Pack | Adjacent-slice predictor and DEFLATE | 214,705 | 214,705 | 215,005 |
| PNG | Grayscale with Up filter | 285,898 | 285,898 | 286,198 |

The pack saved 71,193 body bytes (24.9%) on both backends and with both reader paths. Chrome accounted for an additional 300 bytes on each response.

| Backend | Reader | Pack fetch to first readable pixel, four controls (ms) | PNG (ms) |
| --- | --- | --- | ---: |
| WebGPU | Stream | 77.0 / 53.1 / 50.4 / 51.2 | 59.9 |
| WebGPU | Buffer | 77.8 / 51.0 / 53.4 / 51.2 | 59.7 |
| WebGL 2 | Stream | 85.3 / 72.5 / 73.9 / 70.3 | 84.0 |
| WebGL 2 | Buffer | 72.3 / 71.2 / 71.9 / 72.0 | 84.0 |

Each row contains one diagnostic launch group. The release timing verdict still requires nine valid groups and calibrated controls on the M5.

Two WebGPU stream controls on a disposable copy failed as intended. Clearing Resource Timing immediately before `assetTransfer` rejected a decoded and rendered pack with zero asset resource entries. Constructing the same scene with an empty volume list yielded `93/82/75/255` on its first frame and failed the emission check. The archived reports preserve both failure reasons.

## Reproduction

Run these commands from a checkout at the tested revision with the host's Chrome configuration. h3 uses headful Xvfb with Chrome's ANGLE Vulkan path for both backends. Hold the shared benchmark lock and use scratch space on `/srv/storage` for `TMPDIR` and browser caches.

```bash
reports=$(mktemp -d "${TMPDIR:-/tmp}/zorza-cold-report.XXXXXX")
for backend in webgpu webgl2; do
  node bench/volume/run.ts --case pack --backend "$backend" \
    --pack-stream --diagnostic --reps 1 --out "$reports/$backend-stream.json"
  node bench/volume/run.ts --case pack --backend "$backend" \
    --diagnostic --reps 1 --out "$reports/$backend-buffer.json"
done
```

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-volume-diagnostics/`, and as `bench/results/070-volume-cold-pack-h3.json.gz`.
