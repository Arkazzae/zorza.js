# Screen-space effects: two questions

Items 87-5 and 87-8 of the [0.9.0 plan](../plan-0.9.0.md). Code:
[`examples/screen-effects-experiment/`](../../../examples/screen-effects-experiment/main.ts). Nothing of it is in `src/` or
in the package exports.

Measured on an RTX 4070 SUPER in Chrome with WebGPU, at 1920 × 1080 with 4x MSAA. Other work ran on the machine, so read
the GPU times as sizes, not as benchmarks.

## 87-5: contactLighting against ambientOcclusion

### Question

`contactLighting` (`zorzajs/materials/interior`) darkens creases with a ring of eight samples. Does it cover the cheap
case well enough that the engine needs no third occlusion effect?

### Method

A floor, a wall and a box, lit by ambient light alone. The reference traces 256 cosine-weighted rays from every 36th pixel
on the CPU. The error is the share of ambient light a pixel keeps, minus the share the rays find open.

"Occluded within 0.6 m" can be read three ways, so each has a column:

- any hit counts wholly;
- a hit fades from full at 0.24 m to nothing at 0.6 m, as `ambientOcclusion` does;
- a hit fades linearly with distance, as `contactLighting` does.

### Result

Mean absolute error on the 4,608 sampled pixels that the rays find at least a tenth closed:

| Variant | Any hit | GTAO fade | Linear fade | Direct light lost at a crease | GPU ms | Targets MB |
| --- | --- | --- | --- | --- | --- | --- |
| none | 0.277 | 0.203 | 0.143 | 0 | 0.12 | 71 |
| contact, 16 px, gain 1 | 0.244 | 0.170 | 0.111 | 18 | 0.31 | 87 |
| contact, 38 px, gain 2 | 0.180 | 0.106 | 0.061 | 21 | 0.31 | 87 |
| contact, 77 px, gain 4 | 0.162 | 0.120 | 0.106 | 12 | 0.30 | 87 |
| occlusion | 0.161 | 0.087 | 0.035 | 0 | 1.62 | 165 |
| occlusion, half resolution | 0.161 | 0.087 | 0.036 | 0 | 0.75 | 162 |

"Direct light lost" is the drop in levels of 255 where a sun alone lights the crease of floor and wall.

- 0.6 m covers about 154 pixels here. A ring at that radius finds nothing, because its samples sit where their weight ends.
  The radius and gain of `contactLighting` have to be tuned for the view.
- Both effects leave open surfaces alone: `contactLighting` by 0.000, `ambientOcclusion` by 0.014.
- Both darken less than the rays. The screen has one layer of depth, and both fade distant hits.

### Decision

No third effect. `contactLighting` is the cheap choice: about a tenth of the added GPU time, with errors near those of
`ambientOcclusion` once tuned. It also darkens direct light and emission, which occlusion must not do. Where that matters,
use `ambientOcclusion`, at `resolution: 0.5` to halve its time.

## 87-8: screen-space indirect light beside diffuse GI

### Question

Would a screen-space bounce count light twice in a scene that also has [`zorzajs/gi`](../../reference/api/gi.md)?

### Method

The test is a screen hook of 64 cosine-weighted rays of 48 steps against the depth buffer. A red panel of radiance 1
stands on a white floor of albedo 0.8, so the exact bounce on the floor is known from the panel's form factor.

For diffuse GI the test uses a probe grid written from that form factor, not a traced one: GI as good as it can be.

### Result

Red radiance on the floor, by distance from the panel:

| Distance | Exact | Screen bounce alone | Diffuse GI alone | Both |
| --- | --- | --- | --- | --- |
| 0.25 m | 0.29 | 0.32 | 0.33 | 0.61 |
| 0.5 m | 0.20 | 0.22 | 0.24 | 0.42 |
| 1 m | 0.09 | 0.12 | 0.13 | 0.21 |
| 1.5 m | 0.04 | 0.09 | 0.08 | 0.13 |

- Alone, the screen bounce is close near the panel and too bright further out.
- With both, the floor gets the panel twice: GI brings it from the probes and the screen pass adds it from the picture.
- The GI column reads about 0.04 above the exact value at every distance. The test did not isolate why.
- A uniform sky is counted wrongly too. A ray that hits the panel should replace the sky from that direction, but the
  screen pass only adds. With a black panel the floor stays at 0.18, where 0.12 is right at 0.25 m.
- The test costs about 9.5 ms a frame.

### Decision

Not adopted, and not planned for 0.9.0. A screen pass sees the finished colour, so it cannot tell which light the surface
already has. A version worth shipping would have to replace ambient and probe light where its rays hit, as
`screenReflections` replaces the environment's reflection. It would also need the surface's albedo, and a history to
afford fewer rays.
