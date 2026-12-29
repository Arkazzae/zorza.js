# Lights

`zorzajs/lights` adds three kinds of light to a scene: a glowing rectangle, a light with a photometric profile and a spot light that projects a picture. It also gives a lamp [another fall-off](#withdecaylight-decay). A page that does not import it downloads none of it.

```ts
import { areaLight } from 'zorzajs/lights';

const scene = await engine.createScene({
  ...content,
  lights: [areaLight({ position: [0, 3, 0], direction: [0, -1, 0], width: 2, height: 1, intensity: 20, range: 12 })],
});
```

Each function returns a `LightDesc` for `SceneContent.lights`. `addLight` refuses one, because the scene loads these lights' shaders and data when it is made.

The scene's `Light` of such a light is a spot's. You can write its position, direction, colour, intensity, range and visibility. Its size, profile or picture stays as made, so a new `kind` or cone angle throws.

## What sees these lights

| Part | What it does with them |
| --- | --- |
| Lit and transmitting materials | Shade them in full, on WebGPU and WebGL 2. |
| Unlit materials | Ignore them, as they ignore every light. |
| Lamps of `withDecay` | Keep their fall-off everywhere a lamp lights: materials, hooks, transmission, fog and lit particles. |
| Volumetric fog and lit particles | See a spot light with the same position and cone. An area light lights the half in front of it, or all round when two-sided. A projected picture and an IES profile do not show. |
| Screen-space and planar reflections | Show what the forward pass lit. |
| `zorzajs/gi`, light probes and lightmap baking | Take their own light lists and refuse these, a lamp of `withDecay` too. Declare plain lights there if you need their bounce; it follows the square. |
| Environment maps | Are pictures you supply, and no scene light changes them. |
| `createPrefab` | Copies keep the size, profile, picture or decay. |
| `zorzajs/snapshot` | Saves one as a plain light, and reports each through `onOmitted` as `'shaped light'`. A decay is one of the things it leaves out. |

> [!NOTE]
> `up` is a world direction. A group or a `direction` write turns where the light aims, but never rolls it about that direction.

## Shadows and cost

| Light | Shadows |
| --- | --- |
| `areaLight` | None. `castShadows: true` throws. |
| `iesLight` | One shadow view, as a spot light, for a profile that is dark beyond 80 degrees. |
| `projectorLight` | One shadow view, as a spot light. |

These lights add no binding, sampler or texture unit. Their data sits behind the light records, in the same buffer or table:

| Data | Bytes |
| --- | --- |
| Each shaped light | 48, on top of its light record. |
| The area lights' fitted table | 32 KB, once per scene. |
| An IES profile | 1.4 KB for one that is the same all round, 208 KB for one that varies. Lights with the same profile share it. |
| A projected picture | 16 per texel. Lights with the same picture share it. |

These are preliminary GPU times for sixteen lights of one kind over a floor that fills 1920 × 1080. They were taken on an RTX 4070 SUPER with WebGPU and a flat light list, with other work running on the machine.

| Lights | GPU time |
| --- | --- |
| Point | 2.8 ms |
| Spot | 2.6 ms |
| Projector | 5.0 ms |
| IES | 6.5 ms |
| Area | 9.9 ms |
| Four each of area, IES, projector and point | 6.1 ms |

Run `examples/lights-check/?cost=1` to measure your machine.

## `areaLight(options)`

The options are `AreaLightOptions`.

A flat rectangle that emits evenly from the side `direction` points to, or from both sides.

| Option | Meaning |
| --- | --- |
| `position` | The rectangle's centre, in metres. Required. |
| `direction` | The side it emits towards. Required. |
| `up` | The direction of its height, not parallel to `direction`. Default `[0, 1, 0]`, or `[0, 0, -1]` when it faces up or down. |
| `width`, `height` | Metres, above 0. Required. |
| `twoSided` | Whether both faces emit, each as brightly. Default `false`. |
| `range` | Metres from the centre where the light ends. Required. |
| `intensity` | What it gives straight ahead from far away, in a point light's unit. Default 1. |
| `color`, `layer`, `channels`, `visible`, `name` | As for a spot light. |

The surface's radiance is `intensity / (width × height)`, so a larger rectangle of the same intensity looks dimmer up close.

An area light casts no shadows: `castShadows: true` throws when the scene is made. It also throws beside a shader hook with a `light` function, which it cannot call, and beside a material with sheen, anisotropy, iridescence or diffuse roughness, which it does not shade. A material that gets one of these while the game runs shows its base layer under an area light.

Diffuse light is the exact integral over the rectangle, with a small error at grazing views. Highlights are a fit (Heitz and others, 2016). The fit is weakest at middle roughness seen at a grazing angle.

## `iesLight(profile, options)`

The options are `IesLightOptions`.

A light whose intensity follows a photometric profile round its direction.

```ts
import { iesLight, parseIes } from 'zorzajs/lights';

const text = await (await fetch(new URL('./lamps/wall.ies', import.meta.url))).text();
const profile = parseIes(text);
const lamp = iesLight(profile, { position: [0, 3, 0], direction: [0, -1, 0], range: 10, intensity: 40 });
```

| Option | Meaning |
| --- | --- |
| `position` | Metres. Required. |
| `direction` | Where the profile's vertical angle 0 points. Required. |
| `up` | Where horizontal angle 0 points, for a profile that varies round its axis. Default as for `areaLight`. |
| `range` | Metres. Required. |
| `intensity` | The intensity in the profile's brightest direction, in a point light's unit. Pass `profile.peak` for the file's candela. Default 1. |
| `castShadows`, `shadow` | Allowed only for a profile that is dark beyond 80 degrees from its direction. |
| `color`, `layer`, `channels`, `visible`, `name` | As for a spot light. |

## `parseIes(text)`

Returns an `IesProfile` from the text of an `.ies` file. It reads the LM-63 forms of 1986, 1991, 1995 and 2002, with type C photometry and `TILT=NONE`. Anything else throws, with the reason.

| Member | Meaning |
| --- | --- |
| `peak` | The largest intensity of the file in candela, with its multiplier and ballast factors applied. |
| `extent` | Radians from the light's direction beyond which the profile is dark. |
| `horizontal` | 1 for a profile that is the same all round, else 144. |
| `samples` | Intensity over `peak`, every half degree vertically and 2.5 degrees horizontally. |

Horizontal angles may cover 0 alone, 0 to 90, 0 to 180, 90 to 270 or 0 to 360 degrees. All but the last repeat by symmetry.

## `projectorLight(picture, options)`

The options are `ProjectorLightOptions`.

A spot light that multiplies its colour by a picture through its cone.

```ts
import { projectorLight } from 'zorzajs/lights';

const gobo = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
const lamp = projectorLight(gobo, { position: [0, 3, 0], direction: [0, -1, 0], outerAngle: 0.5, range: 10, castShadows: true });
```

`picture` is `{ width, height, data }` with RGBA bytes in sRGB, rows from the top. Alpha is ignored. Each side is 1 to `PROJECTOR_MAX_SIZE` (512) texels.

| Option | Meaning |
| --- | --- |
| `position`, `direction`, `range` | As for a spot light. Required. |
| `outerAngle` | The cone's half angle in radians, below π/2. The picture's longer side spans it. Required. |
| `innerAngle` | Default `0.95 × outerAngle`. |
| `up` | The picture's top. Default as for `areaLight`. |
| `castShadows`, `shadow` | As for a spot light. |
| `color`, `intensity`, `layer`, `channels`, `visible`, `name` | As for a spot light. |

Outside the picture the light is dark. The picture is filtered linearly and its edge texels do not repeat.

> [!NOTE]
> Each texel takes 16 bytes of GPU memory, so a 512 × 512 picture takes 4 MB. Lights that name the same picture object share it.

## `withDecay(light, decay)`

Returns the same lamp with another fall-off, for `SceneContent.lights`. It takes a point light, a spot light, or what `iesLight` or `projectorLight` returns.

```ts
import { withDecay } from 'zorzajs/lights';

const torch = withDecay({ kind: 'spot', position: [0, 1.6, 0], direction: [0, 0, -1], innerAngle: 0.2, outerAngle: 0.5, range: 12, intensity: 8 }, 1.54);
```

The light at `d` metres is `intensity / d^decay`, inside the window that ends it at `range`. `intensity` is the light at 1 m for every decay. So a decay below 2 is darker than the square inside 1 m and brighter beyond it.

`decay` is above 0 and at most 4. It is 2 for a plain lamp, and `withDecay(light, 2)` returns the light as it is. It is fixed when the scene is made: `set({ decay })` throws, and `addLight` refuses such a lamp. Everything else stays live, as on the lamp you gave.

An area light, a directional light and a light that already has a decay throw.

### From three.js

`PointLight(color, intensity, distance, decay)` has the same fall-off and the same window. Pass `distance` as `range` and `decay` to `withDecay`. Two things differ. three.js treats `distance` 0 as no end, and Zorza needs a `range`, so give one past what you can see. Very close to the lamp, three.js stops the growth at 100 times the intensity, and Zorza at 0.01 m.
