# Repeating an atlas region

Use the [isolated PixiJS 8.23.0 install](../pixi-compare/README.md#production-comparison). Each output directory must be empty.

```sh
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --images --out .shots/tiles-images
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --controls --paints 32 --out .shots/tiles32
node tools/bench/pixi-tiling.ts --pixi .shots/pixi823 --controls --paints 8 --out .shots/tiles8
```

The image run compares every channel of a 1920 × 1080 frame at six signed offsets against both tile() and TilingSprite. The 32 × 32 region has a magenta guard and a distinct color per texel. A separate scrolling frame counts graphics calls and uploads.

Each CPU control run uses nine groups with four roles per backend. A launch alternates renderer order for 16 warmup and 48 measured pairs. Each sample covers the selected number of updates and draw submissions. Keep the 8-update sensitivity check separate from the 32-update decision. Omitting both flags runs a single diagnostic launch per backend. GPU time and frame intervals require separate measurements.
