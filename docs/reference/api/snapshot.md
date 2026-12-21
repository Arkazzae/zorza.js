# Scene snapshots

`zorzajs/snapshot` saves a scene as versioned JSON and makes it again in a new scene. From 0.9.0. A snapshot holds what you changed at run time. It names your assets and never embeds them.

```ts
import { restoreScene, saveScene, snapshotToJson } from 'zorzajs/snapshot';

const text = snapshotToJson(saveScene(scene, { assets: { level: packBytes }, cameras: { main: camera } }));
const restored = await restoreScene(engine, text, {
  resolve: () => ({ content, assets: { level: packBytes } }),
});
```

## `saveScene(scene, options?)`

`saveScene(scene: Scene, options?: SaveOptions): SceneSnapshot` reads the scene into plain records. It allocates, so call it outside the frame loop. One scene gives the same text on every call.

It throws `EngineError` when the scene is destroyed or was created with `SceneOptions.editable`. It also throws when a group holds a camera or a packed node that the options do not name.

<!-- members: zorzajs/snapshot SaveOptions -->
| Option | Meaning |
| --- | --- |
| `assets` | The assets of the content by name: bytes, or a hash from `hashAsset` |
| `cameras` | The cameras to keep, by name |
| `placements` | The `addAuthoredModel` placements to keep, by an id of your choice |
| `post` | `engine.post`, to keep the post-processing settings |
| `variants` | Names the material choice of an object, in place of its materials |
| `onOmitted` | Called once for each thing of the scene that the snapshot leaves out |

Without `placements`, the instances of a placement are saved as plain instances.

## `restoreScene(engine, snapshot, options)`

`restoreScene(engine: Engine, snapshot: SceneSnapshot | string, options: RestoreOptions): Promise<RestoredScene>` checks the snapshot, calls `resolve`, compares the hashes and creates a scene. Call it at load time.

It throws `EngineError` with the path in the snapshot, such as `snapshot.nodes[3].parent`. It does so for malformed input, a newer version, a missing or changed asset and a name the content lacks. The new scene is destroyed then, and `engine.post` is put back. A camera you passed in may already be written. Saved post settings are written to `engine.post` before the scene is created, so they stay for every scene of the engine.

<!-- members: zorzajs/snapshot RestoreOptions -->
| Option | Required | Meaning |
| --- | --- | --- |
| `resolve` | yes | Loads the assets the snapshot names and returns a `ResolvedAssets` |
| `cameras` | no | Cameras to write into, by name; a missing one is created |
| `variants` | no | Selects a saved material choice |
| `migrations` | no | Converts snapshots of an older version |

`resolve` returns these:

<!-- members: zorzajs/snapshot ResolvedAssets -->
| Member | Required | Meaning |
| --- | --- | --- |
| `content` | yes | What `createScene` takes |
| `options` | no | The `createScene` options the saved scene was made with, such as fog, hooks and the environment |
| `pack` | no | The pack content that placements are placed from |
| `assets` | no | The bytes or hash of each asset the snapshot names |

`options` must repeat what the first scene had. The snapshot adds `groups` and raises `maxLights` when it needs them.

<!-- members: zorzajs/snapshot RestoredScene -->
| Member | Meaning |
| --- | --- |
| `scene` | The new scene |
| `cameras` | The cameras by name |
| `instances` | Instances by their id in the snapshot |
| `nodes` | Groups and linked objects by id |
| `placements` | Placements by the id you gave them |
| `blocks` | The `addMany` blocks, in the saved order |
| `missing` | `{ id, variant }` for each choice that could not be selected; those objects keep the authored materials |

## `hashAsset(bytes)`

`hashAsset(bytes: Uint8Array | ArrayBuffer): string` returns `'sha256:'` and 64 hex digits, the SHA-256 (FIPS 180-4) of the bytes. A hash that differs from the saved one is refused, and the message names the asset and both hashes.

The hash covers the bytes you pass and nothing else. Pass the bytes that the content was made from.

## `parseSnapshot` and `snapshotToJson`

`parseSnapshot(input: object | string, migrations?: SnapshotMigrations): SceneSnapshot` checks a snapshot and returns a copy with sorted keys. `snapshotToJson(snapshot: SceneSnapshot): string` writes it as JSON, the same bytes for the same snapshot.

Both refuse the following and name the path:

- getters, class instances, functions and the keys `__proto__`, `constructor` and `prototype`;
- a number that is not finite or does not fit in float32;
- text over 64 MiB, a string over 65,536 characters, a list over 1,000,000 items or `data` nested over 32 deep;
- a repeated id, a missing parent, a child listed before its parent or parents that form a cycle.

`SNAPSHOT_FORMAT` is `'zorzajs-scene'` and `SNAPSHOT_VERSION` is `1`. A newer version is refused. For an older one, `migrations[version]` receives the object and returns it with a later `version`.

## What a snapshot holds

Groups and their tree, ids, names, `data` and tags. Mesh and model instances with their pose, visibility, tint, material of each submesh, UV transform, user values, instance fields, shadow casting, visibility mask and light mask. `addMany` blocks. Lights, the cameras you name and packed placements. Live material values and hook parameters, screen pass parameters, exposure, environment intensity, clear colour, layer intensities, fog, ambient light and, on request, the post settings.

Numbers come back equal within float32.

## What a snapshot cannot hold

`onOmitted` reports these:

- `follow()` bindings;
- joint attachments, and other attachments that are not `instance.parent`;
- event listeners;
- a playing animation. State graphs and animation parameters are not saved either, and give no report.

These are left out without a report:

- geometry, textures, code and GPU resources, which come from your assets and options;
- morph weights and joint offsets;
- particles and emitters, lines, volumes, the irradiance grid, water, atmosphere, labels and guides;
- streaming state, views and render targets;
- texture transforms of materials and `lightCulling`;
- edits of an editable scene, which is refused.

A snapshot covers the whole scene. It cannot save one subtree.

A model instance keeps its own part materials, so the snapshot holds none for it.

## Ids and tags

A group or linked object keeps its `SceneNode.id`. Another instance gets an id such as `obj-1`, which stays while the object lives and after a restore. It gets the node id if you add it to a group later.

`findByTag` finds the same objects after a restore. The order of its results may differ.

## Material choices

`variants` is `{ of(object): string | null; select(object, variant): boolean }`. `of` returns the name of the object's current choice, or `null` to save its materials. `select` applies a saved name and returns `false` when it does not exist.

## Relation to glTF export

A `SnapshotNode` names `id`, `name`, `parent`, `position`, `rotation`, `scale`, `visible`, `mesh`, `materials`, `tint`, `camera` and `light` as a node of `exportGltf` does in [the exchange reference](exchange.md). Meshes, materials and cameras are names here, and indices there. A `scale` of one number stands for three.
