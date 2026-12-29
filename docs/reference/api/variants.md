# Material variants API

Material variants are the finishes an imported model declares with glTF `KHR_materials_variants`. From 0.9.0, the entry `zorzajs/variants` lists, selects and resets them, one object at a time.

```ts
import { loadModel } from 'zorzajs';
import { selectVariant, variantNames, withVariants } from 'zorzajs/variants';

const chair = withVariants(await loadModel('chair.zpk'));
const scene = await engine.createScene({ models: { chair } });
const mine = scene.add('chair');

variantNames(mine); // ['Base', 'Cobalt']
selectVariant(mine, 'Cobalt');
selectVariant(mine, null); // the materials of the file
```

## What `withVariants` loads

`withVariants(model: LoadedModel): LoadedModel` adds every material a variant maps to the model's content. Call it before `createScene` and give the scene what it returns. A model without variants is returned as it is.

The scene then pays for each variant material, whether or not you ever select it:

- the parameters and bind groups of the material;
- its textures, decoded and uploaded;
- its pipelines, compiled with the scene.

Without `withVariants`, the scene loads the default materials only. `variantNames` still lists the variants, and `selectVariant` with a name throws.

The returned pack reads this one model. Read other models of the same file from the pack that `loadModel` gave.

## Functions

| Function | Result |
| --- | --- |
| `variantNames(target): readonly string[]` | The variant names in the file's order; empty for a model without them |
| `activeVariant(target): string \| null` | The selected name, or `null` for the materials of the file |
| `selectVariant(target, name: string \| null): void` | Draws the object with that variant; `null` resets it |
| `linkVariants(hierarchy, content, model): AuthoredModel` | Lets the other functions take a hierarchy of `addAuthoredModel` |

`target` is an object of `scene.add(model)` or a linked hierarchy. `selectVariant` compiles and loads nothing. It returns each submesh that the variant does not map to its default material. Other objects of the model keep theirs.

`selectVariant` throws `EngineError` for these:

- an unknown name, and the message gives the close names;
- a model without variants, or loaded without `withVariants`, when `name` is not `null`;
- a removed object;
- an `addAuthoredModel` hierarchy that was not linked.

Both `selectVariant` and `variantNames` allocate. Call them when the player chooses, not every frame.

## What `withVariants` refuses

A selection changes materials and keeps the vertices, which were packed for the default material. `withVariants` throws `EngineError`, with the variant and both materials, when a variant needs other vertices:

| The variant material | What to change |
| --- | --- |
| Samples a second UV set, and the default material does not | Give both materials the same UV sets |
| Has a texture, and its UV set or baked texture transform differs from the default's | Give both materials the same transform and UV set |
| Has a normal map, and the pack is older than 0.9.0 | Pack the model again |

It also refuses two variants with one name, and an older pack that draws parts together which a variant gives different materials.

Alpha mode and double-sidedness may differ between a variant and the default. A `mask` or `blend` variant casts the shadow of its own mode.

## Hierarchies

A model packed with `authored: true` is placed with `addAuthoredModel`. Build the scene from the content that `withVariants(model)` reads, and link each placement:

```ts
import { addAuthoredModel } from 'zorzajs';
import { linkVariants, selectVariant, withVariants } from 'zorzajs/variants';

const shop = withVariants(model);
const content = await shop.pack.content([shop.name]);
const { meshes, textures, materials } = content;
const scene = await engine.createScene({ meshes, textures, materials });
const counter = linkVariants(addAuthoredModel(scene, content, shop.name), content, shop.name);
selectVariant(counter, 'Cobalt');
```

`selectVariant` overwrites a material you set yourself on a submesh that the variants map.

## With other features

| Feature | What happens |
| --- | --- |
| One mesh used by several nodes of a model | Every copy inside the object changes together |
| `addMany` and `statics` | They draw the default materials |
| Prefabs | A copy takes the variant its source had, and then changes alone |
| Picking | A hit names the object, as before |
| Shadows | The shadow follows the material the object draws |
| [Scene snapshots](snapshot.md#material-choices) | A snapshot saves the selected name and restores it |

Editable scenes and world streaming are not covered: variant selection is not tested there.
