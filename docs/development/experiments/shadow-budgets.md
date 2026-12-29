# Shadow refresh budgets and shadow LOD

Trial [T4, adaptive shadow budgets](../plan-0.9.0-performance.md#optimisation-trials), and milestone
[V3-3, shadow LOD](../plan-0.9.0.md#v3-conditional-work-for-large-scenes).

## Question

1. Do per-light refresh schedules save enough whole-frame time, against today's caching, to pay for stale shadows?
2. Does a coarser shadow caster, chosen from the shadow map's texel size, save whole-frame time while contact shadows
   and off-camera casters stay right?

## What the engine does today

Read from [`shadow-frame.ts`](../../../src/render/shadow-frame.ts), [`shadow-pass.ts`](../../../src/render/shadow-pass.ts)
and [`gl/shadow-pass.ts`](../../../src/render/gl/shadow-pass.ts).

**Views.** Fixed at scene build, at most 32: one per spot light, six per point light and one per cascade of the first
shadowed directional light. Each has a fixed tile of the atlas. Nothing changes its size later.

**When a view is drawn.**

| Cause | WebGPU | WebGL 2 |
| --- | --- | --- |
| First frame; a local light moved, turned or changed range or cone; a cascade fit changed | Static chunks into the cache, the page copied, every caster list of the page drawn | The tile cleared and its casters drawn |
| A moving caster in the view moved, was animated, appeared, was hidden or removed | Page copied, caster lists drawn | The tile cleared and drawn |
| None of these | Nothing is encoded | Nothing is drawn |
| The light is dark, off, or its range is outside the camera frustum | Skipped, and drawn again when it returns | The same |

**What the cache keeps.** WebGPU keeps the depth of the static chunks of each view in a second atlas. WebGL 2 has no
static chunks and no cache: a changed view draws all its casters.

**Schedules.** None. Every light and cascade is equal. A local light can hold its pose with `shadow.moveThreshold`. A
sun cannot: its direction is part of each cascade's key, so a sun that turns at all re-renders every cascade, static
casters included, in that frame. A moving camera re-fits a cascade only when its box crosses a grid cell of 1/8 of its
width.

**Caster detail.** One level. A shadow draws the mesh's submesh as the camera would at full detail. A cluster-LOD mesh
casts with its original triangles whatever cut the camera draws, and a paged mesh casts with its coarsest cut
([cluster LOD](../../reference/api/cluster-lod.md)). The engine has no discrete LOD chain: a game that swaps meshes
changes camera and shadows together.

**Culling per view.** Static chunks against the view's five planes (no far plane), and against the range sphere for a
local light. Moving instances by bounding sphere against the same, per view, without the camera frustum, so a caster
behind the camera still casts.

## Decision

| Variant | Verdict | Why |
| --- | --- | --- |
| Refresh schedule in the engine | Do not adopt | It saved shadow draws and shadow time, but the shadows were stale in nearly every frame of a moving sun |
| A coarser caster (`shadowError`) | Adopt, opt-in | The picture holds, and the median frame of `rocks` fell from 8.3 to 5.3 ms on WebGPU at half a texel |

The schedule fails the plan's rule, a clear gain without a worse picture. A game that wants the saving can move its
own lights less often, which the engine already rewards through its cache.

The caster cut is opt-in, as [`shadowError`](../../reference/api/cluster-lod.md#cast-shadows-with-a-coarser-cut). It picks
one cut at load for every light and cascade. Picking by each view's texels, as
[V3-3](../plan-0.9.0.md#v3-conditional-work-for-large-scenes) describes, is not built.

## Set-up

[`examples/shadow-budgets-experiment`](../../../examples/shadow-budgets-experiment/main.ts) draws 240 frames of five
scenes at 960 × 540 on WebGPU and WebGL 2 (RTX 4070 SUPER, Chrome, Linux). Everything that moves follows the frame
number. Each frame is compared with the same frame under full refresh.

| Scene | What moves |
| --- | --- |
| `city` | The sun, 0.05° a frame, over towers, small props and eight cars |
| `drive` | The same, with the camera driving through |
| `interior` | Two swinging spot lights and two wandering point lights |
| `offcamera` | The sun and a slab; the towers that shade the view stand behind the camera |
| `rocks` | The sun over 725 cluster-LOD rocks |

The variants:

- **`full` again**, the A/A control. It differed from `full` by nothing: 0 of 255, in every scene, on both backends.
- **Schedule**: cascades redrawn every 1, 2, 4 and 4 frames; a local light every 1, 2 or 4 frames by its size on screen;
  a jump redraws at once. The prototype let a view keep its matrix and its static depth for those frames. It was taken
  out again after the measurement.
- **Every 4th frame**: no engine change, the application moves its lights on every fourth frame only.
- **Cut 0.5, 1, 2 texels** (`rocks` only): `shadowError` of that many texels of the second cascade.

## Pictures

"Differs" is the share of pixels more than 8 of 255 from full refresh. "Contact" is the same share inside 25 × 25 pixel
windows where casters meet the ground. "Stale" counts frames with any such pixel. The schedule was run on an earlier
base (0.9.0 at `c8f0cfb4`).

| Scene, variant | Max of 255 | Differs, mean / worst % | Contact, mean / worst % | Stale of 240, WebGPU / WebGL 2 |
| --- | ---: | ---: | ---: | ---: |
| `city`, schedule | 73 | 0.272 / 0.514 | 0.549 / 1.094 | 239 / 237 |
| `city`, every 4th | 73 | 0.373 / 0.687 | 0.702 / 2.004 | 180 / 180 |
| `drive`, schedule | 74 | 0.306 / 0.844 | 0.927 / 3.069 | 209 / 207 |
| `drive`, every 4th | 74 | 0.390 / 1.316 | 1.014 / 3.239 | 173 / 173 |
| `interior`, schedule | 157 | 0.020 / 0.171 | 0.034 / 0.301 | 8 / 7 |
| `interior`, every 4th | 192 | 0.506 / 8.071 | 1.025 / 18.154 | 171 / 172 |
| `offcamera`, schedule | 86 | 1.799 / 3.136 | 4.013 / 8.603 | 239 / 239 |
| `offcamera`, every 4th | 86 | 2.002 / 5.339 | 4.080 / 11.131 | 180 / 180 |
| `rocks`, schedule | 63 | 0.331 / 0.534 | 0.714 / 1.020 | 239 / 239 |
| `rocks`, every 4th | 51 | 0.509 / 1.015 | 0.786 / 1.626 | 180 / 180 |
| `rocks`, cut 0.5 texel | 54 | 0.102 / 0.165 | 0.099 / 0.223 | 131 / 101 |
| `rocks`, cut 1 texel | 53 | 0.179 / 0.239 | 0.189 / 0.311 | 240 / 240 |
| `rocks`, cut 2 texels | 54 | 0.284 / 0.375 | 0.318 / 0.470 | 240 / 240 |

Percentages are WebGPU's; WebGL 2 agrees within 0.3 points, and its maxima within 1 of 255.

The cuts draw 7917, 3958 and 2915 triangles of each rock, against 31 680 in full. A cut's difference does not move with
time: it is where the coarser silhouette casts, not an old shadow.

## What the schedule saved

Measured on WebGPU, 180 frames and three rounds a variant. **The timings are preliminary**: the machine's load average
was between 31 and 57 while they ran, and the two `full` runs differ by up to 0.6 ms. Draws and triangles are counts and
do not depend on the load. Only `city` and `drive` were timed.

| Scene, variant | Shadow draws, mean | Shadow triangles, mean | Shadow GPU ms, median / p95 | Frame ms, median / p95 |
| --- | ---: | ---: | ---: | ---: |
| `city`, full | 1198 | 7 323 469 | 0.817 / 1.814 | 7.8 / 11.3 |
| `city`, full again | 1198 | 7 323 469 | 0.820 / 1.425 | 7.2 / 11.7 |
| `city`, schedule | 343 | 2 085 464 | 0.184 / 1.333 | 6.3 / 10.4 |
| `city`, every 4th | 301 | 1 830 847 | 0.144 / 1.844 | 6.5 / 11.2 |
| `drive`, full | 1172 | 7 180 020 | 0.748 / 1.322 | 6.9 / 10.6 |
| `drive`, full again | 1172 | 7 180 020 | 0.743 / 1.006 | 6.7 / 10.4 |
| `drive`, schedule | 342 | 2 080 300 | 0.157 / 0.919 | 5.5 / 8.5 |
| `drive`, every 4th | 314 | 1 914 388 | 0.033 / 1.322 | 5.5 / 8.7 |

The gain looks real: about 70% fewer shadow draws and roughly 1 ms off the median frame. The application's own throttle
got much the same without engine code. Neither keeps the picture.

## The cut against its twin

[`examples/shadow-lod-check`](../../../examples/shadow-lod-check/main.ts) holds a `shadowError` of 0.05 m to a twin that
casts in full, under a sun, a spot and a point light, with a streamed paged rock. It passes on both backends:

- 11 997 indices cast against 36 288, in all nine rock draws.
- Pixels more than 8 of 255 from the twin: 0.014% of the picture, 0.04% of contact lines, 0.28% of penumbrae.
- A camera creeping for 90 frames: at worst 0.018% of the picture, and no jump above 0.007 points between frames.
- With `shadowError` 0.12 m the penumbra check fails at 5.07%, so the check does catch a cut that is too coarse.

## What the cut saved

`rocks` at 1920 × 1080 with a moving sun, so every cascade is drawn anew in every frame: 725 rocks of 31 680 triangles.
Three rounds of 180 frames a variant, one after another, on an RTX 4070 SUPER with no other work on the card. **The CPU
was shared with other work**, so the frame times are preliminary; the two `full` runs show how far they move by
themselves.

| Variant | Frame ms, median / p95 | Shadow GPU ms, median / p95 |
| --- | ---: | ---: |
| Full | 8.3 / 9.7 | 4.10 / 4.30 |
| Full again | 8.0 / 9.3 | 4.10 / 4.28 |
| Cut 0.5 texel | 5.3 / 7.3 | 1.05 / 1.55 |
| Cut 1 texel | 5.1 / 6.7 | 0.56 / 1.08 |
| Cut 2 texels | 5.1 / 6.5 | 0.64 / 0.70 |

The rule was set before the run: the cut goes in if the median frame falls by more than the two `full` runs differ. It
fell by ten times as much. Past one texel nothing more is won, so half a texel to one is the range to try.

This is a scene made of shadow work. Where shadows are drawn seldom, or the meshes are small, the cut saves nothing.

## Not verified

No whole-frame timing on WebGL 2. No memory or load-time cost of the second cut beyond the indices it stores. No phone,
no Safari, no Metal.
