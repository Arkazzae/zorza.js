# Cloth

`zorzajs/cloth` (`src/cloth/index.ts`) solves nets of points and draws skinned meshes they drive. From 0.9.0. The engine never imports it. Guide: [Cloth](../../guides/cloth.md).

```ts
import { clothMesh, createClothWorld } from 'zorzajs/cloth';

const cloths = createClothWorld({ wind: [0, 0, 2] });
const banner = cloths.add({ columns: 8, rows: 12, width: 1, height: 1.6, position: [0, 3, 0] });
banner.draw(scene, 'banner');      // a mesh made by clothMesh for the same shape
cloths.step(dt);                   // each frame
cloths.write();
```

The solver is extended position based dynamics (Macklin, Müller and Chentanez, 2016) in small substeps (Macklin et al., 2019). Long-range attachments to the pins (Kim, Chentanez and Müller-Chentanez, 2012) limit stretch. The same calls give the same positions, bit for bit, on every machine.

## `createClothWorld(options?): ClothWorld`

<!-- members: zorzajs/cloth ClothWorldOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `timestep` | `number` | `1 / 60` | Length of a fixed step, s, 0.0001 to 0.1 |
| `substeps` | `number` | `3` | 1 to 32. More stretches less and costs more |
| `maxStepsPerCall` | `number` | `4` | Steps one `step()` may run. Time beyond them is dropped |
| `gravity` | `ArrayLike<number>` | `[0, -9.81, 0]` | m/s² |
| `wind` | `ArrayLike<number>` | `[0, 0, 0]` | Wind velocity, m/s |
| `gust` | `number` | `0.5` | How far the wind swings around its velocity, 0 to 1 |
| `gustFrequency` | `number` | `0.4` | Gusts a second, 0 to 100 |
| `seed` | `number` | `1` | Seed of the gusts |
| `world` | `World` | none | A [physics world](physics.md). Its colliders stop the cloth |
| `filter` | `QueryFilterOptions` | `{ excludeDynamic: true }` | Which of the world's colliders the cloth meets |

| `ClothWorld` | Meaning |
| --- | --- |
| `add(def)` | Returns a new `Cloth`, at rest in its shape |
| `addCapsule(a, b, radius)` | Returns a `ClothCapsule` every cloth gives way to. `a` equal to `b` makes a sphere |
| `setWind(x, y, z)` | Changes the wind, m/s, and wakes every cloth |
| `step(dt)` | Advances by `dt` seconds in fixed steps. A `dt` that is not a finite number of 0 or more is ignored. Allocates nothing |
| `fixedStep()` | Runs one step, for a game that keeps the time itself |
| `write()` | Writes the joints of the drawn cloths, between the last two steps. A cloth whose object was removed is left out, from 0.9.0. Allocates nothing |
| `wake()` | Wakes every cloth |
| `cloths`, `timestep`, `substeps` | The cloths in the order added, and the step's settings |

## `ClothDef`

A shape and how the cloth behaves. The shape is `columns` × `rows` points, at most `MAX_CLOTH_POINTS` (256).

<!-- members: zorzajs/cloth ClothDef; omit: columns, rows, width, height, points, wrap -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `position` | `ArrayLike<number>` | `[0, 0, 0]` | World position of the cloth's local space, m |
| `quaternion` | `ArrayLike<number>` | `[0, 0, 0, 1]` | Turn of the local space, normalised |
| `pins` | `'top' \| 'corners' \| ArrayLike<number>` | `'top'` | Held points |
| `mass` | `number` | — | Mass of the whole cloth, kg. Left out: 0.3 kg for each m² |
| `stretchCompliance` | `number` | `0` | Compliance of the edges, m/N |
| `shearCompliance` | `number` | `0.0001` | Compliance of the cell diagonals, m/N |
| `bendCompliance` | `number` | `0.01` | Compliance of the links across two cells, m/N |
| `maxStretch` | `number` | `1.02` | A point gets no further from its nearest pin than this times its distance along the net. 0 turns it off |
| `damping` | `number` | `0.2` | Loss of velocity, 1/s |
| `drag` | `number` | `1.5` | How strongly the air takes the cloth along, 1/s |
| `thickness` | `number` | `0.02` | Distance kept from colliders, m |
| `friction` | `number` | `0.3` | Friction against colliders, 0 or more |
| `maxSpeed` | `number` | `20` | The fastest a point may move, m/s |
| `teleportDistance` | `number` | `0.5` | A frame that moves further in one step, m, takes the cloth along |
| `allowSleep` | `boolean` | `true` | Whether a resting cloth stops being solved |

## `ClothShape`

| Field | Type | Meaning |
| --- | --- | --- |
| `columns`, `rows` | `number` | Points across (2 or more, 3 with `wrap`) and down (2 or more) |
| `width`, `height` | `number` | A flat sheet in the local XY plane, x centred, y from 0 down, m |
| `points` | `ArrayLike<number>` | Instead of `width` and `height`: x, y, z of each rest point, row by row |
| `wrap` | `boolean` | The last column joins the first, for a tube. Needs `points` |

## `Cloth`

| Member | Meaning |
| --- | --- |
| `draw(scene, mesh, options?)` | Allocates a joint a point, adds one object of `mesh`, returns it. `options` are those of `scene.add` without the pose. Works again once that object or its scene is gone |
| `setFrame(position, quaternion?)` | Moves the local space and the pins from the next step |
| `teleport(position, quaternion?)` | As `setFrame`, and takes the whole cloth along |
| `movePin(index, x, y, z)` | Takes a point to a world position and holds it |
| `pin(index)`, `unpin(index)` | Holds a point where it is, or lets it go |
| `reset()` | Puts every point back at its rest place |
| `active` | Set false to stop the cloth at no cost |
| `sleeping`, `wake()` | Whether it rests, and solving it again |
| `positions`, `rest` | World positions and local rest points, read only |
| `count`, `columns`, `rows`, `wrap`, `thickness`, `object` | The net and its object in the scene, null before `draw` |
| `remove()` | Removes it and its object, and frees the joints |

`draw` cannot tell which net a mesh was made for. Give it one made for a net of this shape: a mesh made for a larger one draws wrong, with no error.

The object's position, and its scale when the net stretches past its bounds, belong to the cloth.

## `ClothCapsule`

| Member | Meaning |
| --- | --- |
| `set(ax, ay, az, bx?, by?, bz?)` | Moves the ends. The next step sweeps the way |
| `teleport(ax, ay, az, bx?, by?, bz?)` | Moves the ends with no sweep |
| `radius` | m |
| `remove()` | Takes it away |

## `clothMesh(shape, grid): MeshDesc`

Returns a skinned grid over the net, for `meshes`. Cloths of one shape share it. A `material` name gives a `NamedMesh`.

<!-- members: zorzajs/cloth ClothGrid -->
| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | `string` | required | The mesh's name |
| `subdivide` | `number` | `3` | Mesh cells along each side of a net cell, 1 to 16 |
| `material` | `number \| string` | `0` | Material index or name |
| `uvRepeat` | `readonly [number, number]` | `[1, 1]` | Times the texture repeats across and down |

## `clothSkin(shape, input): MeshDesc`

Binds your mesh to the net. `input` is `ClothMeshInput`: [`buildMesh`'s input](content-and-geometry.md) without joints, weights, submeshes, stretch or ranges. Positions are in the cloth's local space.

`ClothScene` is the part of `Scene` that `draw` uses, and `ClothInstanceOptions` the options it passes to `scene.add`.

## Errors

A wrong shape, option or index throws an `EngineError` that names it. A net of more than 256 points is refused with its number.
