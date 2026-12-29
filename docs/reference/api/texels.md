# Typed textures

`zorzajs/texels` makes 3D and 2D-array textures that material hooks and screen passes sample. From 0.9.0, on WebGPU and WebGL 2. The engine never imports it: a texture's description carries the code that makes it.

```ts
import { texelTexture, writeTextureLayer } from 'zorzajs/texels';

const side = 16;
const data = new Uint8Array(side * side * side * 4);
const scene = await engine.createScene({
  meshes: [wall],
  textures: [texelTexture({ dimension: '3d', width: side, height: side, depth: side, data })],
  materials: [{ name: 'tinted', hook: 'volume', hookTextures: { grade: 0 } }],
}, { hooks: [volume] });
writeTextureLayer(scene, 0, 3, new Uint8Array(side * side * 4));
```

A hook declares the shape of such a texture in [`textureTypes`](shaders-and-hooks.md#portable-shader-hooks), and a material names it by its index in `SceneContent.textures`. A screen pass names the description in its [`textures`](shaders-and-hooks.md), so a texture that only passes sample needs no place in the scene.

## `texelTexture`

`texelTexture(desc): TextureDesc` gives an entry of `SceneContent.textures` with usage `'data'`.

| Field | Meaning |
| --- | --- |
| `dimension` | `'3d'` or `'2d-array'` |
| `width`, `height`, `depth` | Texels, whole numbers from 1. `depth` counts slices or layers. The device's 3D, 2D and layer limits bound them |
| `format` | Default `'rgba8unorm'`. Also `'r8unorm'`, `'rg8unorm'`, `'rgba8unorm-srgb'`, `'r16float'`, `'rg16float'`, `'rgba16float'` |
| `data` | All texels, x first, then y, then slice or layer. A `Float32Array` for the float formats, bytes otherwise |
| `mipmaps` | Default false. The levels are made on the CPU by a box filter, which takes every texel of an odd side too |
| `name` | Label for diagnostics |

An engine's hooks can use 127 different lists of texture shapes between them.

`createScene` refuses a wrong shape, format, data length or limit, and a material slot such as `colorTexture` that names the texture. From 0.9.0 a material that a [scene edit](../../guides/world-streaming-and-edits.md) adds may sample the scene's typed textures through its hook, checked as `createScene` checks it. An edit cannot add, replace or release a typed texture, even an unused one, so make them with the scene.

## `writeTextureLayer`

`writeTextureLayer(scene, texture, layer, data)` replaces one layer of an array, or one slice of a 3D texture. `texture` is the index in `SceneContent.textures`. A layer of a mipmapped array gets new mips. A 3D texture with mipmaps takes no writes. It throws for another texture, a wrong layer or length, and a destroyed scene. It allocates.
