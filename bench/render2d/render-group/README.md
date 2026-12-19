# A moving parent of 10,000 sprites

Install [PixiJS 8.23.0 separately](../pixi-compare/README.md#production-comparison). Each invocation takes an empty output directory.

## Image checks

```sh
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --images --out .shots/groups-images
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --images --surface fallback --out .shots/groups-gl-fallback
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --images --surface transparent --out .shots/groups-alpha
```

The two 1024 × 1024 canvases each draw 100 rows of 100 sprites. Each row is a child container. The parent of the rows is a render group. A third scene places ordinary Zorza sprites on the CPU. Compare RGBA exactly at rest, after translation, after a quarter turn and after a turn with sine 3/5 and cosine 4/5. Before either timing window and in image mode, also compare poses 0, 64, 128 and 192 from the actual motion table. Count covered pixel centres at the requested scale on each axis. A fixed scale of 4/3 at offset (13, −11) places every texel boundary away from half pixels and covers 360,000 pixels. For full transforms, additionally compare poses 32, 96, 160 and 224 using the reference coverage at each angle. Every RGBA mismatch fails the check and blocks timing, including differences at nearest-sampling boundaries. Run through 256 poses without timing. Validate a replay after movement and count graphics calls in a separate frame.

The default checks WebGPU and WebGL 2. A direct GL surface requires an SRGB8_ALPHA8 drawing buffer, one pass and no presentation target. The fallback check opens an opaque GL context before engine creation to require a second pass and a 4 MiB target. Both opaque paths require one 560,000-byte instance upload for the entire sequence. Transparent canvas rendering uses the ordinary target path on both backends. Its checks exercise half-opacity sprites over a transparent clear.

## CPU and GPU controls

```sh
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --controls --move transform --paints 32 --out .shots/groups-transform
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --controls --move translate --paints 32 --out .shots/groups-translate
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --controls --move transform --gpu webgl2 --out .shots/groups-gl
node tools/bench/pixi-render-group.ts --pixi .shots/pixi823 --controls --move transform --gpu webgpu --out .shots/groups-wgpu
```

CPU controls alternate submission order with 16 warmup and 48 measured pairs per launch and nine groups of independent controls. Use `--paints 8` for sensitivity. CPU time covers parent writes through submission. Both callbacks leave statistics to the untimed sweep and replay. The runner requests `--isolated-clock` and records the observed clock step. Every batch must span at least two steps and each library’s median batch must span at least twenty so that one tick takes at most 5% of the median.

Run GPU controls separately for each backend and motion. The measured renderer opens first. Only that renderer submits during its 16 warmups and 48 samples, advancing four positions in the pose table per frame. WebGPU timestamps cover the render pass. GL elapsed queries include presentation. The runner rotates A/B/C/D and inserts the PixiJS launch beside A in alternating order. B/A calibrates the margin, D/C independently validates it and PixiJS/A determines the result. A two-launch diagnostic without `--controls` has no verdict.

Keep the same motion and presentation for both metrics. A series with mixed formats, target sizes, pass counts, work counters or versions is invalid. First use and frame intervals require separate measurements.
