# Assets and packs

Zorza's renderer doesn't parse glTF files. Instead, you convert prepared `.glb` files into binary `.bin` packs at build time with `npx zorzajs pack` (or `node tools/pack.ts` in a source checkout), then stream them straight to the GPU without HTTP range requests. An editor or an upload form can run the same packer in the page with the experimental `zorzajs/pack` entry: see [Packing in the browser](packing-in-the-browser.md).

```
art tools ──▶ prepared .glb ──zorzajs pack──▶ .bin pack (ZRZ1) ──zorzajs/asset──▶ GPU
```

Export standard glTF 2.0 `.glb` files at final triangle counts, real-world meters (`+Y` up), embedded PNG/JPEG/WebP textures, and MikkTSpace tangents if your normal maps require them. The packer quantizes vertex streams, generates missing tangents, optimizes index cache order, compresses sections with `deflate-raw`, and stores images as raw encoded bytes for the browser to decode. Check the [glTF support table](../reference/gltf-support.md) before exporting assets that use extensions.

## Packing (`npx zorzajs pack`)

Pack one or more GLBs into a single file, or split them into priority-ordered groups with `--group`:

```sh
npx zorzajs pack level.glb props.glb --out public/level.bin --stats
npx zorzajs inspect public/level.bin

npx zorzajs pack --out-dir public/packs \
  --group room room.glb \
  --group characters hero.glb guide.glb \
  --group props crate.glb barrel.glb
```

| Flag | Purpose |
| --- | --- |
| `--out <file.bin>` | Write one pack from all inputs |
| `--scene <index>` | Use a zero-based scene index for the input just before this flag |
| `--authored` | Keep its [cameras, lights and visibility](../reference/api/pack-reader.md#authored-scenes) |
| `--extra <key>` | With `--authored`, keep this scalar scene or node tag. Repeat for more keys. |
| `--out-dir <dir> --group <name> <glb...>` | Write `<dir>/<name>.bin` per group (shared images duplicate across groups with a warning) |
| `--stats` | Print per-model/mesh byte counts, instancing expansion, node-animation skeletons, UV errors, and morph stats |
| `--order priority\|input` | `priority` (default) puts geometry and skeletons first, then small images and clips, then large images |
| `--no-node-animation` | Bake node-animated models at rest pose as static scenery |
| `--node <name>` or `--node '#<index>'` | After a `.glb`, keep that node addressable per placement, such as a door hinge or an empty camera mount ([selected model nodes](attachments-and-anchors.md#selected-model-nodes)) |
| `--compress bc` | Store BC7/BC5 copies of PNG textures with their mip chains ([block-compressed textures](#block-compressed-textures)) |
| `--texture-variant <image>=<file.ktx2>` | After a `.glb`, use a pre-encoded KTX2 file (BC7, BC5, ASTC, ETC2 or EAC RG11) as one image's variant |
| `--no-image-fallback` | Leave out images whose variants cover every use in every family of the pack: smaller, but only for devices with those families |
| `--inspect <file.bin>` | Print the TOC and verify every section's length and CRC-32 |

Models are named from `asset.extras.name`, `extras.name`, default scene `extras.name`, or the filename without `.glb` (names must be unique within a pack). Keep packs at or under 16 MiB (the packer warns above 16 MiB) and split larger games with `--group`. Always check stderr `warning:` lines: unsupported optional features warn instead of failing silently, while unsupported `extensionsRequired`, external/data URIs, or images other than PNG/JPEG/WebP/AVIF and KTX2/Basis fail with exit code `1`. A KTX2/Basis texture (`KHR_texture_basisu`) is decoded and stored as a PNG.

### Block-compressed textures

A decoded image takes 4 bytes per texel in GPU memory, plus a third more for its mips. With `--compress` the packer stores block-compressed copies of each PNG texture beside its image, every mip level included, filtered as the engine would generate it. A device that samples the family uploads these copies as they are, and they stay compressed on the GPU. Other devices load the image.

- `--compress bc`: BC7 for color and data, BC5 for normal maps, 1 byte per texel each (half of the RG8 a normal map otherwise takes).
- `--compress astc`: ASTC in the footprint `--astc-block` gives, from `4x4` (1 byte per texel, the default) to `12x12` (0.89 bits); a normal map keeps its X and Y alone. An image whose sides are not whole blocks of the footprint takes 4 × 4 when they are multiples of 4, and the packer says so.
- `--compress etc2`: ETC2 RGB8 for color and data whose every texel is opaque (half a byte per texel), RGBA8 for the rest (1 byte), EAC RG11 for normal maps (1 byte).

```sh
npx zorzajs pack level.glb --out public/level-bc.bin --compress bc --stats
```

BC encodes fastest; ETC2 and ASTC take several times as long. The CLI encodes on the machine's threads (`--threads` sets how many), with the same bytes for any number. Variants add to the pack: the `NormalTangentTest` sample is 1.6 MiB plain and 3.1 MiB with BC variants. `--no-image-fallback` then leaves out the images the variants replace (1.5 MiB); a device that samples none of the pack's families cannot load it. JPEG sources and images whose sides are not multiples of 4 keep their image only. To give them, or any image, a variant from your own encoder, pass a KTX2 file with `--texture-variant`:

```sh
npx zorzajs pack hero.glb --texture-variant hero_albedo=hero_albedo.bc7.ktx2 --out public/hero.bin
```

ASTC, ETC2 and EAC variants are given the same way, as KTX2 files: ASTC or ETC2 sRGB for color, linear for data, EAC RG11 or linear ASTC for a normal map. An ASTC normal map is taken only when its level 0 holds the PNG image's X and Y in R and G, since its file does not say which channels hold them; the packer compares the two and says what it found when it refuses one.

```sh
npx zorzajs pack hero.glb --texture-variant hero_albedo=hero_albedo.astc8x8.ktx2 --texture-variant hero_orm=hero_orm.astc8x8.ktx2 \
  --texture-variant hero_normal=hero_normal.eac.ktx2 --out public/hero-astc.bin
```

#### Which family for which devices

Desktop and laptop GPUs sample BC. Phones and tablets sample ASTC and ETC2, not BC, and without a variant they decode each image to RGBA8, at four to eight times the memory. WebGPU guarantees BC, or both ASTC and ETC2; WebGL 2 guarantees neither. A device downloads every variant in a pack, so build one pack per family from the same `.glb`, and one without variants for devices that sample none of them:

```sh
npx zorzajs pack forest.glb --compress bc --no-image-fallback --out public/levels/forest-bc.bin
npx zorzajs pack forest.glb --compress astc --astc-block 8x8 --no-image-fallback --out public/levels/forest-astc.bin
npx zorzajs pack forest.glb --compress etc2 --no-image-fallback --out public/levels/forest-etc2.bin
npx zorzajs pack forest.glb --out public/levels/forest-images.bin
```

- `bc` for desktops and laptops.
- `astc` for phones and tablets: 4 × 4 is closest to BC7 in quality at the same size, and 8 × 8 takes a quarter of its memory (2 bits per texel) where a texture allows the loss. Of ASTC's footprints only 4 × 4 and 8 × 8 divide power-of-two sides; the others, such as 6 × 6 (3.56 bits per texel), apply to textures whose sides are multiples of them, and a power-of-two texture packed with one takes 4 × 4, with a warning.
- `etc2` for phones without ASTC: ETC2 and EAC are part of OpenGL ES 3.0, the API under a phone's WebGL 2.
- The pack without variants for everything else. Since the family packs only go to devices that sample them, they can leave their images out.

The app picks the pack from `engine.caps`, in the order the reader prefers the families ([one family per pack](../reference/pack-format.md#one-family-per-pack)):

```ts
const family = engine.caps.bc ? 'bc' : engine.caps.astc ? 'astc' : engine.caps.etc2 ? 'etc2' : 'images';
const pack = await fetchPackStream(new URL(`levels/forest-${family}.bin`, document.baseURI).href);
const level = await packLevel(pack, placements, { compression: engine.caps });
```

### Compress a picture while it loads

Set `compress: true` on a texture to have the engine compress its picture on the GPU. Use it for pictures that no pack prepared: user uploads, generated textures, or a pack without variants.

```ts
const content = await pack.content();
const scene = await engine.createScene({
  meshes: content.meshes,
  materials: content.materials,
  textures: content.textures.map((texture) => ({ ...texture, compress: true })),
  statics: placeModel(content, 'room', [0, 0, 0]),
});
```

Color and data then take 1 byte per texel in GPU memory where RGBA8 takes 4, and a normal map takes 1 where RG8 takes 2. The engine picks BC7 and BC5, or ASTC 4 × 4 on a device without BC. The picture still downloads and decodes as before.

Twelve decoded pictures of 2,048 × 2,048 texels with mips (four color, four normal, four ORM), from the upload call to the GPU's last command:

| Upload | GPU memory | WebGPU | WebGL 2 |
| --- | --- | --- | --- |
| Uncompressed | 213.3 MiB | 34 ms | 150 ms |
| BC7 and BC5 | 64.0 MiB | 170 ms | 525 ms |
| ASTC 4 × 4 | 64.0 MiB | 96 ms | 506 ms |

These are medians of three runs on an Apple M5 in Chrome 159, by `examples/compress-check` at `8103f55c`. The WebGL 2 times of BC and ASTC include setting up the encoder's shaders again in every run, which a game does once. In the same check BC came within 0.3 dB of the packer's encoder, and ASTC lost up to 10 dB against it.

Block compression shows most where three colors meet within 4 texels. A material whose `alphaCutoff` crosses a soft alpha gradient gets a slightly ragged edge, so keep such a mask uncompressed.

> [!NOTE]
> The first compressed load in a browser also compiles the shaders, off the main thread. The scene waits for them: 0.8 to 2.0 s on WebGPU and 1.2 to 2.6 s on WebGL 2 in the check above. The browser and the driver then keep them, and a later visit's first load took 32 to 53 ms for nine small pictures.
>
> The BC7 shader has been made quicker to compile since that check: on an RTX 4070 SUPER under Linux it takes about 1 s, where it took 4 to 5 s.

Prefer variants from the packer when you can: they need no work at load, and the packer's ASTC encoder loses less detail. A texture that a scene edit writes to cannot be compressed. The [reference](../reference/api/content-and-geometry.md#pictures-compressed-while-they-load) lists the formats and the pictures that stay uncompressed.

### How special glTF features pack

Groups over 65,535 vertices split into `<mesh>/0`, `<mesh>/1`, ... sharing one quantization box so seams stay exact with `uint16` indices. `EXT_mesh_gpu_instancing` expands into model-space geometry parts (`<node>[k]`) up to `2²⁶` vertices (skinned instanced nodes are rejected), unless [`--shared-geometry`](../reference/api/packer.md#shared-geometry) keeps the mesh once. Non-skinned animated nodes become a synthesized skeleton named `nodes` (up to 256 joints, joint 0 = `(root)`) so you can animate and attach objects to moving wheels or doors like any character. Morph targets pack as one mesh per morphed node (`<model>#morph:<node>`) with `snorm16` deltas, widened culling bounds, and `sampled-f32` clip weight tracks. Point and line primitives (`POINTS`, `LINES`, `LINE_STRIP`, `LINE_LOOP`) pack as the model's point and line sets, read with `pack.lines(model)`. For material rules, see [glTF material handling](materials.md#gltf-material-handling-in-npx-zorzajs-pack).

## Loading in the browser

In Vite, `public/level.bin` is deployed beside `index.html`. Resolve its URL from the game page and set Vite's `base` to your deployment path (for example `'/game/'`) or `'./'` for a relocatable build.

Because the table of contents sits at byte 32, both streaming and whole-buffer loads work without HTTP `Range` requests:

```ts
import { fetchPackStream, openPack, openPackStream } from 'zorzajs';

// Streamed (resolves once header + TOC arrive):
const pack = await fetchPackStream(new URL('level.bin', document.baseURI).href, {
  onProgress: (loaded, total) => updateBar(loaded / total),
});

// Or from an ArrayBuffer (zero-copy views on raw sections):
const whole = await openPack(await (await fetch(url)).arrayBuffer());

// Or from any ReadableStream:
const streamed = await openPackStream((await fetch(url)).body!);
```

> [!TIP]
> In stream mode, call `pack.release()` as soon as `createScene()` finishes uploading so decoded CPU buffers are freed. `verify` (default `true`) checks every section's CRC-32 and vertex index bounds, throwing `PackError` on corrupt or truncated files.

## Turning packs into a scene

```ts
import { fetchPackStream, placeModel } from 'zorzajs';

const pack = await fetchPackStream(new URL('level.bin', document.baseURI).href);
const content = await pack.content(); // or pack.content(['room', 'hero'])
if (content.warnings.length) console.warn(content.warnings);

const scene = await engine.createScene({
  meshes: content.meshes,
  textures: content.textures,
  materials: content.materials,
  statics: placeModel(content, 'room', [0, 0, 0]),
  lights,
});
pack.release();
```

`placeModel` creates static placements for every static-layout mesh in the model and skips skinned meshes. Spawn dynamic or skinned meshes by index (`content.models.get('hero')!.meshes[0]`) or name (`content.meshes.map(m => m.name)`). Use `loadModelAnimations(pack, name)` from `zorzajs/anim` for the model’s skeleton, clips and selected nodes. [Animation](animation.md)

### Merging multiple packs into one scene

Append each pack's arrays and offset mesh, texture, and material indices:

```ts
import type { MaterialDesc, MeshDesc, PackContent, TextureDesc } from 'zorzajs';

interface Combined {
  meshes: MeshDesc[];
  textures: TextureDesc[];
  materials: MaterialDesc[];
}

function appendPack(into: Combined, from: PackContent) {
  const base = {
    mesh: into.meshes.length,
    texture: into.textures.length,
    material: into.materials.length,
  };
  into.textures.push(...from.textures);
  for (const m of from.materials) {
    into.materials.push({
      ...m,
      ...(m.colorTexture !== undefined ? { colorTexture: m.colorTexture + base.texture } : {}),
      ...(m.normalTexture !== undefined ? { normalTexture: m.normalTexture + base.texture } : {}),
      ...(m.ormTexture !== undefined ? { ormTexture: m.ormTexture + base.texture } : {}),
      ...(m.emissiveTexture !== undefined ? { emissiveTexture: m.emissiveTexture + base.texture } : {}),
      ...(m.specular !== undefined ? {
        specular: {
          ...m.specular,
          ...(m.specular.strengthTexture !== undefined ? { strengthTexture: m.specular.strengthTexture + base.texture } : {}),
          ...(m.specular.colorTexture !== undefined ? { colorTexture: m.specular.colorTexture + base.texture } : {}),
        },
      } : {}),
      ...(m.glass !== undefined ? {
        glass: {
          ...m.glass,
          ...(m.glass.transmissionTexture !== undefined ? { transmissionTexture: m.glass.transmissionTexture + base.texture } : {}),
          ...(m.glass.thicknessTexture !== undefined ? { thicknessTexture: m.glass.thicknessTexture + base.texture } : {}),
        },
      } : {}),
    });
  }
  for (const mesh of from.meshes) {
    into.meshes.push({
      ...mesh,
      submeshes: mesh.submeshes.map((s) => ({ ...s, material: s.material + base.material })),
    });
  }
  return base;
}
```

## Widening skinned culling bounds

The packer widens skinned bounds to hold every clip played alone. If IK, springs, or blended layers stretch limbs outside that box, pad `boundsMin`/`boundsMax` before `createScene`:

```ts
const pad = (v: ArrayLike<number>, d: number): [number, number, number] => [v[0]! + d, v[1]! + d, v[2]! + d];
const meshes = content.meshes.map((m) =>
  m.layout !== 'skinned'
    ? m
    : { ...m, boundsMin: pad(m.boundsMin ?? m.aabbMin, -0.5), boundsMax: pad(m.boundsMax ?? m.aabbMax, 0.5) },
);
```

Before shipping, confirm every pack is `≤ 16 MiB`, passes `npx zorzajs inspect`, has no unexpected warnings, builds URLs relative to `import.meta.url`, and runs cleanly under `node tools/serve.ts --mode opaque`.

## FBX files

Convert a static FBX prop or level piece to GLB, then pack it. The command is experimental.

```sh
npx zorzajs fbx crate.fbx --out crate.glb
npx zorzajs pack crate.glb --out public/crate.bin
```

Use it when the FBX file is all you have, such as a model from an asset pack. Read the loss list it prints.

For a character, or anything that moves, export glTF from your modelling tool instead. The command drops skeletons, skins, animation and blend shapes. It also gives no result that the tool's own glTF exporter would not give better. `--strict` makes it refuse such a file.

The [tools reference](../reference/tools.md#fbxts) lists the options and what is converted.

## OBJ, PLY and STL files

Packs and GLB are the formats to ship. For a model that only exists as OBJ, PLY or STL, `zorzajs/exchange` reads it in the page, in a worker or in a Node script:

```ts
import { importStl } from 'zorzajs/exchange';

const part = await importStl(new Uint8Array(await file.arrayBuffer()), { unit: 'mm', up: 'z' });
console.log(part.losses);
const scene = await engine.createScene({ meshes: part.meshes, materials: part.materials, statics: [{ mesh: 0 }] });
```

These files state no units, so pass `unit` and `up` when the model was not made in metres with Y up. Read `losses` once for each new source of files. The [model files reference](../reference/api/model-files.md) lists the options, what each format keeps, and how long large files take.
