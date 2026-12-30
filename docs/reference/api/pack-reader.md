# Pack Reader API

The pack reader opens a `.bin` pack made by `npx zorzajs pack` or `buildPack` and turns its models into scene content. It runs in a browser or Node and is TypeScript only.

```ts
import { fetchPackStream, placeModel } from 'zorzajs';

const pack = await fetchPackStream('level.bin');
const content = await pack.content(undefined, { compression: engine.caps });
const { meshes, textures, materials } = content;
const statics = placeModel(content, 'crate', [0, 2, 0]);
const scene = await engine.createScene({ meshes, textures, materials, statics });
pack.release();
```

Import it from `zorzajs` or from `zorzajs/asset`, which holds the reader alone. `chooseTextureVariant` and `reducedToSampled` come from `zorzajs/asset` only.

## Opening a pack

From 0.9.0 a pack whose directory asks for the same bytes many times over is refused as damaged. Models, meshes and clips may still share sections and names.

### `fetchPackStream(url, options?)`

```ts
fetchPackStream(url: string, options?: StreamPackOptions & { init?: RequestInit }): Promise<Pack>
```

Downloads a pack and opens it as a stream, so sections become usable while the rest arrives. `init` is passed to `fetch`. When the response has no `body`, it reads the whole response and opens it with `openPack`. An HTTP status outside 200 to 299 throws `PackError` with `pack: GET <url> failed with HTTP <status>`.

### `fetchPack(url, options?)` from `zorzajs/fetch-pack`

> Experimental.

```ts
import { fetchPack } from 'zorzajs/fetch-pack';

const pack = await fetchPack('level.bin', { onProgress: (loaded, total) => console.log(loaded / total) });
await pack.done;
```

`fetchPack` is `fetchPackStream` with the download, the checksums and the decompression in a module worker. Sections are moved to the page, not copied. `onSection`, `onProgress`, `verify`, `init.signal`, `done` and the errors are the same. Use it for packs that arrive while the game runs.

One worker serves all packs and is stopped two seconds after its last one. The TOC still reaches the page as an object, and `content()` runs on the page.

A page that cannot start the worker reads on the calling thread and writes one console warning. A strict CSP, a sandboxed iframe or a bundler that does not emit the worker's file (esbuild) causes this. Node reads on the calling thread without a warning.

| Option | Meaning |
| --- | --- |
| `worker` | A module worker of the game's own that imports `zorzajs/fetch-pack/worker`; `fetchPack` never stops it. `false` reads on the calling thread. |

`FetchPackOptions` is `StreamPackOptions` with `init`, the options of the request (its `signal` gives the load up), and `worker`.

A worker of your own is one file with one import:

```ts
// pack-worker.ts
import 'zorzajs/fetch-pack/worker';
```

```ts
import { fetchPack } from 'zorzajs/fetch-pack';

const worker = new Worker(new URL('./pack-worker.ts', import.meta.url), { type: 'module' });
const pack = await fetchPack('level.bin', { worker });
```

Vite and webpack emit the file the URL names. esbuild leaves the URL as it stands: name `pack-worker.ts` as an entry point too, and write `./pack-worker.js` in the URL.

### `openPackStream(stream, options?)`

```ts
openPackStream(stream: ReadableStream<Uint8Array>, options?: StreamPackOptions): Promise<Pack>
```

Opens a pack from a sequential stream, such as `(await fetch(url)).body`. It resolves once the header and TOC are parsed. Sections become available in file order as their bytes arrive, and `pack.done` settles when the stream is consumed.

A stream that ends before the TOC is complete rejects the returned promise. A stream that ends later rejects `pack.done` and every section that had not arrived, with `PackError` (`pack: stream ended after <n> of <total> bytes; …`). Bytes past the end of the pack fail the same way. An error the stream itself raises rejects them with that error.

### `openPack(buffer, options?)`

```ts
openPack(buffer: ArrayBuffer | Uint8Array, options?: OpenPackOptions): Promise<Pack>
```

Opens a pack held in memory. Raw sections are views on `buffer`, with no copy. A buffer shorter than its TOC describes throws `PackError` naming it truncated; a longer one throws naming the trailing data.

### Open options

<!-- members: zorzajs StreamPackOptions -->
| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `verify` | `boolean` | `true` | Checks each section's CRC-32 and the index ranges of meshes and lines. The header and TOC are always checked. |
| `onSection` | `(index, bytes) => void` | none | Streams only. Called once per section after it arrived and was decoded. |
| `onProgress` | `(loaded, total) => void` | none | Streams only. Bytes received so far and the pack's length in bytes, known from the TOC. |

`OpenPackOptions` has `verify`. `StreamPackOptions` adds `onSection` and `onProgress`, and `fetchPackStream` also takes `init`, the options of its `fetch`. Sections arrive and are decoded in file order.

Decoding gives a visible page its thread back: once sections have decoded for 8 ms, the next one waits for a task of its own. One section decodes at a time. A hidden tab, a worker and Node never wait.

## Placing models

### Authored scenes

For an interactive scene, pack with `npx zorzajs pack door.glb --scene 1 --authored --extra tag --out door.bin`. Scene indices start at zero. The same options work with [loadGlb and buildPack](packer.md#packinput). The default bake skips this metadata.

```ts
import { addAuthoredModel, authoredCameras, fetchPackStream } from 'zorzajs';

const pack = await fetchPackStream('door.bin');
const content = await pack.content(['door']);
const { meshes, materials, textures } = content;
const source = content.models.get('door')!.authored!;
const views = authoredCameras(source);
const camera = engine.createCamera(views[0]);
const scene = await engine.createScene({ meshes, materials, textures }, { maxLights: 8 });
const door = addAuthoredModel(scene, content, 'door');
const hinge = source.nodes.find(n => n.extras?.tag === 'entry-door');
if (hinge) door.setVisible(hinge.source, true);
```

`authoredCameras(source)` gives one set of camera options per node with a camera, in traversal order. Each has a `node` source index. With no cameras the result is empty. The pose includes parent transforms and roll. The viewport determines aspect. Perspective uses an infinite far plane. Orthographic height uses twice the absolute vertical magnification and a zero near plane becomes a small positive distance. Original values remain in `source.cameras`.

`addAuthoredModel(scene, content, name, options?)` places the baked meshes once and adds one light per referring node. Allow space for hidden lights too. Point and spot lights without a range use `options.defaultRange` (100 scene units by default). Points and lines remain separate in `pack.lines()` and do not follow these visibility flags.

From 0.9.0 `model` is the model name, `sources()` lists the source indices and `localVisible(index)` returns the local flag. `movement(index)` returns where groups have moved the node, as translation, scale and rotation quaternion; `zorzajs/snapshot` saves it. This helper restores the initial pose. Use the existing animation API for joint motion.

Import `addAuthoredModel` and the `AuthoredModel` type from `zorzajs`. The reader entry `zorzajs/asset` can inspect the scene and return camera options without depending on engine types.

The returned `AuthoredModel` addresses nodes by source index, so names may repeat. `setVisible(index, value)` sets the local flag. `isVisible(index)` includes all ancestors. A hidden branch stays out of rendering and picking. To enable picking, set `pick` on each eligible static mesh without morph targets before creating the scene.

`instances(index)` returns the node's live mesh chunks. `light(index)` returns its light or `undefined`. `node(index)` returns the node with its subtree as one thing a [group](scene.md#groups-and-tags) can carry. Call `remove()` to release this placement. Multiple placements keep independent visibility.

### `placeModel(content, model, position, rotation?, scale?)`

```ts
placeModel(content: PackContent, model: string, position: ArrayLike<number>,
  rotation?: ArrayLike<number>, scale?: number | ArrayLike<number>): StaticInstanceDesc[]
```

Returns one static placement for each static mesh of `model`, ready for `SceneContent.statics`. It skips skinned meshes; spawn those yourself.

- `position`: world x, y, z in metres.
- `rotation`: unit quaternion `[x, y, z, w]`, default `[0, 0, 0, 1]`.
- `scale`: one number, or three for a scale per axis; a negative value mirrors. Default `1`.

A `model` that is not in `content` throws `PackError` (`pack: model '<name>' is not in this content`).

A model with a mesh packed with [`sharedGeometry`](packer.md#shared-geometry) throws `PackError`. Use `placeSharedModel` for it.

### `placeSharedModel(content, model, position, rotation?, scale?)`

From 0.9.0. It takes the arguments of `placeModel` and returns the same placements, and one per copy for a mesh the pack keeps once, each with its `source` node and instance. It works on content that a worker sent. A `scale` per axis throws `PackError` when a copy is turned away from the axes, because it would shear.

### `packLevel(pack, placements, options?)`

```ts
packLevel(pack: Pack, placements: readonly PackPlacement[], options?: PackContentOptions): Promise<PackLevel>
```

Builds one level of a streamed region from `placements`, each `{ model, position, rotation?, scale? }` with the units of `placeModel`. It loads the models as `content()` does, places their static meshes, copies of shared geometry included, and gives each texture a sharing key. It skips skinned meshes. A `placements` that is not an array throws `PackError`. See [World streaming](streaming.md) for where the result goes.

<!-- members: zorzajs PackLevel -->
| `PackLevel` field | Meaning |
| --- | --- |
| `textures`, `materials`, `meshes` | The content of the placed models, with indices into these lists. |
| `statics` | The static placements, with `mesh` indexing `meshes`. |
| `textureKeys` | Per texture, a key. Two textures with the same key are the same texture, so streamed regions share one GPU texture. |
| `textureBytes` | Per texture, its estimated GPU bytes at full size. |

`textureBytes` counts the compressed levels loaded, or else the image as RGBA8 (R and G only for a normal map) with its mip chain. It is `0` when the pack records no size for the image.

### `joinLevels(levels)`

```ts
joinLevels(levels: readonly StreamLevelContent[]): StreamLevelContent
```

From 0.9.0. It joins `packLevel` results into one for a scene made at once. Textures with the same sharing key become one texture, so packs that [share a library](packer.md#shared-libraries) put each image on the GPU once. Meshes, materials and statics follow one another with their indices moved. A level loaded by streaming needs no join: the stream target shares by the same keys.

```ts
const library = await openPack(await (await fetch('common.bin')).arrayBuffer());
const levels = await Promise.all(packs.map((pack) => packLevel(pack, [{ model: 'zone', position: [0, 0, 0] }], { library })));
const { textureKeys, textureBytes, ...content } = joinLevels(levels);
const scene = await engine.createScene(content);
```

## Textures and clips

### `chooseTextureVariant(texture, use, compression)`

```ts
chooseTextureVariant(texture: TocTexture, use: TextureUse, compression: TextureCompression): TocTextureVariant | null
```

Returns the block-compressed variant of `texture` that serves `use` on a device with `compression`, or `null` when none does. `use` is `'srgb'`, `'linear'` or `'normal'`. Families are tried in the order `bc`, `astc`, `etc2`.

### `reducedToSampled(reduced)`

```ts
reducedToSampled(reduced: ReducedClipData): ClipData
```

Turns a `reduced-q16` clip into sampled float tracks, one linear or step track per channel.

### `PackError`

```ts
class PackError extends Error
```

Thrown for a corrupt, truncated or unsupported pack, a failed checksum, and a name or index the pack does not have.

## `Pack`

<!-- members: zorzajs Pack -->
| Member | Type | Meaning |
| --- | --- | --- |
| `toc` | `PackToc` | The parsed table of contents: `models`, `meshes`, `materials`, `textures`, `skeletons`, `clips`, `sections`. |
| `header` | `PackHeader` | The parsed header. |
| `byteLength` | `number` | The pack's length in bytes. |
| `verify` | `boolean` | Whether section CRCs and index ranges are checked when content is read. |
| `done` | `Promise<void>` | Settles when the whole pack has been received, at once for `openPack`; rejects on truncation or corruption. |
| `content(modelNames?, options?)` | `Promise<PackContent>` | The named models, or all of them, as scene content. See [Content](#content). |
| `mesh(ref)` | `Promise<MeshDesc>` | One mesh by index or name. Its submesh materials are pack material indices. |
| `lines(model)` | `Promise<PackLines[]>` | A model's points and lines, by name or index, as a scene draws and picks them. |
| `skeleton(index)` | `Promise<SkeletonData>` | A skeleton's joint table, rest pose and inverse bind matrices. |
| `clip(index)` | `Promise<ClipData>` | A clip as sampled tracks; a `reduced-q16` clip is dequantized. |
| `reducedClip(index)` | `Promise<ReducedClipData>` | A `reduced-q16` clip as stored. Another encoding throws `PackError`. |
| `modelIndex(name)` | `number` | A model's index. An unknown name throws `PackError`. |
| `meshIndex(name)` | `number` | A mesh's index. An unknown name throws `PackError`. |
| `section(index)` | `Promise<Uint8Array>` | The decoded, CRC-checked bytes of one section. An index out of range rejects with `PackError`. |
| `textureLevels(variant)` | `Promise<Uint8Array[]>` | The blocks of each mip level of a texture variant, largest first. |
| `volume(name)` | `Promise<PackedVolumeDensity>` | Experimental. A density grid as `{ size, density }` for a scene's volumes. An unknown name throws `PackError`. |
| `release(indices?)` | `void` | Streams only. Drops the decoded sections listed, or all of them. |

A `lines` entry is `{ name, kind, positions, colors, indices }`. Positions are model-space x, y, z, and `colors` is linear RGBA or `null`. With `verify`, an index past the vertex count throws `PackError`.

A `ClipData` names what its texture-transform channels move in `targets`, a `ClipTarget[]`. Each target has a model-local `material`, a `slot`, and the file's transform as `rest`. Its `skeleton` is −1 when the clip moves no node.

### Releasing sections

A stream keeps every decoded section until you release it. Call `pack.release()` once the scene holds what you loaded, so the bytes can be garbage-collected. Both pending and future `section(i)` reads of a released index reject with `PackError` (`pack: section '<name>' was released`). Other sections continue loading. On a pack from `openPack`, `release` does nothing.

## Content

```ts
pack.content(modelNames?: readonly string[], options?: PackContentOptions): Promise<PackContent>
```

Builds meshes, textures and materials for the named models, or all of them. Indices in the result point into its own lists. An unknown model name throws `PackError`.

<!-- members: zorzajs PackContentOptions -->
| `PackContentOptions` field | Default | Meaning |
| --- | --- | --- |
| `compression` | none | The families the device samples, `{ bc, astc, etc2 }`: pass `engine.caps`. A texture with a variant in one loads its levels as `TextureDesc.compressed`. |
| `editable` | none | TOC texture names or indices to load as images whatever `compression` offers, for writing in scene edits. |
| `library` | none | The opened library of a pack that left textures there ([shared libraries](packer.md#shared-libraries)). |

With `compression`, a texture uses the first family the device samples, in the order `bc`, `astc`, `etc2`. Other textures load their image. A texture packed without an image, on a device that samples none of its families, throws `PackError` naming the families it needs.

An `editable` texture loads as RGBA8 with a mip chain the engine makes. It throws `PackError` when the name or index is unknown, when two textures share the name, when the texture was packed without its image, and when it is used only as a normal map. Set `editable: true` on its description before you add it to a scene that writes to it.

<!-- members: zorzajs PackContent -->
| `PackContent` field | Meaning |
| --- | --- |
| `meshes`, `textures`, `materials` | The scene content. |
| `models` | A `Map` by model name of `{ meshes, skeleton, clips, materials }`. |
| `textureSources` | Per texture, the `toc.textures` index it came from. |
| `warnings` | Material features `MaterialDesc` cannot express, and what was done instead. |

In a `models` entry, `meshes` and `materials` map the model's own indices to indices into the content. A material no mesh draws with is −1. One image used both as colour and as data gives two textures, so two entries in `textureSources`. Texture slots that a loaded clip's texture-transform tracks move are listed in that material's `MaterialDesc.animatedUv`.

## How it works

A `textureKeys` entry is built from the image's content hash, its use, its colour space, whether it is mipmapped, and the block format of the variant loaded or the image's type. Equal keys mean the same texture in any pack and any region. [World streaming](streaming.md) shows how a target shares one GPU texture by key.
