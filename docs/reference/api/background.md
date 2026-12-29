# Background API

`zorzajs/background` draws what a scene shows where no surface is. See the [guide](../../guides/backgrounds.md). Nothing of it is part of `zorzajs`.

```ts
import { createBackground } from 'zorzajs/background';

const sky = await createBackground(scene, { sky: hdr });
sky.rotation = Math.PI / 2;
```

## `createBackground`

`createBackground(scene, description) => Promise<Background>` loads the background and draws it from the next frame. It throws for a destroyed scene, a bad source, display-space fog or a scene that has one already. Call it while loading.

## Description

The description holds one of `image`, `sky` and `hook`, and these settings.

<!-- members: zorzajs/background BackgroundDesc -->
| Field | Default | Meaning |
| --- | --- | --- |
| `image` | none | Linear `Float32Array` RGB or sRGB RGBA bytes, filling the view |
| `sky` | none | An equirectangular panorama or six cube faces |
| `hook` | none | `{ name, wgsl, params? }` with `fn background(c: BackgroundHookIn) -> vec3f` |
| `intensity` | `1` | Multiplies the radiance, 0 or more |
| `rotation` | `0` | Yaw of a sky or hook about +Y in radians |
| `fit` | `'cover'` | `'cover'`, `'contain'` or `'stretch'`, for an image |
| `params` | none | First values of a hook's parameters, by name |

## `BackgroundHookDesc`

<!-- members: zorzajs/background BackgroundHookDesc -->
| Field | When left out | Meaning |
| --- | --- | --- |
| `name` | required | Unique in the engine; another scene may give it only with the same source and parameters |
| `wgsl` | required | Declares `fn background(c: BackgroundHookIn) -> vec3f`, the linear radiance along `c.dir` |
| `params` | none | Names and types, 16 floats at most, read as `c.params.<name>`; they start at 0 |

## `Background`

| Member | Meaning |
| --- | --- |
| `intensity`, `rotation`, `fit` | Live values, read at the next frame. A bad one throws |
| `set(source)` | Uploads another `{ image }` or `{ sky }`. A hook background takes neither |
| `setParam(name, value)` | Sets one hook parameter |
| `remove()` | Releases it. The scene shows its clear color again and takes another |

The background goes with its scene. A change compiles nothing.
