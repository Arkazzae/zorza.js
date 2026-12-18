# Repeating an atlas region

Use the [isolated PixiJS 8.23.0 install](../pixi-compare/README.md#production-comparison). Each output directory must be empty.

```sh
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --images --out .shots/tiles-images
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --controls --paints 32 --out .shots/tiles32
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --controls --paints 8 --out .shots/tiles8
```

The image run compares every channel of a 1920 × 1080 frame at six signed offsets against both tile() and TilingSprite. The 32 × 32 region has a magenta guard and a distinct color per texel. A separate scrolling frame counts graphics calls and uploads.

Each CPU control run uses nine groups with four roles per backend. A launch alternates renderer order for 16 warmup and 48 measured pairs. Each sample covers the selected number of updates and draw submissions. Keep the 8-update sensitivity check separate from the 32-update decision. Omitting both flags runs a single diagnostic launch per backend. GPU time and frame intervals require separate measurements.

## GPU timing

Run each backend separately, with an empty directory for each command. Omit `--controls` to check two launches without a verdict.

```sh
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --gpu webgpu --controls --out .shots/tiles-gpu
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --gpu webgl2 --controls --out .shots/tiles-gl
```

Each browser checks six offsets in both engines, then measures only the first device or context it opened. The two engines use the same four verified offsets in order, repeated over 16 warmup frames and 48 measured frames. Each animation tick advances one offset and submits one frame. The image replay and upload counters run outside timing.

WebGPU measures render pass busy time with timestamp queries. It excludes queue writes and work outside passes. WebGL 2 measures elapsed GPU time around the complete render, including Zorza's presentation draw when required. Compare engines within each backend. Neither metric measures displayed frame intervals or CPU submission time.

Controls use 45 fresh browsers per backend. Each of nine groups pairs the PixiJS launch with A, alternating their order. B/A calibrates the margin and D/C validates it. The comparison uses the 48-frame median per launch. An interrupted series has no verdict. Failed independent controls leave the comparison incomplete. A GPU result covers this four-offset loop only.

## Presentation checks

The runner records Zorza's drawing buffer format, pass count and live render target bytes in `presentation`. It checks the path during the image probes, around the timing window and after counting a separate scrolling frame. The counters stay outside timing. Only compare CPU and GPU results that report the same presentation for a given backend. A change within either series invalidates it.

| Backend and path | Drawing buffer format | Passes | Live target bytes | Zorza draws | PixiJS draws |
| --- | --- | ---: | ---: | ---: | ---: |
| WebGL 2 direct | SRGB8_ALPHA8 (0x8c43) | 1 | 0 | 1 | 1 |
| WebGL 2 fallback | RGBA8, RGB8 or unavailable | 2 | 8,294,400 | 2 | 1 |
| WebGPU | N/A | 1 | 0 | 1 | 1 |

The direct check follows [the frame probe](../pixi-blocks/frames.ts). The fallback target holds one 1920 × 1080 RGBA image. Live bytes exclude the canvas and any released startup probe. The frame probe measures peak memory separately.
