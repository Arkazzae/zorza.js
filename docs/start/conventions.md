# Conventions

Every module in Zorza.js shares one set of mathematical, graphical, and lifecycle conventions.

## Space and units

| Property | Convention |
| --- | --- |
| Units | Meters (length), seconds (time), radians (angles), kilograms (mass) |
| Coordinate system | Right-handed: **+X right, +Y up, -Z forward** (matches glTF and three.js) |
| Quaternions | `[x, y, z, w]` (unit length; callers normalize unless noted) |
| Matrices | Column-major `Float32Array(16)`, column vectors (`mat4.mul(out, a, b)` computes `a * b`) |
| Joint matrices | Row-major 3×4 (`Float32Array(12)` per joint, 3 rows of `vec4`) |
| Triangle winding | Counter-clockwise (CCW) front faces; back faces culled unless `doubleSided: true` |

## Clip space and depth

- **WebGPU NDC:** `z` in `[0, 1]`.
- **Reverse-Z with infinite far plane:** the camera's near plane maps to `1.0` and infinity maps to `0.0`. There is no far plane parameter on `createCamera(fovY, near)`.
- **Depth buffer:** `depth32float`, cleared to `0.0`, compare function `greater-equal`.

## Textures, UVs, and normals

- **UV origin:** Top-left `(0, 0)`, V increasing downward (glTF convention). Textures are never vertically flipped on upload.
- **Primitive UVs:** `geometry.box`, `geometry.sphere`, and the other built-in primitives already invert V relative to three.js so images appear right-side up without flipping.
- **Normal maps:** Tangent-space **+Y (green up)**, matching glTF. Shaders read R and G and reconstruct Z.
- **Tangent frame:** MikkTSpace-compatible, `bitangent = sign * cross(normal, tangent)`.

## Color spaces

- **All runtime numbers are linear scene-referred RGB(A):** `MaterialDesc.baseColorFactor`, `emissiveFactor`, `LightDesc.color`, `scene.clearColor`, `scene.fog.color`, `SpawnOptions.tint`, vertex colors, and particle colors.
- **Converting sRGB hex values:** Use `color.fromHex(out, 0xRRGGBB)` from `zorzajs/core` (or pass hex directly to `Model.add(..., { color: 0xRRGGBB })`, which converts automatically).
- **Textures:**
  - `baseColor`, `emissive`, `specular` → `colorSpace: 'srgb'` (alpha remains linear)
  - `normal`, `orm` → `colorSpace: 'linear'`
- **Output:** The renderer shades in linear HDR (`rg11b10ufloat` or `rgba16float`) and converts to sRGB in the output pass after exposure and tone mapping.

## Handles

Scene instances, anchors, particle emitters, audio voices, and physics bodies/colliders/joints are all addressed by **generation-checked integer handles** (never `0`):

- Low bits hold the slot index; high bits hold a generation counter.
- Destroying an object invalidates its handle immediately.
- Reads and writes on a dead handle are safe no-ops (`isAlive` returns `false`, `slotOf` returns `-1`, setters do nothing).
- Creating a dependent resource on a dead handle (such as `world.addCollider` on a destroyed body) throws an `EngineError`.

## Frame execution order

Each call to `engine.frame` (or tick of `engine.start`) runs in this exact order:

1. Your `update(dt, time)` callback (sample input, step physics, update animation, mutate transforms/lights/particles).
2. Removal flush (`despawn` queue drains; cascaded child attachments run).
3. Attachment resolver (propagates parent and joint transforms to children).
4. Renderer (dirty uploads, culling, shadows, light clustering, main pass, particles, post-processing, output pass).
5. Anchor projection (projects 3D anchors into CSS pixel coordinates).
6. Your optional `after()` callback (apply anchor DOM transforms, read `engine.stats`).

## Allocation discipline

- **Load time (`createEngine`, `createScene`, `buildMesh`, `createModel`, `openPack`, `new World`):** allocates and validates strictly, throwing `EngineError` or `PackError` on bad input.
- **Frame loop (`update`, `setTransform`, `step`, `beginFrame`, `world.update`):** zero heap allocations in steady state. Math helpers in `zorzajs/core` write into caller-supplied `out` buffers (`vec3.add(out, a, b)`).
