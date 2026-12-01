# Assets and packs

Convert prepared glTF binaries (`.glb`) into GPU-ready `.bin` packs ahead of time, stream them in the browser without HTTP range requests, and assemble scenes from one or more packs.

## Pipeline

```
art tools ──▶ prepared .glb ──tools/pack.ts──▶ .bin pack (ZRZ1) ──src/asset──▶ GPU
```

Prepare standard glTF 2.0 `.glb` files at final triangle counts, real-world scale (meters, `+Y` up), embedded PNG/JPEG/WebP textures, and MikkTSpace tangents if your normal maps require them.

`tools/pack.ts` quantizes vertex streams, generates missing tangents, optimizes index cache order, compresses sections with `deflate-raw`, and stores encoded image bytes directly (the browser decodes images).

## Packing (`tools/pack.ts`)

Single pack from one or more GLBs:

```sh
node tools/pack.ts level.glb props.glb --out public/level.bin --stats
node tools/pack.ts --inspect public/level.bin
```

Multiple priority-ordered packs with `--group`:

```sh
node tools/pack.ts --out-dir public/packs \
  --group room room.glb \
  --group characters hero.glb guide.glb \
  --group props crate.glb barrel.glb
```

| Flag | Purpose |
| --- | --- |
| `--out <file.bin>` | Write one pack from all inputs |
| `--out-dir <dir> --group <name> <glb...>` | Write `<dir>/<name>.bin` per group (shared images duplicate across groups with a warning) |
| `--stats` | Print per-model/mesh byte counts, instancing expansion, node animation skeletons, UV errors, and morph stats |
| `--order priority\|input` | `priority` *(default)* puts geometry & skeletons first, then small images & clips, then large images |
| `--no-node-animation` | Bake node-animated models at rest pose as static geometry |
| `--inspect <file.bin>` | Print TOC and verify every section's length and CRC-32 |

- **Model naming:** Taken from `asset.extras.name`, `extras.name`, default scene `extras.name`, or the filename without `.glb` (must be unique per pack).
- **Size warning:** Keep packs `≤ 16 MiB` (packer warns above 16 MiB); split larger games with `--group`.
- **Warnings:** Always read `warning:` stderr lines — ignored glTF features warn rather than failing silently. Unsupported `extensionsRequired`, external/data URIs, Draco, meshopt, KTX2/Basis, or non-PNG/JPEG/WebP images fail with exit code `1`.

### Special glTF features handled by the packer

- **> 65,535 vertices:** Splits automatically into `<mesh>/0`, `<mesh>/1`, ... sharing one quantization box so seams stay exact with `uint16` indices.
- **`EXT_mesh_gpu_instancing`:** Expands instances into model-space geometry parts (`<node>[k]`) at pack time (up to `2²⁶` vertices; skinned instanced nodes are rejected).
- **Node animation:** Non-skinned animated nodes convert automatically into a skeleton named `nodes` (up to 256 joints; joint 0 = `(root)`), so you can animate and attach objects to animated wheels or doors like any character. Disable with `--no-node-animation`.
- **Morph targets:** Packed as one mesh per morphed node (`<model>#morph:<node>` if multiple meshes) with `snorm16` deltas, widened culling bounds across clip/default weight ranges, and `sampled-f32` clip weight tracks.
- **Materials:** See [glTF material handling](materials-and-textures.md#gltf-material-handling-in-toolspackts).

## Loading in the browser

Both streaming and whole-buffer loading return the same `Pack` object and require **no HTTP Range requests** (the TOC sits at byte 32):

```ts
import { fetchPackStream, openPack, openPackStream } from 'zorzajs';

// Streamed (resolves as soon as header + TOC arrive):
const pack = await fetchPackStream(new URL('./level.bin', import.meta.url).href, {
  onProgress: (loaded, total) => updateBar(loaded / total),
});

// Or from an ArrayBuffer (zero-copy views on raw sections):
const whole = await openPack(await (await fetch(url)).arrayBuffer());

// Or from an existing ReadableStream:
const streamed = await openPackStream((await fetch(url)).body!);
```

- `verify` (default `true`) checks every section's CRC-32 and index bounds; corrupt or truncated packs throw `PackError`.
- In stream mode, call `pack.release()` after `createScene()` finishes uploading to free decoded CPU buffers.

## Building a scene from packs

```ts
import { fetchPackStream, placeModel } from 'zorzajs';

const pack = await fetchPackStream(new URL('./level.bin', import.meta.url).href);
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

- `placeModel(content, modelName, position, rotation?, scale?)` generates `StaticInstanceDesc[]` for every static-layout mesh in the model (skipping skinned meshes).
- Spawn dynamic or skinned meshes by index (`content.models.get('hero')!.meshes[0]`) or by name (`content.meshes.map(m => m.name)`).
- Load skeletons and clips separately via `pack.skeleton(index)` and `pack.clip(index)` / `pack.reducedClip(index)` ([Animation](animation.md)).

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

The packer widens skinned culling bounds to cover every clip played alone. If IK, look-at, springs, or layered blends move limbs outside that box, widen `boundsMin`/`boundsMax` before `createScene`:

```ts
const pad = (v: ArrayLike<number>, d: number): number[] => [v[0] + d, v[1] + d, v[2] + d];
const meshes = content.meshes.map((m) =>
  m.layout !== 'skinned'
    ? m
    : { ...m, boundsMin: pad(m.boundsMin ?? m.aabbMin, -0.5), boundsMax: pad(m.boundsMax ?? m.aabbMax, 0.5) },
);
```

## Pre-ship checklist

- Every pack is `≤ 16 MiB` and passes `node tools/pack.ts --inspect`.
- Packer and `PackContent.warnings` have been reviewed.
- No URL is fetched twice; URLs are built relative to `import.meta.url`.
- Verified under `node tools/serve.ts --mode opaque` ([Restrictive embeds](restrictive-embeds.md)).
