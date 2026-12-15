# Conventions

Every module in Zorza.js follows the same coordinate, color, handle, and frame-order rules.

## Space, units, and matrices

| Property | Convention |
| --- | --- |
| Units | Meters, seconds, radians, kilograms |
| Axes | Right-handed: **+X right, +Y up, -Z forward** (matches glTF and three.js) |
| Quaternions | `[x, y, z, w]`, unit length (callers normalize unless a function says otherwise) |
| Matrices | Column-major `Float32Array(16)`, column vectors (`mat4.mul(out, a, b)` computes `a * b`) |
| Joint matrices | Row-major 3×4 (`Float32Array(12)` per joint, 3 rows of `vec4`) |
| Winding | Counter-clockwise front faces; back faces are culled unless `doubleSided: true` |

```text
  3D World (right-handed)       UV Space (glTF)         Reverse-Z Depth
         +Y (up)                (0,0) ────► +U          near plane  z = 1.0
          │                       │                       │
          │   -Z (forward)        │   texture             │  depth32float
          │  /                    ▼                       ▼  (greater-equal)
          └──────► +X (right)    +V  (1,1)              infinity    z = 0.0
```

## Depth and clip space

Zorza uses WebGPU NDC (`z` in `[0, 1]`) with **reverse-Z** and an infinite far plane. The near plane maps to `1.0` and infinity maps to `0.0`, which is why `createCamera(fovY, near)` has no `far` argument. An orthographic camera (`projection: 'orthographic'`) keeps reverse-Z between its `near` (`1.0`) and a finite `far` (`0.0`). The depth buffer is `depth32float`, cleared to `0.0`, with compare function `greater-equal`.

## UVs and normal maps

UVs follow glTF: `(0, 0)` is the top-left of the image and V increases downward. Textures are never flipped on upload. Built-in primitives (`geometry.box`, `geometry.sphere`, etc.) already flip V compared to three.js so images appear right-side up automatically.

Normal maps use tangent-space **+Y (green up)**, matching glTF. Shaders read R and G and reconstruct Z. Tangent frames follow MikkTSpace (`bitangent = sign * cross(normal, tangent)`).

## Color spaces

> [!IMPORTANT]
> Every numeric color you pass into the API is **linear scene-referred RGB(A)**: `baseColorFactor`, `emissiveFactor`, `LightDesc.color`, `scene.clearColor`, `scene.fog.color`, `SpawnOptions.tint`, vertex colors, and particle colors. Convert sRGB hex colors like `0xff8800` with `color.fromHex(out, 0xff8800)` from `zorzajs/core` (the one exception is `Model.add(..., { color: 0xff8800 })`, which converts hex for you).

For textures, mark `baseColor`, `emissive`, and `specular` as `colorSpace: 'srgb'` (alpha stays linear), and `normal` and `orm` as `colorSpace: 'linear'`. The renderer shades in linear HDR (`rg11b10ufloat` or `rgba16float`) and converts to sRGB at the end of the output pass after exposure and tone mapping.

## Handles

Scene instances, anchors, particle emitters, audio voices, and physics bodies, colliders, and joints are all generation-checked integers (never `0`). The low bits hold a slot index and the high bits hold a generation counter.

In a 3D scene, removing an instance invalidates its handle immediately. `scene.isAlive(handle)` returns false, `slotOf` returns −1, and setters ignore the handle. In 3D physics, `world.isValid(body)` checks a body. Creating a dependent collider on a dead body throws an `EngineError`.

The 2D APIs throw on stale handles when updating sprites or reading a body pose. Drop the sprite handle after `scene.remove(sprite)` and use `world.isBodyValid(body)` when a 2D body may have been destroyed.

## Frame execution order

Each `engine.frame` call (or tick of `engine.start`) runs in this order:

1. Your `update(dt, time)` callback (sample input, step physics, update animation, move instances and lights).
2. Removal flush (`despawn` queue drains and cascades child attachment policies).
3. Attachment resolver (propagates parent and joint transforms to children).
4. Renderer (dirty GPU uploads, culling, shadows, light clustering, main pass, particles, post-processing, output pass).
5. Anchor projection (projects 3D anchors into CSS pixel coordinates).
6. Your optional `after()` callback (apply anchor DOM styles, inspect `engine.stats`).

## Where allocations happen

Load-time calls (`createEngine`, `createScene`, `buildMesh`, `createModel`, `openPack`, `new World`) allocate freely and validate strictly, throwing `EngineError` or `PackError` on bad input. Per-frame calls (`update`, `setTransform`, `step`, `beginFrame`, `world.update`) don't allocate in steady state, and `zorzajs/core` math functions write into caller-owned `out` arrays.
