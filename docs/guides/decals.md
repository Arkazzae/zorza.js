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

Blended, additive and glass materials take no decal. Points, lines, particles and the background take none either.

> [!NOTE]
> Call `createDecals` before `createUpscaler`: the other order is refused. Decals cost each marked pixel a walk over the decals that reach its part of the view.

`ray` and `hit` are those of [triangle picking](picking-and-lines.md). See the [decals API](../reference/api/decals.md) for every option and default.
