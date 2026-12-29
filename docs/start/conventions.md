# Conventions

Every module in Zorza.js follows the same coordinate, color, handle, and frame-order rules.

## Space, units, and matrices

| Property | Convention |
| --- | --- |
| Units | Meters, seconds, radians, kilograms |
| Axes | Right-handed: **+X right, +Y up, -Z forward** (matches glTF and three.js) |
| Quaternions | `[x, y, z, w]`, unit length (callers normalize unless a function says otherwise). Build one with `quat.fromAxisAngle`, below |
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

A rotation of a quarter turn about +Y, with `quat` from `zorzajs/core`:

```ts
import { quat } from 'zorzajs/core';

const turn = quat.fromAxisAngle(quat.create(), [0, 1, 0], Math.PI / 2);
```

## Camera position

`camera.position` and `camera.target` are `Float32Array(3)`s in world metres. Set both with `lookAt(camera, ex, ey, ez, tx, ty, tz)`, or write one with an array: `camera.position.set([0, 6, 8])`.

`camera.position.set(x, y, z)` is `Float32Array.set`, which takes an array and an offset. With three numbers it throws a `RangeError` or writes nothing. The `position` of an object in the scene does take `set(x, y, z)`.

## Depth and clip space

Zorza uses WebGPU NDC (`z` in `[0, 1]`) with **reverse-Z** and an infinite far plane. The near plane maps to `1.0` and infinity maps to `0.0`, which is why `createCamera(fovY, near)` has no `far` argument. An orthographic camera (`projection: 'orthographic'`) keeps reverse-Z between its `near` (`1.0`) and a finite `far` (`0.0`). The depth buffer is `depth32float`, cleared to `0.0`, with compare function `greater-equal`.

## UVs and normal maps

UVs follow glTF: `(0, 0)` is the top-left of the image and V increases downward. Textures are never flipped on upload. Built-in primitives (`geometry.box`, `geometry.sphere` and the rest) already flip V compared to three.js, so images appear right side up. For UVs from three.js, write `v = 1 - v` ([Troubleshooting](../guides/troubleshooting.md#assets-textures-and-colors)).

Normal maps use tangent-space **+Y (green up)**, matching glTF. Shaders read R and G and reconstruct Z. Tangent frames follow MikkTSpace (`bitangent = sign * cross(normal, tangent)`).

## Color spaces

> [!IMPORTANT]
> Every numeric color you pass into the API is linear scene-referred RGB(A). Convert an sRGB hex color such as `0xff8800` first.

```ts
import { color } from 'zorzajs/core';

const orange = color.fromHex([0, 0, 0], 0xff8800); // linear RGB
```

This rule covers the numbers of a material's colors (`color`, `emissive`, `specular.color`, `glass.attenuationColor`), `LightDesc.color`, `scene.clearColor`, `scene.fog.color`, `AddOptions.tint`, vertex colors and particle colors. Two places convert sRGB for you: a material color also takes a hex string such as `'#ff8800'` or `'#f80'`, and `Model.add(..., { color: 0xff8800 })` takes a hex number.

A texture's `colorSpace` defaults by its `usage`:

| `usage` | Default `colorSpace` |
| --- | --- |
| `color`, `emissive`, `specular` | `'srgb'` (alpha stays linear) |
| `normal`, `orm`, `transmission`, `thickness` | `'linear'` |

The renderer shades in linear HDR and converts to sRGB at the end of the output pass, after exposure and tone mapping. The HDR target formats are in [GPU and shaders](../architecture/gpu-and-shaders.md).

## Handles

Anchors, particle emitters, audio voices, and physics bodies, colliders and joints are integer handles, never `0`. Once you remove what a handle names, the handle stays dead, even after the engine reuses its slot. [Lifecycle and embeds](../architecture/lifecycle-and-embeds.md) gives the bit layout.

A removed instance has `alive === false`. Other property reads and writes throw. In 3D physics, `world.isValid(body)` checks a body. Creating a dependent collider on a dead body throws an `EngineError`.

A removed 2D sprite, line or text label throws on every read and write, and `item.alive` turns false; a second `item.remove()` does nothing. Reading a 2D body pose throws on a destroyed body: use `world.isBodyValid(body)` when a 2D body may have been destroyed.

## Frame execution order

Each `engine.frame` call (or tick of `engine.start`) runs in this order:

1. Your `update(dt, time)` callback (sample input, step physics, update animation, move instances and lights).
2. Removal flush (removal queue drains and cascades child attachment policies).
3. Attachment resolver (propagates parent and joint transforms to children).
4. Renderer (dirty GPU uploads, culling, shadows, light clustering, main pass, particles, post-processing, output pass).
5. Anchor projection (projects 3D anchors into CSS pixel coordinates).
6. Your optional `after()` callback (apply anchor DOM styles, inspect `engine.stats`).

## Where allocations happen

- Load-time calls allocate freely and validate strictly. They throw `EngineError` or `PackError` on bad input: `createEngine`, `createScene`, `buildMesh`, `createModel`, `openPack`, `new World`.
- Per-frame calls allocate nothing once the game runs: `update`, `object.position.set`, `step`, `beginFrame`, `world.update`.
- `zorzajs/core` math functions write into an `out` array you pass.
