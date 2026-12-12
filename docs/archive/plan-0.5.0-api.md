# First-use API for 0.5.0

Design note for [A1–A4 of the release plan](plan-0.5.0.md#a-an-api-you-can-write-by-hand). The tables specify public inputs and defaults. The export audit also records proposals for further API changes.

## A1. Scene descriptions

`createScene` resolves content before validating references, planning static draws or selecting pipeline variants. It fills optional fields in internal records without modifying the caller's descriptions. Explicit values, including `0` and `false`, keep their meaning. The packer and pack reader keep their fully specified records and glTF defaults. In particular, a glTF material whose metallic factor defaults to `1` still arrives at the renderer with `metallicFactor: 1`.

| Input | Required | Optional and defaults | Reason |
| --- | --- | --- | --- |
| `SceneContent` | `meshes` | `textures`, `statics`, `lights` default to empty lists. Omitted `materials` supplies one default material at index 0. Omitted `lightmaps` disables the lightmap set. | A procedural mesh can use the existing material index 0 from `buildMesh`. An explicit empty material list or a reference outside the resolved list still fails validation. |
| `StaticInstanceDesc` | `mesh` | `position` = `[0, 0, 0]`, `rotation` = `[0, 0, 0, 1]`, `scale` = `1`. Omit `materials` to use the mesh's materials, `tint` for linear white, `lightmap` for an unbaked instance, `lightMask` for all channels, `castShadows` for true, and `morphWeights` for the mesh defaults. | A bare placement is an identity transform with the mesh's own appearance. |
| `MaterialDesc` | None | `name` = `material${index}` for diagnostics, `baseColorFactor` = `[1, 1, 1, 1]`, `emissiveFactor` = `[0, 0, 0]`, `roughnessFactor` = `1`, `metallicFactor` = `0`, `normalScale` and `occlusionStrength` = `1`, `alphaMode` = `'opaque'`, `alphaCutoff` = `0.5` for masks, `doubleSided` and `unlit` = false, `fog` = true. | A plain object gives a lit, matte, white dielectric. |
| `MaterialDesc` sampling | None | `baseColorTexture`, `normalTexture`, `ormTexture` and `emissiveTexture` use the existing neutral bindings when absent. Omit `specular` for ordinary PBR specular. Optional `ior` defaults to `1.5`. Omit `glass` for the regular material path. `wrap` = `'repeat'`, sampler axes inherit `wrap` and filters default to linear, including mip interpolation. `uvScaleOffset` = `[1, 1, 0, 0]`. `normalUv`, `ormUv`, `emissiveUv`, `uvBaked` and `baseColorUv` have no override unless supplied. Omitted `animatedUv` declares no animated slots. | Matches the existing untextured, unanimated paths. |
| `TextureDesc` | `usage` and one source. Decoded source takes `image`. Encoded source takes `bytes` and `mime`. | `name` = `texture${index}` for diagnostics. Omitted `colorSpace` follows `usage`, with sRGB for base colour, emissive and specular, and linear for normal, ORM, transmission and thickness. `mipmaps` = true. | The usage already determines the upload format. Keep accepting a matching explicit colour space and reject a mismatch. A source union catches missing or mixed source fields at compile time. |
| `MeshInput` | `name`, `positions`, `indices`. Supply `joints` and `weights` together for skinning. | `normals` = generated, `uvs` = zero, `tangents` = generated, `lightmapUvs` and `colors` = absent, `wideIndices` = false for `buildMesh`. With no `submeshes`, use one draw range with `material` defaulting to 0. With explicit submeshes, each range requires `firstIndex`, `indexCount` and `material`. | The mesh name is its spawn key. Geometry and draw ranges can be inferred from the existing required inputs. |
| `SpawnOptions` | None | `materials` = mesh materials, `tint` = linear white, `lightMask` = all channels, `jointOffset` = `0`, `visible` and `castShadows` = true, `morphWeights` = the mesh defaults. | These are the defaults already used when spawning an instance. |

`LightDesc` is a union on `kind`. A directional light requires `direction`. A point light requires `position` and `range`. A spot light requires `position`, `range`, `direction`, `innerAngle` and `outerAngle`. The angles are cone half-angles in radians. All three kinds have optional `color` (linear white), `intensity` (`1`), `layer` (`0`), `channels` (all), `castShadows` (false) and `shadow` (settings below). Directions are normalized, and local ranges remain positive. Exclude fields of other light kinds with optional `never` properties so a previously assigned object is checked as well as a literal. A migrated spot description that relied on implicit angles uses `outerAngle: Math.PI / 4` and `innerAngle: outerAngle * 0.8`. A migrated spot or directional light that omitted its direction uses `[0, -1, 0]`.

| `ShadowDesc` fields | Apply to | Defaults |
| --- | --- | --- |
| `resolution`, `normalBias`, `depthBias` | All kinds | Resolution fraction `1` for spot and directional or `0.5` per point face. Biases `1.5` and `0.5` shadow-map texels. |
| `near`, `moveThreshold` | Point and spot | `0.05` and `0` metres. |
| `cascades`, `distance`, `split`, `blend` | Directional | `4` capped by tier, `60` metres, `0.75`, `0.15`. |

Keep shadow fields optional. The light kind selects which fields are available, and scene creation assigns the views. `scene.setLight` writes to the existing light record with the same defaults and keeps the existing shadow assignment. Light updates on the frame path read scalar and vector components directly.

| Input | Required | Optional and defaults | Reason |
| --- | --- | --- | --- |
| `FogDesc` | None | `space` = `'hdr'`, `color` = the engine's default clear colour converted to the chosen space, `density` = `0` per metre. | A fog description enables the existing scene path with zero fog until configured. |
| `AmbientDesc` | None | `sky` and `ground` = linear white, `intensity` = `0`, `direction` = `[0, 1, 0]`, normalized. | A scene without a configured hemisphere adds no hemisphere light. |
| `ParticleKindDesc` | `name`, `capacity`, `life` in seconds, `size` in metres. | `maxEmitters` = `4`, `rate` = `0`, `shape` = point, `direction` = `[0, 1, 0]`. `spread`, `speed`, `inherit`, `drag`, `rotation`, `spin`, `stretch` and `soft` = `0`, `gravity` = `[0, 0, 0]`, `sizeOverLife` = constant `1`, `color` = linear white, `align` = `'camera'`, `blend` = `'additive'`, `radial`, `sort` and `lit` = false, `fog` = true, `texture` omitted for a soft dot. `turbulence`, `ground` and `sheet` are opt-in. | The caller supplies the identity, memory budget and the billboard's lifetime and size. Other settings keep the existing defaults. |

Particle shape fields follow the selected shape. Point needs no fields, sphere and disc need a radius, box needs full extents, and cone needs a radius and an angle in radians. A sphere's `surface` defaults to false. Turbulence requires `amplitude` and `frequency`. A ground starts at `height: 0` and defaults to bouncing with `bounce: 0.4` and `friction: 0.8`. Set `kill: true` to remove particles on contact. A sheet requires a texture and positive `columns` and `rows`. It defaults to `frames: columns * rows`, `fps: 0` (one play over the lifetime) and `randomStart: false`.

Verify the short scene through the package entry. Compare its resolved records with their fully specified equivalents, and check a packed material with glTF defaults. Keep the existing shader hash, pipeline count and viewer parity checks. Exercise `setLight` every frame in the allocation gate with a reused light description.

### Migrating scene descriptions

- Remove `position` and `range` from directional lights, and remove cone and direction fields from point lights. Supply a direction for every directional and spot light and both cone half-angles for a spot. Use the old implicit values above to preserve the same lighting.
- Put `near` and `moveThreshold` on local lights. Put cascade count, distance, split and blend on directional lights.
- For a decoded texture, supply `image`. For an encoded texture, supply `bytes` and `mime`. Remove any redundant source field. Existing matching `colorSpace` values can stay.
- Code that reads a scene description directly should handle omitted fields. Scene creation resolves the new defaults, and pack records still supply their explicit material and texture fields.

## A2. Shape factories

The [release plan's factory names and arguments](plan-0.5.0.md#a2-physics-shape-names) are the migration contract for `zorzajs/physics`. The render geometry signatures stay as documented. For equal dimensions, these calls make a matching render mesh and collider.

| Geometry | Physics | Migration from 0.4 |
| --- | --- | --- |
| `geometry.box(w, h, d)` | `boxShape(w, h, d, rounding?)` | Double each old half extent. |
| `geometry.sphere(r)` | `sphereShape(r)` | Rename and keep the same radius. |
| `geometry.capsule(r, h)` | `capsuleShape(r, h)` | Move the radius first and double the old half segment length. The total end-to-end extent is `h + 2 * r`. |
| `geometry.cylinder(r, r, h)` | `cylinderShape(r, h, rounding?)` | Move the radius first and double the old half height. |
| — | `halfSpace(nx, ny, nz, offset?)` | Rename `plane`. The normal is normalized and the solid is `dot(unitNormal, p) <= offset`. Offset defaults to `0` metres. |

Keep rounding in metres and the same outer dimensions for rounded boxes and cylinders. Keep the solver's internal half extents and its existing determinism hashes. Check the actual bounds with unequal dimensions and a nonzero capsule segment so swapped arguments and halved dimensions are visible.

## A3 and A4. Export collisions and misleading inputs

The TypeScript 6.0.3 compiler resolved the public export symbols across all eight code entries on `dev` at `66e8be0`. It found 12 different bindings under repeated names. Five are the shape factories in A2. The remaining name changes complete the package export check.

| Collision | Cause | Public API in 0.5.0 |
| --- | --- | --- |
| `SHAPE_BOX`, `SHAPE_PLANE`, `SHAPE_SPHERE` in input and physics | Picking tags and collider tags use different tables. `SHAPE_BOX` happens to be `2` in both. | Rename the input tags to `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE` and `PICK_SHAPE_SPHERE` at the package entry. |
| `pushEvent` in anim and input | The functions write different event queues. | Export `pushAnimEvent` and `pushInputEvent`. |
| `EventQueue` in input and physics | Input declares an interface, and physics exposes the class for contacts and sensor events. | Export the input type as `InputEventQueue`. |
| `Curve` in audio and geometry | Audio means a fade law, and geometry means a parametric 3D path. | Export the audio type as `AutomationCurve`. |
| `DocumentLike` in audio and input | Both describe the host page with different required fields. | Export `AudioDocumentLike` and `InputDocumentLike`. |

| Other A4 finding | Proposed public API |
| --- | --- |
| `geometry.cylinder(radiusTop, radiusBottom, height, …)` accepts a tapered solid while the physics cylinder has one radius. A three-number call to the new physics factory still compiles if all three render arguments are copied into it. | Consider `cylinderShape(radius, height, { rounding })` as a separate A4 decision after A2. The options type would catch the copied render call. |
| Input's `addPlane` describes a double-sided surface using `dot(n, p) + d = 0`. Its distance argument has the opposite sign from the physics half-space offset for the same unit normal. | Keep `halfSpace` and document the conversion at `addPlane`. Use a named `constant` field if changing the picking builder's signature. |
| `lookAt(camera, ex, ey, ez, tx, ty, tz)` accepts an eye and a target as six interchangeable numbers. | Evaluate a vector-based setup call in a separate change. Preserve the scalar path for camera controllers that run every frame. |
| `buildMeshes` accepts `wideIndices` through the same input as `buildMesh` even though the splitting entry point always emits 16-bit indices. | Make the split builder's parameter exclude `wideIndices` and share the types for the other mesh data. |
| `MeshInput` accepts both `material` and `submeshes`, only one skin stream, and both `colors` and `lightmapUvs`, then fails during mesh building. | Express the existing mutual exclusions and paired streams in the type. The runtime checks still cover plain JavaScript. |

The package test compares bindings, including types and equal-valued constants. A3 expects zero collisions after A2 and the name changes above.
