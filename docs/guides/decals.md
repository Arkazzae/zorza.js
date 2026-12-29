# Decals

A decal marks the surfaces inside a box: a bullet hole, soot, a stain, a footprint. `zorzajs/decals` places decals while the game runs, and each is lit and shadowed as the surface under it.

```ts
import { createDecals } from 'zorzajs/decals';

const decals = await createDecals(scene, {
  materials: [{ name: 'soot', map: sootPicture, roughness: 1 }],
});

if (scene.pick(ray, hit)) {
  decals.add({ material: 'soot', position: hit.point, normal: hit.normal, size: [0.4, 0.4, 0.3], parent: hit.object });
}
```

Await `createDecals` while the game loads: it compiles the scene's materials once more.

## Describe the marks

Each material names what it changes, and the rest of the surface stays as it was.

```ts
const materials = [
  { name: 'hole', map: hole, normalMap: holeNormals, roughness: 0.9 },
  { name: 'puddle', map: blot, keepColor: true, roughness: 0.05 },
  { name: 'rune', map: rune, emissive: [2, 0.6, 0] },
];
```

The pictures become layers of one texture, `textureSize` texels on a side. Raw pixels must have that size; images are scaled to it.

## Size the box

`size` is the width, height and depth of the box in metres. The mark covers every surface inside, across edges and round pipes.

A surface fades out where it turns away from the box's axis, between the angles of `angleFade`. Keep the depth small, so a mark does not show on a surface behind a thin wall.

## Move and remove decals

`add` returns a handle that changes, fades or removes the decal.

```ts
const mark = decals.add({ material: 'soot', position, normal, size: [1, 1, 0.5] });
mark.set({ opacity: 0.6 });
mark.fadeOut(8);
```

The pool holds `max` decals, and adding one more removes the oldest.

## Put a decal on something that moves

Pass the instance as `parent`, and the decal rides it, hides with it and is removed with it. The first example passes `hit.object`, which is `null` for a static.

```ts
decals.add({ material: 'hole', position: hit.point, normal: hit.normal, size: [0.1, 0.1, 0.1], parent: door });
```

Without `parent` the box stays in the world, and the mark slides over a door that opens.

## Keep a surface clean

A decal marks an instance only when their `lightMask` values share a bit.

```ts
const hands = scene.add('hands', { lightMask: 0b10 });
decals.add({ material: 'soot', position, normal, size, lightMask: 0b01 });
```

The same bits choose which lights reach the instance, so give your lights both bits.

## What takes no decal

Glass, points, lines, particles and the background take none. Neither does a blended surface: `alphaMode` `'blend'`, `'additive'`, `'multiply'` or `'premultiplied'`.

Surfaces with `depthBias`, `depthTest` or `depthWrite` take decals as others do. A depth bias does not move the surface, so put the box where the mesh is.

## Know what a decal changes on your own shaders

- An unlit surface takes the mark's colour.
- A surface hook runs first, and the mark lies over what it returns. A light hook lights the marked surface.
- A [shader definition](../reference/api/shaders-and-hooks.md) takes decals where it lights through `shade`. A colour it computes itself keeps none. On WebGL 2 its `compat` hook draws it, and that takes them.

A mask surface keeps its holes: decals do not change alpha.

## Count the textures of a material

One shader stage takes 16 textures on most WebGL 2 devices. A WebGPU device takes what it offers, often 48 and never under 16. Decals add one to every surface on WebGPU, and two on WebGL 2. These are WebGL 2's counts for a lit surface with base colour, normal and ORM maps, its shadows and its lightmaps:

| Scene | Without decals | With decals |
| --- | --- | --- |
| As above | 9 | 11 |
| With a probe grid | 10 | 12 |

An emissive map, specular maps, a clearcoat, lobes and hook textures add one each. On WebGL 2 a blended or glass surface takes no decals and no textures for them.

Where a material does not fit, `createDecals` fails before it makes anything. The error names the material, what it would sample and the limit, and the scene draws as before. [Reflection probes](../reference/api/reflection-probes.md) add to the same count.

A material that a scene edit adds beside decals gives up its separate occlusion map first, then its bump map, then the maps of its lobes. If it still does not fit, the edit is refused by the material's name.

WebGL 2 also counts the units of a whole scene: the decals take two that none of its materials binds. An edit or a streamed level may add materials later; the decals then move to two other units. Where the materials leave no two, `createDecals` fails, or the edit is refused with an error that names the units the decals hold, before anything changes.

> [!NOTE]
> Call `createDecals` before `createUpscaler`: the other order is refused. A save from `zorzajs/snapshot` does not hold decals. Decals cost each marked pixel a walk over the decals that reach its part of the view.

`ray` and `hit` are those of [triangle picking](picking-and-lines.md). See the [decals API](../reference/api/decals.md) for every option and default.
