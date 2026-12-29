# Resource pooling and frame graph

Optimisation trial T3 for the 0.9.0 [performance plan](../plan-0.9.0-performance.md#optimisation-trials).

## Question

How many bytes of render targets could the engine give back by handing one texture to passes whose uses never overlap,
and is that enough to build a frame graph for?

## Set-up

- Base commit: `37cb2ba9`. The code is [`examples/target-pooling-experiment/`](../../../examples/target-pooling-experiment/main.ts);
  nothing in `src/` changed. The control is the engine as it is.
- The frame debugger records two consecutive frames. [`lifetimes.ts`](../../../examples/target-pooling-experiment/lifetimes.ts)
  takes from them when each target is first and last used, and colours the intervals of each shape.
- WebGPU cannot place two textures in one memory, so only textures of equal format, size and sample count can share.
- A target keeps its texture when it is read before it is written, drawn over its old contents, or never read in the
  frame. That covers histories.
- Canvas 1920 × 1080, tier `high`, two orbs, one of glass.

The numbers below come from the tests' fake device, which records the engine's passes without drawing them. The passes
and target sizes do not depend on the card. The page runs the same measurement on a real one:

```sh
node tools/build.ts && node tools/shot.ts --page examples/target-pooling-experiment/index.html --frames 3
```

## Numbers

| Configuration | Target bytes | With a pool | Saved |
| --- | ---: | ---: | ---: |
| Glass, no post effects | 85 708 220 | 85 708 220 | 0 |
| Bloom, depth of field, TAA, auto exposure | 129 947 900 | 129 947 900 | 0 |
| The same with the `antialias` and `motionBlur` screen passes | 138 274 940 | 138 274 940 | 0 |
| Two camera views side by side, post effects on | 52 532 325 | 52 532 325 | 0 |

The bytes are those of the targets the recorded frames render into, not the engine's whole memory. One call of the
planning step took under 0.1 ms (preliminary, a shared machine).

## Why there is nothing to save

No two targets of one format, size and sample count have uses that do not overlap. The engine already shares what can be
shared: one screen chain pair serves every chain pass, and camera views draw into one set of targets.

## Not covered

- Screen-space ambient occlusion and reflections, the temporal upscaler, mirrors and shadow atlases were not measured.
  Atlases keep their contents between frames, so a pool could not take them.
- Reuse across frames or between two engines was not considered.
- WebGL 2 was not measured.

## Decision

**Do not adopt.** No pool and no frame graph in 0.9.0. The largest targets are the multisampled colour and depth of the
main pass, 33 MB each at 1080p, and no other pass has their shape. Measure again when a new pass adds targets of a shape
the frame already has: the page takes seconds.
