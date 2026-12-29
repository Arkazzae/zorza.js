# Volumes as functions

> [!WARNING]
> Volume hooks are experimental, as volumes are, and may change in a later minor release.

From 0.9.0, `volumeHook` of the entry `zorzajs/volume-hooks` makes media that move and have a shape of their own: flames, muzzle gas, veils, mist. A WGSL function gives extinction, colour and glow at every point of the box. A game that uses none downloads none of it.

```ts
import { volumeHook } from 'zorzajs/volume-hooks';

const flame = volumeHook({
  name: 'flame',
  params: { heat: 'f32' },
  stepLength: 0.005,
  wgsl: `fn medium(c: MediumIn) -> Medium {
    let p = c.uvw * 2.0 - vec3f(1.0);
    let body = clamp(1.0 - length(p.xz) / (0.7 - 0.5 * c.uvw.y), 0.0, 1.0);
    return Medium(body * 2.0, vec3f(0.0), vec3f(9.0, 3.0, 0.5) * body * c.params.heat);
  }`,
});
const candle = flame.volume({ position: [0, 1, 0], halfSize: [0.03, 0.07, 0.03], values: { heat: 1 } });
const scene = await engine.createScene(content, { volumes: { candle } });
candle.set({ heat: 0.8 });
```

The function is `fn medium(c: MediumIn) -> Medium`, written in the [portable WGSL subset](shaders-and-hooks.md#portable-shader-hooks), so it runs on WebGPU and on WebGL 2.

| Member | Meaning |
| --- | --- |
| `c.uvw`, `c.world` | The point: 0 to 1 in the box, and in world metres |
| `c.time` | The frame's time in seconds |
| `c.density` | The box's density grid times its detail tile at the point; 1 unless the box gives them |
| `c.params` | The box's values of the hook's `params`, 16 floats at most |
| `Medium.extinction` | Light stopped per metre, 0 or more |
| `Medium.scattering` | The share of stopped light that is scattered, linear RGB, 0 to 1. Zero takes no light at all |
| `Medium.emission` | Glow added per metre, linear RGB |

`flame.volume(box)` returns a `VolumeDesc` for `SceneOptions.volumes` and `addVolume`, with `set(values)` for that box alone. Every field of `VolumeDesc` but `medium` works, and `anisotropy` stands beside them. On a scene's box, the `medium` setter changes only the anisotropy: it throws for scattering, extinction or emission above zero. Boxes of one hook share one shader. A box keeps its values, so pass each description to one scene.

Scene depth, the sun's shadow, lamps and their shadows, `lightMask`, `ambient`, `nearFade`, fog and temporal history work as for any volume. Hooked and plain boxes are ordered far to near together. Boxes that overlap blend one after another; their media are not added up.

A hook samples up to 4 textures of `SceneContent.textures`, named with their indices in `textures`. Declare 3D and array textures of [`zorzajs/texels`](texels.md) in `textureTypes`, and repeating ones in `repeat`. Sample `name` with `nameSampler` and `textureSampleLevel`. `writeTextureLayer` plays a recorded simulation. A camera view's target is refused.

<!-- members: zorzajs/volume-hooks VolumeHookDesc -->
| `VolumeHookDesc` field | When left out | Meaning |
| --- | --- | --- |
| `name` | required | Names the hook in errors and GPU labels |
| `wgsl` | required | Declares `fn medium(c: MediumIn) -> Medium` and any helpers |
| `params` | none | Live numbers of each box, 16 floats at most, read as `c.params.<name>` |
| `values` | 0 | Values a box starts with where it gives none |
| `textures` | none | Up to 4 textures, by name, as indices into `SceneContent.textures` |
| `textureTypes` | 2D | Shape of a texture that is not 2D |
| `repeat` | clamp | Names of the textures that repeat outside 0 to 1 |
| `stepLength` | the tier's count | Metres between samples along a ray |
| `maxSteps` | `64` | Most samples of a ray with a `stepLength`, 1 to 256 |

`HookedVolumeDesc`, which `volume` returns, is a `VolumeDesc` plus `set(values)`, which changes the named parameters of that box from the next frame.

## Cost and step length

A step calls the function once, so its cost is the function's cost. A texture read is cheap; three octaves of noise written in the shader are not. A medium that scatters calls it again 4 times a step towards the sun, 2 on the low tier. A medium that only glows does not.

A ray marches from where it enters the box to where it leaves or meets a solid thing, at half resolution, a quarter on the low tier. Without `stepLength` it takes the tier's count, 20 to 64. With it the count is the length divided by `stepLength`, at most `maxSteps`.

Start with a step of a third of the thinnest thing that must be seen: 0.005 m for a candle, 0.05 m for a fire, 0.3 m for a veil across a hall. Then lengthen it until bands show. Keep the box tight, since empty space costs the same as smoke. Both options may be given for the hook and again for each box.

## See also

- [Volumetric media and atmosphere](volumes-and-atmosphere.md): every field of a `VolumeDesc`, shadows, lamps and fading.
- [Typed textures](texels.md): 3D and array textures.
