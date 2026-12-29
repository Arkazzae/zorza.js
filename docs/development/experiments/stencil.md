# A stencil buffer for materials

Costing for row 84-8 of the [ledger](../status-0.9.0.md). Nothing was built.

## Question

What would three.js's material stencil state cost here: per pixel, in code, and in passes that would have to change?

## What exists

The scene depth is `depth32float` on WebGPU (`DEPTH_FORMAT`, forward-pipelines.ts) and `DEPTH_COMPONENT32F` on WebGL 2.
Neither has a stencil. The outline pass keeps a stencil of its own, in a separate `depth24plus-stencil8` mask target.

## Formats

A stencil on the scene depth needs a combined format. A 24-bit depth is not an option: the depth is reversed, and its
precision far away comes from the float.

| Backend | Format | Bytes a sample | Availability |
| --- | --- | ---: | --- |
| WebGPU | `depth32float-stencil8` | 5 to 8, up to the driver | An optional device feature, which the engine would request |
| WebGL 2 | `DEPTH32F_STENCIL8` | 8 | Core |

At 1920 × 1080 with four samples the depth takes 33 MB today. With 8 bytes a sample it takes 66 MB, and with 5 bytes
41 MB. These are sizes from the formats, not measurements. The single-sample depth copies (depth of field, temporal
antialiasing, glass) grow in the same ratio where they must match.

## Passes that would have to carry it

On WebGPU a pipeline must name the format of the attachment it draws into. `DEPTH_FORMAT` is used by 16 modules outside
the WebGL 2 backend: the forward variants, background, lines, particles, the velocity and reactive redraws, the
occlusion bundles, the unjittered view pass, direct drawing, upscaling and the render targets. Passes that sample the
depth would take a depth-only view. The shadow atlas keeps its format.

On WebGL 2 a depth blit needs equal formats, so the scene renderbuffer and every copy of it (depth of field, temporal
antialiasing, the glass copy) change together, with `DEPTH_STENCIL_ATTACHMENT` in place of `DEPTH_ATTACHMENT`.

## What games use it for

| Use | Today without a stencil |
| --- | --- |
| Outlines | Built: the outline pass |
| A marker seen through walls | `depthTest: false` |
| Portals and mirrors | A view drawing into a texture |
| Filled cuts through solids | Not covered |
| Keeping paint off some surfaces | Not covered |

## Recommendation

Do not add it now. If a game needs portals or filled cuts, make it a choice at `createScene` that picks the combined
format, as other scene options pick what is loaded. A scene without it would keep today's formats and memory. The
material state itself would fit the render states of `depthTest`. The code size was not estimated by building it, so
measure that before accepting the row.
