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

A sheet keeps its fine pose for drawing as the solver changes detail. Adjacent rows and columns form a cell. On a net with odd dimensions of at least five, a coarser net can use every second point. The difference between poses fades over half a second.

## `createClothWorld(options?): ClothWorld`

<!-- members: zorzajs/cloth ClothWorldOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `timestep` | `number` | `1 / 60` | Positive fixed step in seconds |
| `substeps` | `number` | `12` | Even integer from 2. More small steps limit stretch |
| `maxStepsPerCall` | `number` | `4` | Maximum fixed steps before dropping overdue time |
| `gravity` | `ArrayLike<number>` | `[0, -9.81, 0]` | Acceleration, m/s² |
| `wind` | `ArrayLike<number>` | `[0, 0, 0]` | Added to local wind, m/s |
| `gust` | `number` | `0.5` | Global gust strength, 0 to 1 |
| `gustFrequency` | `number` | `0.4` | Main wave frequency, Hz |
| `seed` | `number` | `1` | Signed or unsigned 32-bit integer |
| `floor` | `number` | `-Infinity` | Floor height in metres |
| `world` | `World` | none | Physics colliders in their current poses. Step physics first |
| `filter` | `QueryFilterOptions` | `{ excludeDynamic: true }` | Which colliders can touch the sheet |
| `points` | `number` | `Infinity` | Point budget for automatic detail |
| `alternate` | `boolean` | `true` | Let free cloth away from bodies take every second step, interpolating in between |

| World member | Meaning |
| --- | --- |
| `add(def)`, `remove(cloth)` | Add a sheet and return it, or release it and its drawing |
| `addCapsule(a, b, radius, options?)`, `removeCapsule(capsule)` | Add or remove a [collider](#clothcapsule). Both ends are world positions |
| `setWind(x, y, z)`, `wake()` | Change the global wind and wake the sheets, or just wake them |
| `look(viewOrViews)` | Choose automatic detail from one updated camera or an array of cameras |
| `step(dt)`, `fixedStep()` | Advance by elapsed seconds or one tick. `step` returns the number of ticks taken and ignores negative or nonfinite intervals |
| `write()` | Upload changed poses. A removed object retires its drawing |
| `shoot(x, y, z, dx, dy, dz, far, speed, radius)` | Push along a ray in the given unit direction, out to `far` metres. A zero radius has no effect |
| `blast(x, y, z, dx, dy, dz, speed, reach)` | Push out from a point, strongest along the given unit direction. Speed in m/s, reach in metres |
| `cloths`, `timestep`, `substeps` | Current sheets and timing settings |
| `floor`, `delay` | Floor height and extra seconds of display latency for predicting capsule motion, initially zero extra delay |
| `budget.points` | Change the `ClothBudget` for the next `look`. The largest touched sheet can exceed it |

The three impulses `shoot`, `blast` and `cloth.push` skip paused sheets. Give them finite coordinates, directions and speeds. Distances must be finite and non-negative, except that a ray can use `Infinity` for `far`.

To hit the net between threads, `shoot` widens a positive radius to at least ¾ of the larger cell spacing. The impulse fades to zero at 1.5 times that effective radius. Use `cloth.push` at a known point for an exact radius.

A `ClothView` supplies `position`, `target`, `projection`, `proj`, `height`, `aspect` and optionally `safeArea`. Use the camera after updating its projection matrix. Automatic detail prioritizes contact and then projected size.

## `ClothDef`

Start with a [shape](#clothshape). Leave out the other fields for a cotton sheet held by its top edge.

<!-- members: zorzajs/cloth ClothDef; omit: columns, rows, width, height, points, wrap -->
| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `fabric` | `Fabric` | `fabrics.cotton` | Physical properties |
| `position` | `ArrayLike<number>` | `[0, 0, 0]` | World position of the local origin, m |
| `quaternion` | `ArrayLike<number>` | `[0, 0, 0, 1]` | Owner orientation, x, y, z, w |
| `teleportDistance` | `number` | `0.5` | Carry the sheet with its owner on longer moves, m |
| `pins` | `'top' \| 'corners' \| ArrayLike<number>` | `'top'` | Top row, upper corners or point indices. An empty array frees every point |
| `drive` | `number \| ArrayLike<number>` | `0` | Pull toward the rest shape, 1/s², one value or one per point |
| `maxStretch` | `number` | `1.01` | Maximum distance to a pin as a multiple of the thread path, at least 1 |
| `thickness` | `number` | `0.012` | Gap from walls and bodies, m |
| `clearance` | `number` | automatic | Layer gap, m. Defaults to 1.2 times the longest local thread. Zero allows folds to cross |
| `backdrop` | `Backdrop` | none | Local wall distances |
| `detail` | `Detail \| 'auto'` | `'auto'` | Start fine and follow `look`, or fix the level |

## `ClothShape`

Give `columns` and `rows` of at least two each. A flat sheet of positive `width` and `height` hangs from the origin at its top centre, facing +Z. For pleats supply `points` instead, three local coordinates per point in row order. Index a point as `row * columns + column`.

With `wrap: true`, the last column joins the first. Supply explicit points, at least three columns and at most 256 points in total. Wrapped sheets stay on the fine net when moving.

## `Fabric`

The presets are `fabrics.voile`, `cotton`, `drape`, `wool`, `coat`, `rubber`, `canvas`, `bunting` and `paper`. Copy a preset before changing it.

| Properties | Meaning |
| --- | --- |
| `density` | Mass per area, kg/m² |
| `warp`, `weft`, `shear` | Resistance to stretching vertically, horizontally and diagonally, N/m |
| `bend`, `crease`, `buckle` | Bending stiffness in N·m, share of the rest folds to retain (0 to 1), and ratio of tension stiffness to compression stiffness (at least 1) |
| `drag`, `skim`, `carried` | Drag coefficients across and along the sheet, and depth of air carried with it in metres |
| `inner`, `damping`, `friction` | Rates of damping relative and overall motion in 1/s, and the coefficient of friction against bodies |

## `Cloth`

| Member | Meaning |
| --- | --- |
| `draw(scene, mesh, options?)` | Add a single mesh by name or index and return its instance |
| `draw(scene, patches, options?)` | Add one or more matching patches and return their instances in order |
| `write(out, at)` | Write joint matrices to a Float32Array, relative to `position`, 12 floats per fine point in column order |
| `setFrame(position, quaternion?)`, `teleport(position, quaternion?)` | Move the owner, or carry the whole sheet immediately |
| `movePin(i, x, y, z)`, `pin(i)`, `unpin(i)` | Hold at a world position, hold where it is, or release |
| `reset()` | Restore the rest pose |
| `setDetail(level)`, `detail` | Choose `'auto'` or a `Detail` of `'fine'`, `'coarse'` or `'still'`. Read the level in use |
| `running`, `sleeping`, `wake()` | Set `running` false to pause. Read whether the sheet is asleep or wake it |
| `settled` | The still pose has finished fading back to the rest shape |
| `watched` | Keep updating an offscreen sheet for its shadow, at about 20 poses per second |
| `poseChanged`, `initialOverlap` | Whether the last update prepared a pose for a manual upload, and whether a sheet that this one started inside still takes precedence in contact |
| `spacing`, `bounds` | Mean fine-net spacing in metres and the lower and upper world corners of the moving net |
| `push(x, y, z, vx, vy, vz, radius)` | Add velocity near a point and return whether any free point was hit |
| `wind`, `gust`, `eddies` | Local air velocity in m/s, gust share and eddy speed. Wake a resting sheet after editing |
| `position`, `positions` | Owner origin and interpolated world positions in row order. Treat both arrays as read-only |
| `count`, `columns`, `rows`, `wrap` | Fine point count and net shape |
| `thickness`, `fabric`, `backdrop` | Contact gap, fabric and local walls |
| `object`, `remove()` | First instance or null. Removal releases the sheet, all instances and their joints |

Use meshes made for the same rest shape. A single mesh made for a larger net draws incorrectly without a warning. The sheet controls each instance's position, scale and joints.

## `ClothCapsule`

The `addCapsule` options are `tip` (second radius, from zero to `radius`), `friction` (default 1) and `wake` (leave air moving behind it, default false). Read the two radii from `radius` and `tip`, and the coefficient from `friction`. Coincident ends make a sphere.

Call `set(ax, ay, az, bx?, by?, bz?)` for continuous movement, or `teleport` with the same arguments to move without sweeping. Omitting the second end makes it follow the first.

## `Backdrop`

`new Backdrop(frame, columns, rows, stepAcross, stepDown)` records a corner and three unit axes in `frame` (12 numbers). Specify at least two columns and rows, with positive spacing in metres. The four grid settings are readable under the same names. Fill `behind` and `ahead` in row order with positive distances along the negative and positive normal. Each starts at infinity.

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

## Splitting a large mesh

`MAX_CLOTH_POINTS` is the 256-point limit for a single mesh. Use `clothGridPatches(shape, grid)` for a larger rectangular sheet. Give the grid a numeric material index. Each `ClothPatch` has a `mesh` for `buildMesh` and a `firstJoint` offset. Pass the patches to `draw` in order. A `DrawPatch` can add an `id` to select an instance mesh by index or a different name.

For a custom mesh, pass `clothPatches(mesh, net)` a `HungMesh` with positions, normals, UVs, indices, submeshes and four joint indices and weights per vertex. Joints index the fine net in row order. The `NetShape` holds `columns`, `rows`, local `points` as a Float64Array and optional `wrap`. Each triangle must fit within 256 joints counted by column. A patch must fit at least two columns.

## Errors

An invalid shape, option or point index raises an `EngineError`. A net that loses a finite position resets to its rest pose and reports one warning per sheet in development.
