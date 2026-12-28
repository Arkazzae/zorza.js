# Shadow slots API

Pass a shadow from one lamp to another while the scene runs. The [lights and shadows guide](../../guides/lights-and-shadows.md) says how many lamps can cast at once.

From 0.9.0. A scene gives shadow views to its lights as it loads, and only so many: the tier's number, or `SceneOptions.shadowCasters`, within 32 views. A game with more lamps moves those views to the lamps near the player. The entry `zorzajs/shadow-slots` has it, so a game that moves no shadow downloads none of it.

```ts
import { hasShadow, moveShadow, setShadowStrength } from 'zorzajs/shadow-slots';

// Fade the far lamp out, then hand its views to the near one and fade that in over 0.4 s.
setShadowStrength(scene, far, Math.max(0, 1 - seconds / 0.4));
if (seconds >= 0.4 && !hasShadow(scene, near)) moveShadow(scene, far, near);
if (hasShadow(scene, near)) setShadowStrength(scene, near, Math.min(1, (seconds - 0.4) / 0.4));
```

## Functions

| Function | Meaning |
| --- | --- |
| `hasShadow(scene, light)` | Whether the light holds shadow views. False for a removed light |
| `moveShadow(scene, from, to)` | `to` takes the views, the atlas tiles and the strength of `from` |
| `setShadowStrength(scene, light, strength)` | 1 (the start) is the full shadow, 0 is none |

`from` and `to` are spot or point lights of the same kind. A sun keeps its cascades: both functions throw for a directional light. `moveShadow` also throws for a removed light, a `from` without views and a `to` that has them.

## What a move does

- `to` need not have declared `castShadows`. It casts after the move, and `from` casts no more.
- `to` uses the `near`, `normalBias`, `depthBias` and `moveThreshold` of its own `LightDesc.shadow`, else the defaults. They are checked at the move.
- The tiles keep the size `from` had. `shadow.resolution` of `to` has no effect.
- All the moved views are drawn in the next frame, static casters included: six for a point light. Move one light a frame.
- A view that cannot be drawn then, because its light is dark or out of view, samples as lit until it is. The old holder's shadow never shows.

A light at strength 0 casts nothing visible, so a move at 0 shows no change. Its views are still drawn. Surfaces, [light hooks](shaders-and-hooks.md#portable-shader-hooks) (`l.shadow`) and [volumes](volumes-and-atmosphere.md#point-and-spot-shadows-in-the-medium) follow the strength.

## Changing the settings

A holder's `near`, `normalBias`, `depthBias` and `moveThreshold` can change while the scene runs: `light.set({ shadow: { near: 0.3 } })`, merged over the light's own `shadow`. A sun takes the two biases. The next frame uses them, and a new near plane draws the light's views again. `shadow.resolution`, `cascades` and the rest size the atlas when the scene is made, and `set` refuses them by name.

## What keeps a move

| Event | The moved slot and the strength |
| --- | --- |
| `light.set`, moving the light, `set({ castShadows })` | Kept |
| `scene.edit()` and its commit | Kept |
| `light.remove()` on the holder | The views stay with its slot, unused, and cannot be moved: move them first |
| [`saveScene`](snapshot.md) | Not saved. A restored scene has the casters it was loaded with, at full strength |

After the first call, moving a shadow and setting a strength allocate nothing in a frame.
