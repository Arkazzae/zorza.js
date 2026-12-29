# Decals API

`zorzajs/decals` marks surfaces with boxes placed while the game runs. See the [guide](../../guides/decals.md). Nothing of it is part of `zorzajs`.

```ts
import { createDecals } from 'zorzajs/decals';

const decals = await createDecals(scene, { materials: [{ name: 'hole', map: holePicture }] });
decals.add({ material: 'hole', position: [0, 1, -2], normal: [0, 0, 1], size: [0.1, 0.1, 0.1] });
```

## `createDecals`

`createDecals(scene, options) => Promise<Decals>` compiles the scene's materials with decals and uploads the pictures. Call it while loading.

It throws for a destroyed scene, bad options, a scene that has decals and an engine with an upscaler attached. It also throws when the device has no room for two more shader bindings. The decals go with the scene.

## `DecalPoolOptions`

<!-- members: zorzajs/decals DecalPoolOptions -->
| Field | Default | Meaning |
| --- | --- | --- |
| `materials` | required | 1 to 64 `DecalMaterialDesc` entries |
| `max` | `256` | Decals alive at once, 1 to 1024 |
| `textureSize` | `256` | Side of every picture in texels, a power of two from 4 to 1024 |

## `DecalMaterialDesc`

<!-- members: zorzajs/decals DecalMaterialDesc -->
| Field | Default | Meaning |
| --- | --- | --- |
| `name` | required | The name `add` takes, unique in the list |
| `map` | none | Color (sRGB) and coverage (alpha). Without one the whole box is covered |
| `normalMap` | none | Tangent-space normals, +Y up |
| `ormMap` | none | Roughness in green, metallic in blue |
| `color` | none | Linear RGB and coverage 0 to 1, multiplied with `map` |
| `keepColor` | `false` | Whether `map` gives only the shape and the surface keeps its color |
| `roughness` | none | 0 to 1, multiplies `ormMap` green |
| `metallic` | none | 0 to 1, multiplies `ormMap` blue |
| `normalScale` | `1` | Strength of `normalMap`, 0 to 4 |
| `emissive` | none | Linear RGB light the mark gives off |

A picture is `{ width, height, data }` with RGBA bytes, or an image, bitmap or canvas. Raw pixels must be `textureSize` on a side; other pictures are scaled.

## `Decals`

<!-- members: zorzajs/decals Decals -->
| Member | Meaning |
| --- | --- |
| `add(desc)` | Places a decal over the earlier ones and returns its `Decal`. A full pool removes its oldest |
| `clear()` | Removes every decal |
| `count` | Decals alive now |
| `max` | The pool's limit |
| `overflow` | Box and cluster pairs the last frame dropped. Above 0, some of the newest decals are missing in places |

`add` allocates a handle. A frame without `add` or a removal allocates nothing.

`createDecals` and the scene's edits, streamed regions among them, load one at a time: whichever starts later waits.

The decals add one texture to a surface's shader stage on WebGPU and two on WebGL 2. Where a material leaves too few, `createDecals` is refused by its name, before anything is made. An edit's material gives up its occlusion, bump and lobe maps first, in that order. If that is not enough, the edit is refused.

On WebGL 2 the decals also take two texture units that none of the scene's materials binds, and move when an edit binds one of them. A scene whose materials leave no two is refused, by `createDecals` or by the edit that would do it.

## `DecalDesc`

<!-- members: zorzajs/decals DecalDesc -->
| Field | Default | Meaning |
| --- | --- | --- |
| `material` | required | A material's name or index |
| `position` | required | Centre of the box in world metres |
| `size` | required | Width, height and depth in metres, each above 0 |
| `rotation` | none | Quaternion of the box: +X right, +Y up, +Z out of the surface |
| `normal` | none | Instead of `rotation`: the surface normal at `position` |
| `angle` | `0` | With `normal`: the turn about it in radians |
| `parent` | none | An instance of the scene the box rides on. `null` detaches it |
| `opacity` | `1` | 0 to 1 |
| `angleFade` | `[50°, 75°]` | Angles in radians where the fade starts and ends |
| `lightMask` | `0xffffffff` | Marks only instances whose `lightMask` shares a bit |
| `visibility` | `0xffffffff` | Drawn by camera views whose mask shares a bit |

Give `rotation` or `normal`. With `normal`, up is the world's up on a wall and world -Z on a floor. All poses are in world space, with a `parent` too. A bad value throws and changes nothing.

A decal of a parent at scale 0 is not drawn. What `set` gives then counts as at scale 1 of the parent, and holds when the parent has a scale again. A decal that leaves such a parent without a `size` takes the last one given.

## `Decal`

<!-- members: zorzajs/decals Decal -->
| Member | Meaning |
| --- | --- |
| `alive` | Whether it is still in the pool |
| `set(change)` | Changes any field of `DecalDesc` but `material` |
| `fadeOut(seconds)` | Lowers the opacity to 0 over scene time, then removes it |
| `remove()` | Removes it |

On a decal that is gone, the calls do nothing.
