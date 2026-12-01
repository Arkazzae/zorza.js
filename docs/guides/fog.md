# Fog

Exponential squared distance fog: how to give a scene fog, choose its density and colour, keep a sky out of it, and match the look of a game that used three.js's or Babylon.js's fog. For someone setting the atmosphere of a level. The sky, height fog and a fog colour taken from the sky are planned and not built ([ARCHITECTURE.md §17](../../ARCHITECTURE.md#17-atmosphere-sky-fog-and-a-moving-sun-srcrender)).

## Turning it on

Fog is decided when the scene is built: pass `SceneOptions.fog`. The scene then compiles the fog variants of its materials, and `scene.fog` is a live record whose fields you may write at any time, applied from the next frame at no cost.

```ts
const scene = await engine.createScene(content, {
  fog: { color: [0.43, 0.51, 0.61], density: 0.0125 },   // linear RGB, per metre
});
scene.clearColor.set(scene.fog!.color);   // what is not drawn shows the fog colour too

// Later, per frame or on an event, allocation-free:
scene.fog!.density = 0.02 + 0.01 * Math.sin(time * 0.1);
scene.fog!.color[0] = 0.5;
```

| `FogDesc` field | Default | Meaning |
| --- | --- | --- |
| `color` | the default clear colour, `(0.012, 0.010, 0.009)` | Linear scene-referred RGB, like `scene.clearColor`: exposed and tone-mapped like everything else. |
| `density` | 0 | Per metre. The share of fog in front of a point at view depth d is `f = 1 − exp(−(density · d)²)`. See [Distance](#distance). |

`scene.fog` is `null` for a scene built without `SceneOptions.fog`, and fog cannot be added to it later: that would compile pipelines during play. A scene that has fog only some of the time is built with it and sets `density` to 0 in between. At density 0 nothing is fogged, but the fog code still runs: [Cost](#cost) says how much that is.

## Choosing a density

`f = 1 − exp(−(density · d)²)` is the factor of three.js's `FogExp2` and of Babylon.js's `FOGMODE_EXP2`. It stays near 0 close to the camera and closes in quickly further out. To reach a share `f` at distance `d`, use `density = √(−ln(1 − f)) / d`:

| Wanted | Density |
| --- | --- |
| Half fogged at d | 0.833 / d |
| 90 % fogged at d | 1.517 / d |
| 98 % fogged at d (the fog colour, to the eye) | 1.978 / d |

`scene=fog` of the viewer uses 0.0125: 3 % of fog at 14 m, 12 % at 28 m, 32 % at 50 m, 72 % at 90 m and 98 % at 160 m.

## Distance

d is the view depth, the distance along the camera's axis: three.js's measure (`−mvPosition.z`), so the same density gives the same picture there. It costs nothing to find: the shader reads it from the fragment's own depth, as the light clusters and the shadow cascades do.

The view depth of an object changes when the camera turns in place: one that a turn carries from the centre of the view to a corner has its view depth fall to the cosine of the angle between them (0.65 of its distance at the corner of a 16:9 view with a 60 degree vertical field), so it comes partly out of the fog as the camera turns. Babylon.js measures the straight-line distance instead, which does not change. That form is not built: it would cost every fogged fragment a branch on a mode, or every scene that chose it a second set of fog pipelines ([ARCHITECTURE.md §17](../../ARCHITECTURE.md#17-atmosphere-sky-fog-and-a-moving-sun-srcrender)).

## Keeping things out of the fog

- **A sky dome or skybox** is a mesh like any other, so it would be fogged. Give its material `fog: false` (`MaterialDesc.fog`): it draws with the pipeline variant it would have without fog. Paint its horizon in the fog colour, and the fully fogged ground meets it there without a seam. The viewer's `scene=fog` does this with an unlit dome painted with vertex colours.
- **The clear colour** is never fogged (as in three.js and Babylon.js). Where nothing is drawn, set `scene.clearColor` to the fog colour.
- Every other material is fogged: opaque, masked, blended, additive and unlit alike (unlit as three.js and Babylon.js do).

A material that opts out and one that does not, on the same textures, draw with two bind groups and two pipelines, so their instances are two draw calls where a scene without fog would draw them as one.

## Translucent surfaces

Blended materials are premultiplied (`one, one-minus-src-alpha`). The fog is applied to the colour before it is multiplied by alpha, as three.js does: a surface of alpha a and colour c becomes `a · (c · (1 − f) + fog · f)` with alpha a. So a glass pane in the distance fades to the fog colour like an opaque wall: over a background at its own depth, the pane fogged over the background fogged is exactly the fogged picture of the pane over the background, at every alpha.

[Additive](materials-and-textures.md#additive) materials hide nothing (alpha 0), so the same rule gives `c · a · (1 − f)`: the light they add fades with the fog, to nothing far away, and never turns into the fog colour. Over a background at its own depth that is again the fogged picture of the lit background. three.js and Babylon.js mix an additive surface towards the fog colour like any other, so there a distant puff adds a fog-coloured disc.

## Fog and tone mapping

Zorza mixes the fog into the scene's linear HDR colour in the forward shader, before exposure and tone mapping, as three.js's `WebGPURenderer` and Babylon.js do. three.js's `WebGLRenderer` mixes it after tone mapping and sRGB encoding, so there the fog colour is a display colour that comes out on screen as it was given.

To port a fog colour from `WebGLRenderer` so that fully fogged pixels (the horizon) look the same, convert the display colour to the scene colour that Zorza's output pass turns into it:

```ts
import { sceneColorForDisplay } from '../../src/engine.ts';

const hex = 0xa0b8d0;   // the three.js fog colour, as written in the game
const srgb = [(hex >> 16 & 255) / 255, (hex >> 8 & 255) / 255, (hex & 255) / 255];
const fogColor = sceneColorForDisplay(new Float64Array(3), srgb, engine.post.toneMapper, scene.exposure);
const scene = await engine.createScene(content, { fog: { color: fogColor, density: 0.01 } });
scene.clearColor.set(fogColor);   // three.js's clear colour is a display colour as well
```

`sceneColorForDisplay(out, srgb, toneMapper, exposure)` inverts exposure, the tone mapper (any of the four) and the sRGB encoding. It is exact for a pixel of that colour alone, with bloom, the LUT, vignette and grain off; auto exposure changes the exposure it was computed for, and a colour the tone mapper cannot produce (a channel of 255, or one more saturated than its gamut) gives the nearest it reaches. If the game changes `scene.exposure`, compute the colour again, or let the fog follow the exposure like the rest of the scene.

The tone mapper is the game's choice here, not three.js's. They are close relatives: three.js's `ACESFilmicToneMapping` is the same fit as `'aces'` after multiplying by `toneMappingExposure / 0.6`, so a game on `ACESFilmicToneMapping` at exposure 0.96 gets the same curve with `'aces'` and `scene.exposure = 1.6`; `NeutralToneMapping` is `'neutral'`.

Only the horizon can be matched this way. In between, the two mixes are different arithmetic: `WebGLRenderer` mixes sRGB-encoded values, Zorza linear light, so with a dark object in light fog Zorza's partly fogged pixels are lighter. Under `'neutral'` with matched colours, an object shown as 51 of 255 in fog shown as 204 comes out, at a quarter, half and three quarters of fog, as 116, 153 and 181 here against 89, 128 and 166 in `WebGLRenderer` (computed with the CPU mirror of the tone mapper, not measured on screen). A lower density brings the middle distances closer, at the price of a farther horizon. The quality suite derives the same recipe on its own and tabulates these differences for each tone mapper and several fog colours: `node bench/quality/fog-recipe.ts`, and [bench/README.md](../../bench/README.md), *Fog*.

Babylon.js's PBR materials raise their visibility, `exp(−(ρd)²)`, to the power 2.2 before mixing, which is the same as a density √2.2 times larger here: a Babylon.js density ρ looks like `1.483 · ρ` in Zorza. Babylon.js measures the straight-line distance, so objects near the edges of the view come out slightly less fogged here (see [Distance](#distance)).

## Cost

A scene without fog is drawn exactly as before fog existed: the same shader text, pipelines, uploads and picture. A scene with fog runs, in every fragment of a fogged material, one division, a few multiplications and one `exp`, and uploads 16 bytes more of frame uniform.

Measured on a desktop in use (Intel i7-12700K, NVIDIA RTX 4070 SUPER, Chrome 158 on Linux), viewer `fog=1` (density 0.03) against the same scene without fog, GPU frame span. In one page that draws the two in turn every 120 frames (`ab=fog`), the median of about 1 000 frames of each, three launches:

| Scene | Size | Without fog | With fog | Difference |
| --- | --- | ---: | ---: | ---: |
| `stress` | 1920×1080 | 2.17–2.77 ms | 2.47–2.54 ms | −0.25 to +0.31 ms |
| `stress` | 3840×2160 | 4.27–4.51 ms | 4.27–4.55 ms | −0.00 to +0.09 ms |
| `lights500` | 1920×1080 | 2.14–2.26 ms | 2.10–2.19 ms | −0.07 to −0.04 ms |
| `lights500` | 3840×2160 | 4.04–4.26 ms | 4.06–4.19 ms | −0.07 to +0.02 ms |

No difference stands out from the spread of the measurement: built twice with fog, `stress` at 3840×2160 differs by −0.03 to +0.00 ms. Launched separately instead, three interleaved launches of each (`gpuMsMean` over 240 frames, load average 1.8–5.5), the spans without and with fog overlap in every case: `stress` 1.54–3.56 and 1.70–3.42 ms at 1920×1080 (the GPU's clocks differ from launch to launch on so short a frame) and 4.22–4.41 and 4.22–4.41 ms at 3840×2160, `lights500` 2.05–2.47 and 2.23–2.59 ms, and 3.70–3.91 and 3.71–3.88 ms.

A first build cost `stress` 0.3 ms more at 3840×2160 (8 %), at density 0 as well, so not because of the picture: fog words get their pipeline numbers from a table in the order a scene meets them, and the static geometry of a chunk was drawn in pipeline-number order, so the scene with fog drew its statics in another order than the scene without, with more overdraw. Statics with fog are now ordered as they would be without it; drawn in that order, the difference went away (−0.03 to +0.03 ms).

## The viewer

`scene=fog` draws opaque, masked, blended and unlit surfaces and spawned instances at six distances from 6 to 160 m, under a shadowed sun, inside a sky dome that opts out. `fog=1` builds any other scene with fog (colour `0.35, 0.38, 0.42`, density 0.03), and `fog=0` builds `scene=fog` without it. `fogdensity=` and `fogcolor=r,g,b` (linear) override the fields. `ab=fog` (with fog) builds the scene a second time without fog and draws the two in turn every 120 frames, so one launch measures what fog costs (`ab=fogaa` builds both with fog, the control).
