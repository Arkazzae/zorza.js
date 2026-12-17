# Procedural textures

`TextureDesc.image` takes a canvas, `ImageData`, raw RGBA bytes or an `ImageBitmap`, so you can upload a texture made in code. `normalMapFromHeight` turns a height field into a normal map.

```ts
import type { MaterialDesc, TextureDesc } from 'zorzajs';

const textures: TextureDesc[] = [];
const materials: MaterialDesc[] = [];

// Painted base color from an OffscreenCanvas (sRGB)
const canvas = new OffscreenCanvas(512, 512);
const ctx = canvas.getContext('2d')!;
ctx.fillStyle = 'rgb(96, 140, 60)';
ctx.fillRect(0, 0, 512, 512);
const grass = textures.push({ name: 'grass', usage: 'baseColor', colorSpace: 'srgb', image: canvas }) - 1;

materials.push({ name: 'grass', baseColorTexture: grass });
```

Pass `textures` and `materials` in the content you give `engine.createScene`. A mesh drawn with material `grass` shows the canvas's green.

## Texture sources (`TextureDesc`)

A `TextureDesc` takes these fields, and one source: an in-memory `image`, or encoded `bytes` with their `mime`.

| Field | Default | Values |
| --- | --- | --- |
| `usage` | required | `'baseColor'`, `'emissive'`, `'normal'`, `'orm'`, `'specular'`, `'transmission'` or `'thickness'` |
| `colorSpace` | by `usage` | `'srgb'` for `baseColor`, `emissive` and `specular`; `'linear'` for the others. The other value throws. |
| `name` | from the texture's index | A label for error messages |
| `mipmaps` | `true` | Generate a full mip chain on the GPU |

| `TextureDesc.image` type | How it uploads | Best for |
| --- | --- | --- |
| `HTMLCanvasElement` or `OffscreenCanvas` | Read through `createImageBitmap(canvas, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` | 2D drawing, painted albedo, decals |
| `ImageData` | Uploaded byte for byte; the `ImageData` must be in the `'srgb'` color space | Exact 2D canvas readbacks |
| `TexturePixels` (`{ width, height, data }`) | Uploaded byte for byte (`Uint8Array` or `Uint8ClampedArray`, `width × height × 4` RGBA, top to bottom, straight alpha) | Procedural ORM, noise, normal maps, exact low-alpha colors |
| `ImageBitmap` | Copied directly (decode with `premultiplyAlpha: 'none'` and `colorSpaceConversion: 'none'`) | Pre-decoded images |

Raw bytes go in as `TexturePixels`:

```ts
// Exact linear ORM bytes (R = occlusion, G = roughness, B = metallic)
const orm = new Uint8Array(256 * 256 * 4);
for (let i = 0; i < 256 * 256; i++) {
  orm[i * 4] = 255;     // full AO
  orm[i * 4 + 1] = 200; // rough
  orm[i * 4 + 2] = 0;   // dielectric
  orm[i * 4 + 3] = 255;
}
textures.push({
  name: 'grass.orm',
  usage: 'orm',
  colorSpace: 'linear',
  image: { width: 256, height: 256, data: orm },
});
```

> [!WARNING]
> The engine reads each source once, in `createScene`. Drawing on the canvas later does not change the texture.

A 2D canvas stores premultiplied color, so pixels with low alpha lose precision when the engine reads them. Use `TexturePixels` when exact low-alpha colors matter. To change a texture after load, mark it `editable` and write to it with a scene edit's `writeTextureRegion` ([Runtime scene edits](world-streaming-and-edits.md)).

An invalid description throws an `EngineError` during `createScene`, for example `texture grass.orm: orm must be linear`. That covers a wrong `colorSpace` for the `usage`, zero dimensions, a missing or double source, and a wrong `data.length`. An image larger than `engine.knobs.textureMaxSize` is scaled down to fit.

## Normal maps from height fields

Zorza has no bump-map slot. Run `normalMapFromHeight` once, while loading, to turn a height map into a normal map:

```ts
import { normalMapFromHeight } from 'zorzajs';

const height = new Float32Array(512 * 512); // smooth float heights in [0, 1]
// ... fill height ...

const normalPixels = normalMapFromHeight(
  { width: 512, height: 512, data: height },
  { strength: 0.01, wrap: 'repeat' },
);

textures.push({
  name: 'stone.normal',
  usage: 'normal',
  colorSpace: 'linear',
  image: normalPixels,
});
```

Set the material's `normalTexture` to this texture's index.

| Option | Default | Meaning |
| --- | --- | --- |
| `strength` | required | Relief depth (height `0` to `1`) as a fraction of texture width. Resolution-independent: a 2 m surface at `0.01` gives 2 cm bumps. Negative values sink the relief. |
| `wrap` | `'repeat'` | `'repeat'` wraps across opposite edges without a seam; `'clamp'` takes one-sided edge differences for non-tiling decals or panels. |
| `channel` | `'r'` | `'r'`, `'g'`, `'b'`, or `'a'` when reading an RGBA source. |
| `invertY` | `false` | Keeps +Y (green up) for Zorza/glTF; set `true` only if exporting a DirectX normal map. |

The height source is `{ width, height, data }`, `ImageData`, an `HTMLCanvasElement`, an `OffscreenCanvas` or an `ImageBitmap`. `data` is a `Float32Array` with 1 float per texel, or a `Uint8Array` or `Uint8ClampedArray` with 1 byte or 4 RGBA bytes per texel.

Use a `Float32Array` for gentle slopes, because 8-bit heights show faint steps. The normal map has 8 bits per channel, so keep the steepest slope under about 60°. Adjust the depth afterwards with `MaterialDesc.normalScale`.

To port `bumpScale` from three.js, start at `strength = bumpScale / (pixelsPerTexel * textureWidth)`, where `pixelsPerTexel` is the number of screen pixels one texel covers. Where one texel covers one pixel, that is `bumpScale / textureWidth`. Then adjust `normalScale` by eye.

Open `examples/viewer/index.html?scene=procedural` to see canvas, `ImageData`, raw pixel and height-to-normal textures side by side.

Reference: [Scene content](../reference/api/content-and-geometry.md#scene-content-scenecontent) and [Normal maps](../reference/api/content-and-geometry.md#normal-maps-normalmapfromheight).
