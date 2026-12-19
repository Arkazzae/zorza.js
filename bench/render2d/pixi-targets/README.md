# Transparent canvas and render textures

Use the [isolated PixiJS 8.23.0 install](../pixi-compare/README.md#production-comparison). Each invocation needs an empty output directory. With no timing switches the runner compares images on both backends. It never changes engine defaults.

```sh
for scene in canvas layer layer-batched; do
  for space in native unorm linear; do
    node tools/bench/pixi-targets.ts --pixi .shots/pixi823 --scene "$scene" --space "$space" --out ".shots/alpha-$scene-$space"
  done
done
```

The same 512 × 288 scene moves 16 nearest-sampled primary-colour sprites on integer boundaries. Partial coverage includes thin edges and a green-over-red overlap. The **canvas** case draws directly to a transparent canvas. The **layer** case draws into a transparent target, samples it over black and white in a second scene and changes both position and layer opacity. The blue channel isolates background transmission.

The separate **layer-batched** scenario sets `batchTextures: true` on Zorza's final two-sprite scene only. The original **layer** remains the control. Both await scene readiness inside first use, including module loading and pipeline compilation. Batching combines the background and layer into one draw. Both scenarios still run four Zorza passes, including straight-alpha resolve and canvas presentation. Compare their raw first-use reports separately and never pool control windows across scenarios.

**Native** uses Pixi's normal UNORM blending. **Linear** uses sRGB targets to store linear-light blending results, as Zorza does. **Unorm** keeps the intermediates in linear UNORM8 to isolate quantization. Both use the same primary inputs (0 and 1 map to themselves). A Pixi mesh presents the final composition. It divides by coverage, encodes sRGB and premultiplies again for the browser. The extra attachment and draw count towards Pixi work. This interpretation only holds for the primary-colour fixture. It is not a general colour conversion for imported images.

Each renderer is checked against both analytical references. The tolerances identify the blending model. Only zero differing RGB and alpha bytes in both phases unlock timing. A one-level difference is still a failure of exact parity. The runner retains raw reports, screenshots, example mismatches, upload counts, attachment costs and build hashes. Read each backend summary even when the image command exited successfully. A mismatch records a null verdict and blocks timed runs before the first window.

## Qualification after exact parity

Run each scene, space and backend separately, under an exclusive measurement reservation. Keep the three colour paths separate. Replace the output prefix for each run.

```sh
args="--pixi .shots/pixi823 --backend webgpu --scene layer --space linear"
node tools/bench/pixi-targets.ts $args --mode gpu --controls --out .shots/layer-linear-webgpu-gpu
node tools/bench/pixi-targets.ts $args --mode cpu --controls --paints 32 --out .shots/layer-linear-webgpu-cpu
node tools/bench/pixi-targets.ts $args --mode cpu --controls --paints 8 --out .shots/layer-linear-webgpu-sensitivity
node tools/bench/pixi-targets.ts $args --mode frames --out .shots/layer-linear-webgpu-frames
```

GPU controls run nine groups of five independent browsers. Zorza uses A, B, C and D. Pixi uses P adjacent to A with alternating order. CPU controls use nine groups of four browsers, each measuring both engines in alternating order. The shared control gate calibrates on B/A, checks independent D/C replays and compares the preselected A with Pixi. A short run without controls has no verdict.

Each GPU window uses 16 warmups and 48 measured frames. WebGPU takes the union of render-pass timestamp intervals. WebGL 2 uses an elapsed query around the whole draw. CPU windows use 16 warmup and 48 measured pairs and report update through submission in microseconds per paint. Both modules finish loading before either clock starts. `firstUseMs` runs from canvas creation through the first submission, including renderer and scene setup. `firstDrawMs` covers only the first update and submission. Layer statistics are checked during the untimed replay of both phases. The separate frame run records 120 animation-frame intervals after 16 warmups. Its p99 describes callback cadence on offscreen canvases. No readback enters a measured sample.

GPU is the deciding metric. Check CPU non-regression, first use, frame intervals, warmed allocation evidence and release limits separately before closing the gate. Capture driver details with the host record. Do not combine launches from different revisions, machines or browser builds.

## Linear layer precision

The renderer keeps the premultiplied surface of a completed layer available to eligible nearest-sampled sprites. These sprites can read it directly, including in multi-texture batches. The straight-alpha target remains available to other readers. A texture write or filter can invalidate the premultiplied source.

On h3 at `f6ecf9c0`, `--space linear` matched both phases exactly for canvas, layer and layer-batched on WebGPU and WebGL 2 with PixiJS 8.23.0. This checks the primary-colour fixture. The native and unorm modes use different colour paths and need separate comparisons.

### Why reading the straight target could differ

On h3 with PixiJS 8.23.0, the first phase differs in green on the 64 × 64 overlap over black. At (120, 200) WebGL 2 readback immediately after the sprite batch gave both engines premultiplied sRGB storage bytes [137, 188, 0, 192]. Pixi samples that texture directly. Zorza divides decoded RGB by alpha and writes a straight-alpha sRGB8 target. A separate capture on WebGL 2 and WebGPU returned [156, 214, 0, 192]. The sprite sampler then multiplies decoded RGB by alpha again.

To isolate the extra rounding, draw a nearest-sampled 256 × 1 straight RGBA8 texture with texel i equal to [156, i, 0, 192] at unit opacity over opaque black and white. Capture both halves. On both backends only the following values matched either requested green byte.

| Stored green | Over black | Over white |
| --- | --- | --- |
| 213 | 188 | 224 |
| 214 | 189 | 225 |
| Pixi layer result | 188 | 225 |

Changing rounding would move the error to the other background. These observations are device-specific diagnostics. Keep both phases and backgrounds in the exact comparison. Check capture, custom texture reads and filtering separately.
