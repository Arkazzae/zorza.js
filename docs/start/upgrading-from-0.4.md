# Upgrading from 0.4 to 0.5

## 3D colliders

Update calls imported from `zorzajs/physics` using the table below. The new box and cylinder take full dimensions in metres. Capsule height measures the straight segment between the centres of its end caps. Keep calls to the mesh builders in `zorzajs/geometry` as written.

| 0.4 physics call | 0.5 equivalent with the same dimensions |
| --- | --- |
| `box(hx, hy, hz, rounding)` | `boxShape(2 * hx, 2 * hy, 2 * hz, rounding)` |
| `sphere(radius)` | `sphereShape(radius)` |
| `capsule(halfHeight, radius)` | `capsuleShape(radius, 2 * halfHeight)` |
| `cylinder(halfHeight, radius, rounding)` | `cylinderShape(radius, 2 * halfHeight, rounding)` |
| `plane(nx, ny, nz, offset)` | `halfSpace(nx, ny, nz, offset)` |

For example, a collider created with `box(0.5, 1, 0.25)` becomes `boxShape(1, 2, 0.5)`. The optional rounding radius and half-space offset still default to zero.

## Scene descriptions

`createScene` and `scene.setLight` accept a light description specific to its `kind`.

| Kind | What to change in an existing description |
| --- | --- |
| `directional` | Remove `position`, `range` and cone angles. Supply `direction`. |
| `point` | Keep `position` and `range`. Remove `direction` and cone angles. |
| `spot` | Supply `position`, `range`, `direction`, `innerAngle` and `outerAngle`. Both angles are half-angles in radians. |

To reproduce the old implicit direction, set `direction: [0, -1, 0]`. For a spot with omitted angles, use `outerAngle = Math.PI / 4` and `innerAngle = outerAngle * 0.8`. If you already supplied an outer angle, use that value in the calculation. Keep `near` and `moveThreshold` on point or spot shadows. Keep `cascades`, `distance`, `split` and `blend` on directional shadows.

A `TextureDesc` must specify one source. For decoded pixels, keep `image` and remove `bytes` and `mime`. For encoded data, keep `bytes` and its `mime` and remove `image`.

If your own code reads a `SceneContent`, `StaticInstanceDesc`, `MaterialDesc` or `TextureDesc`, account for omitted fields. For example, iterate over `content.lights ?? []`. Omitted `materials` provides one matte white material at index 0. An explicit empty list has no material at index 0. [Scene description defaults](../development/plan-0.5.0-api.md#a1-scene-descriptions)

## Renamed exports

Update imports in the indicated package entry. Picking tags and collider tags now have distinct names.

| Entry | 0.4 export | 0.5 export |
| --- | --- | --- |
| `zorzajs/input` | `SHAPE_BOX`, `SHAPE_OBB`, `SHAPE_PLANE`, `SHAPE_SPHERE` | `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE`, `PICK_SHAPE_SPHERE` |
| `zorzajs/input` | `pushEvent` | `pushInputEvent` |
| `zorzajs/anim` | `pushEvent` | `pushAnimEvent` |
| `zorzajs/input` | `EventQueue` (type) | `InputEventQueue` |
| `zorzajs/input` | `DocumentLike` (type) | `InputDocumentLike` |
| `zorzajs/audio` | `DocumentLike` (type) | `AudioDocumentLike` |
| `zorzajs/audio` | `Curve` (type) | `AutomationCurve` |
