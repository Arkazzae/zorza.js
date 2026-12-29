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

`from` and `to` are spot or point lights of the same kind. A sun keeps its cascades: both functions throw for a directional light. Neither `moveShadow` nor the director takes an [area light](lights.md), or a shaped light that shines farther than 80 degrees from its direction. `moveShadow` also throws for a removed `to`, a `from` without views and a `to` that has them.

## Letting the director choose

From 0.9.0. A game with many lamps gives them to `createShadowDirector`, which decides who casts. The candidates that hold views at that moment are the slots, so declare as many of them with `castShadows` as the scene may cast. Call `update` once a frame.

With several players, give `update` their cameras as a list: `director.update([first, second], dt)`. Each lamp weighs what it weighs to the camera to which it matters most, so the slots are shared between the players' rooms.

```ts
import { createShadowDirector } from 'zorzajs/shadow-slots';

const director = createShadowDirector(scene, { candidates: lamps, reach: lamp => rooms.seen(lamp.name) });
director.setPriority(scene.lights.stairs, 3);
engine.start(scene, camera, dt => director.update(camera, dt));
```

A lamp weighs its priority times the root of its brightness, times a factor that falls to 0 at `maxRanges` ranges from the eye. A lamp whose light falls outside the view weighs half. An orthographic camera counts distance from its target and has nothing outside.

A holder keeps its full shadow until a waiting lamp weighs `loyalty` times more. Then its shadow fades out, the views move and the new shadow fades in, each fade over `fade` seconds. An update makes at most one move, so a change of room takes a few frames more than the two fades.

<!-- members: zorzajs/shadow-slots ShadowDirectorOptions -->
| Option | Default | Meaning |
| --- | ---: | --- |
| `candidates` | required | Spot and point lights to choose among. A light not listed keeps its shadow |
| `fade` | 0.4 | Seconds to fade out, and to fade in |
| `maxRanges` | 3 | A lamp farther than this many of its ranges is not chosen |
| `loyalty` | 1.4 | How much more a waiting lamp must weigh than a holder, 1 or more |
| `reach` | — | Whether the lamp can be seen at all, such as its room; without it every lamp can. Asked for each near lamp that shines, so it must not allocate |

- `reach(lamp)` answers for the game. `setPriority(lamp, value)` scales one lamp: 1 at the start, 0 for no shadow at all.
- A spot lamp takes only a spot lamp's slot and a point lamp only a point lamp's, so each kind has as many slots as were declared.
- A lamp that flickers, or leaves sight for a moment, keeps its weight for about half a second.
- A shadow that cannot be seen (a dark lamp, or one out of `reach`) gives way without a fade.
- The director owns the shadows of its candidates: do not move them or set their strength yourself. A removed holder's views go to the next waiting lamp of its kind, which fades in.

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
| `light.remove()` on the holder | The views and its light slot wait, unused. `moveShadow` from the removed light, or the director, hands them on |
| [`saveScene`](snapshot.md) | Not saved. A restored scene has the casters it was loaded with, at full strength |

After the first call, moving a shadow and setting a strength allocate nothing in a frame.
