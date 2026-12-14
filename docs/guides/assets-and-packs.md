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
| `--out-dir <dir> --group <name> <glb...>` | Write `<dir>/<name>.bin` per group (shared images duplicate across groups with a warning) |
| `--stats` | Print per-model/mesh byte counts, instancing expansion, node-animation skeletons, UV errors, and morph stats |
| `--order priority\|input` | `priority` (default) puts geometry and skeletons first, then small images and clips, then large images |
| `--no-node-animation` | Bake node-animated models at rest pose as static scenery |
| `--node <name>` or `--node '#<index>'` | After a `.glb`, keep that node addressable per placement, such as a door hinge or an empty camera mount ([selected model nodes](attachments-and-anchors.md#selected-model-nodes)) |
| `--compress bc` | Store BC7/BC5 copies of PNG textures with their mip chains ([block-compressed textures](#block-compressed-textures)) |
| `--texture-variant <image>=<file.ktx2>` | After a `.glb`, use a pre-encoded KTX2 file (BC7, BC5, ASTC, ETC2 or EAC RG11) as one image's variant |
| `--no-image-fallback` | Leave out images whose variants cover every use in every family of the pack: smaller, but only for devices with those families |
| `--inspect <file.bin>` | Print the TOC and verify every section's length and CRC-32 |

Models are named from `asset.extras.name`, `extras.name`, default scene `extras.name`, or the filename without `.glb` (names must be unique within a pack). Keep packs at or under 16 MiB (the packer warns above 16 MiB) and split larger games with `--group`. Always check stderr `warning:` lines: unsupported optional features warn instead of failing silently, while unsupported `extensionsRequired`, external/data URIs, Draco, or images other than PNG/JPEG/WebP and KTX2/Basis fail with exit code `1`. A KTX2/Basis texture (`KHR_texture_basisu`) is decoded and stored as a PNG.

### Block-compressed textures

A decoded image takes 4 bytes per texel in GPU memory, plus a third more for its mips. With `--compress bc` the packer stores a block-compressed copy of each PNG texture beside its image: BC7 for colour and data (1 byte per texel) and BC5 for normal maps (1 byte per texel, half of the RG8 a normal map otherwise takes). Every mip level is included, filtered as the engine would generate it. A device that samples BC formats uploads these copies as they are, and they stay compressed on the GPU. Other devices load the image.

```sh
npx zorzajs pack level.glb --out public/level.bin --compress bc --stats
```

Encoding takes about a second per 1024 × 1024 texture. Variants add to the pack: the `NormalTangentTest` sample is 1.6 MiB plain and 3.1 MiB with variants. `--no-image-fallback` then leaves out the images the variants replace (1.5 MiB). Use it only when every target device samples BC formats, such as desktop browsers. JPEG sources and images whose sides are not multiples of 4 keep their image only. To give them, or any image, a variant from your own encoder, pass a KTX2 file with `--texture-variant`:

```sh
npx zorzajs pack hero.glb --texture-variant hero_albedo=hero_albedo.bc7.ktx2 --out public/hero.bin
```

Phones sample ASTC and ETC2, not BC, so without a variant they decode each image to RGBA8. Give them ASTC (any footprint from 4 × 4 to 12 × 12) or ETC2 RGB8/RGBA8 and EAC RG11 variants the same way, as KTX2 files from your encoder: ASTC or ETC2 sRGB for colour, linear for data, EAC RG11 for a normal map. An ASTC normal map is refused for now, since its file does not say which channels hold X and Y. A device downloads every variant in a pack, so build one pack per family, each from the same `.glb`, and pick its URL from `engine.caps` ([one family per pack](../reference/pack-format.md#one-family-per-pack)):

```sh
npx zorzajs pack hero.glb --texture-variant hero_albedo=hero_albedo.astc6x6.ktx2 --texture-variant hero_orm=hero_orm.astc6x6.ktx2 \
  --texture-variant hero_normal=hero_normal.eac.ktx2 --out public/hero-astc.bin
```

### How special glTF features pack

Groups over 65,535 vertices split into `<mesh>/0`, `<mesh>/1`, ... sharing one quantization box so seams stay exact with `uint16` indices. `EXT_mesh_gpu_instancing` expands into model-space geometry parts (`<node>[k]`) up to `2²⁶` vertices (skinned instanced nodes are rejected). Non-skinned animated nodes become a synthesized skeleton named `nodes` (up to 256 joints, joint 0 = `(root)`) so you can animate and attach objects to moving wheels or doors like any character. Morph targets pack as one mesh per morphed node (`<model>#morph:<node>`) with `snorm16` deltas, widened culling bounds, and `sampled-f32` clip weight tracks. Point and line primitives (`POINTS`, `LINES`, `LINE_STRIP`, `LINE_LOOP`) pack as the model's point and line sets, read with `pack.lines(model)`. For material rules, see [glTF material handling](materials-and-textures.md#gltf-material-handling-in-npx-zorzajs-pack).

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
      ...(m.baseColorTexture !== undefined ? { baseColorTexture: m.baseColorTexture + base.texture } : {}),
      ...(m.normalTexture !== undefined ? { normalTexture: m.normalTexture + base.texture } : {}),
      ...(m.ormTexture !== undefined ? { ormTexture: m.ormTexture + base.texture } : {}),
      ...(m.emissiveTexture !== undefined ? { emissiveTexture: m.emissiveTexture + base.texture } : {}),
      ...(m.specular !== undefined ? {
        specular: {
          ...m.specular,
          ...(m.specular.texture !== undefined ? { texture: m.specular.texture + base.texture } : {}),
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
