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
| `root` | A group, or one object, to save with everything below it |
| `assets` | The assets of the content by name: bytes, or a hash from `hashAsset` |
| `cameras` | The cameras to keep, by name |
| `placements` | The `addAuthoredModel` placements to keep, by an id of your choice |
| `post` | `engine.post`, to keep the post-processing settings |
| `variants` | Names your own material choice of an object, in place of its materials |
| `onOmitted` | Called once for each kind of thing that the snapshot leaves out |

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
| `root` | The root of a subtree snapshot |
| `placements` | Placements by the id you gave them |
| `blocks` | The `addMany` blocks, in the saved order |
| `missing` | `{ id, variant }` for each choice that could not be selected; those objects keep the authored materials |

## Save a subtree

`saveScene(scene, { root })` saves one group or one object and what hangs below it. From 0.9.0. The root keeps its pose in its parent's space, and the parent is not saved.

A subtree holds its objects, their tags, their lights and the named cameras inside it. It holds the live values of the materials its objects use. It holds no scene settings, post settings, screen passes or `addMany` blocks. `assets` are the ones you pass, so pass those the subtree needs.

A packed placement is saved whole when the subtree holds one of its packed nodes. Name it in `placements`.

A light, a camera or a packed node cannot be the root. Save the group that holds it.

## `addSubtree(engine, scene, snapshot, options?)`

`addSubtree(engine: Engine, scene: Scene, snapshot: SceneSnapshot | string, options?: AddSubtreeOptions): AddedSubtree` adds a copy of a saved subtree to a scene that runs. You can call it many times. It allocates, so call it outside the frame loop.

```ts
const room = saveScene(scene, { root: roomGroup });
const copy = addSubtree(engine, scene, room, { parent: annexGroup });
copy.remove();
```

A scene takes no new meshes or materials while it runs. So the scene must hold them already, or the call names what it lacks. It also refuses a light that casts shadows, because shadow views are made with the scene. On a refusal nothing of the copy stays. Failed copies also restore shared material values and hook parameters. Removing a successful copy leaves those shared values in place.

Each copy has ids of its own. A taken node id or light name gets a number, such as `room#2`. The maps of the result use the saved ids. Tags repeat, so `findByTag` finds each copy.

<!-- members: zorzajs/snapshot AddSubtreeOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `parent` | none | The node the copy goes under |
| `pack` | none | The pack content that placements are placed from |
| `cameras` | none | Cameras to write into, by name; a missing one is created |
| `variants` | none | Selects a saved material choice |
| `assets` | none | Bytes or hashes of the assets, to refuse a changed one |
| `materialValues` | `false` | Writes the saved material values, which every user of the material shares |
| `migrations` | none | Converts snapshots of an older version |

<!-- members: zorzajs/snapshot AddedSubtree -->
| Member | Meaning |
| --- | --- |
| `root` | The copy of the root |
| `instances` | Instances by their saved id |
| `nodes` | Groups and linked objects by saved id |
| `lights` | The lights added |
| `cameras` | The cameras by name |
| `placements` | The placements by saved id |
| `missing` | Choices that could not be selected |
| `remove` | Removes all of the copy, and the tags of its cameras |

A root that had no group node in the save comes back as a plain instance. Without `parent`, an object that was saved out of a group keeps its pose and loses the node's `name` and `data`.

`restoreScene` also reads a subtree. It creates a scene from the content and adds the subtree at its root. The content's own lights stay.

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

Groups and their tree, ids, names, `data` and tags. Mesh and model instances with their pose, visibility, tint, material of each submesh, UV transform and user values. Their instance fields, morph weights, shadow casting, visibility mask and light mask. Where a pack gives a model's nodes flags of their own (`PackInput.statics`), these three are kept for each part, in `parts` of its node. A snapshot without `parts`, as made before 0.9.0, restores too.

`addMany` blocks, lights, the cameras you name and packed placements. Live material values and hook parameters, screen pass parameters, and which passes of a `screen` list rest. Exposure, environment intensity, clear colour, layer intensities, light culling, fog, ambient light and, on request, the post settings.

A snapshot made before passes could rest, or of a scene where none rests, restores with every pass awake.

A packed node that a group has moved also saves that movement, `at`: translation, scale and rotation quaternion, from what the file baked. A restored node is then linked and moved as the saved one would be. Nodes no group has moved have no `at`, and neither does a node moved to scale 0.

Point and spot lights keep their `radius`, including an explicit zero. For older snapshots that omit it, an existing light keeps the radius supplied by the asset.

Numbers come back equal within float32.


The saved scene settings are `SnapshotSettings`: `exposure`, `envIntensity`, `clearColor`, `layers` (one intensity a layer), `fog`, `lightCulling` and `ambient`.

## What a snapshot cannot hold

`onOmitted` receives `{ what, count, ids }`, once for each of these that the scene has:

<!-- members: zorzajs/snapshot SnapshotOmission -->
| Member | Meaning |
| --- | --- |
| `what` | The kind, as in the list below |
| `count` | How many there are |
| `ids` | The objects concerned; empty for a kind that belongs to the scene |

- `follow`: `follow()` bindings;
- `joint attachment` and `attachment`: attachments other than a saved `instance.parent`, also one that leaves a subtree;
- `listeners`: event listeners;
- `animation`: a model's clip, state graph, parameters and layers;
- `placement node`: a packed node outside the subtree, of a placement the subtree saves; its copy is where the model puts it;
- `particles` (emitters), `lines` (line sets, guides among them), `volumes`, `water`, `irradiance grid` and `labels`;
- `particle forces`: forces set on `scene.particles.forces` that move something;
- `decals`: the live decals of [`zorzajs/decals`](decals.md);
- `background`: a background of [`zorzajs/background`](background.md);
- `reflection probes`: the live probes of [`zorzajs/reflection-probes`](reflection-probes.md);
- `first-person layer`: the layer of [`zorzajs/first-person`](first-person.md). Its instances are saved, with their `visibility`;
- `shaped light`: a light of [`zorzajs/lights`](lights.md), saved as a plain spot light without its size, profile or picture. `ids` holds its name, or its slot in `scene.lights`.

For the last five, call the function that made them again after a restore. A subtree reports the object kinds only.

These are left out without a report, because the engine cannot see them or cannot compare them with the content. Set up what you need again after a restore:

- shadow views moved and strengths set with [`zorzajs/shadow-slots`](shadow-slots.md): the lights are saved with the `castShadows` they were loaded with, or `false` where you have turned it off since on a light that was loaded with shadows and holds its views;
- geometry, textures, code and GPU resources, which come from your assets and options;
- world streaming, atmospheres (their volume is counted), and views with their clip planes, and render targets;
- what you attach to a scene or the engine: [outlines](editing.md), [occlusion culling](occlusion.md), [upscalers](upscale.md), [video textures](video.md) and the colour table of `engine.setColorLut`;
- [CSS3D panels](css3d.md) and [navigation](navigation.md), which belong to your own code;
- texels you wrote with [`zorzajs/texels`](texels.md);
- the net of a [cloth](cloth.md). Its object is saved as a plain instance, so remove the cloth before you save, or there are two after you make it again;
- [compute passes](compute.md) and their buffers: call `createCompute` again after a restore (their line sets are counted under `lines`);
- joints from `allocateJoints`, and animations you drive through `zorzajs/anim` yourself;
- texture transforms of materials that you changed;
- camera tags, after you remove a copy by its root node in place of `remove()`.

An editable scene is refused. A model instance keeps its own part materials, so the snapshot holds none for it.

## Ids and tags

A group or linked object keeps its `SceneNode.id`. Another instance gets an id such as `obj-1`, which stays while the object lives and after a restore. It gets the node id if you add it to a group later.

`findByTag` finds the same objects after a restore. The order of its results may differ.

## Material choices

A snapshot saves the variant that [`zorzajs/variants`](variants.md) selected and restores it, with no option to set. The restored content must come from `withVariants`. A name the model lacks is listed in `missing`, and the object keeps the default materials.

The `variants` option is for material choices of your own. It is `{ of(object): string | null; select(object, variant): boolean }`. `of` returns the name of the object's current choice, or `null` to save its materials. `select` applies a saved name and returns `false` when it does not exist. An option you pass replaces the built-in handling.

## Relation to glTF export

A `SnapshotNode` names `id`, `name`, `parent`, `position`, `rotation`, `scale`, `visible`, `mesh`, `materials`, `tint`, `camera` and `light` as a node of `exportGltf` does in [the exchange reference](exchange.md). Meshes, materials and cameras are names here, and indices there. A `scale` of one number stands for three. From 0.9.0 its `parts` holds `castShadows`, `visibility` and `lightMask` for each part of such a model.
