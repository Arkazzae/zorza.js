# Prefabs API

Independent copies of a group and what is in it. The [scenes guide](../../guides/scenes-and-instances.md) shows them at work.

From 0.9.0, `createPrefab(node)` takes a snapshot of a group, or of one linked object, and `prefab.spawn(options?)` adds a copy of it. It needs `SceneOptions.groups`. The entry `zorzajs/prefabs` has it, so a game without prefabs downloads none of it.


```ts
import { createPrefab } from 'zorzajs/prefabs';

const room = scene.createGroup({ name: 'room' });
room.add(scene.add('door'), { name: 'door' });
room.add(scene.addLight({ kind: 'point', position: [0, 2, 0], range: 6 }), { name: 'lamp' });
const prefab = createPrefab(room);

const east = prefab.spawn({ position: [8, 0, 0] });
const door = east.find('door')!.object as Instance;
door.material = 'oak'; // only this copy
east.remove();
```

- A snapshot holds the group structure, names, tags, `data`, poses and visibility, and for each object: an instance's mesh, materials, tint, `castShadows`, `visibility`, `lightMask`, `user`, instance fields, UV transform and morph weights; a light's description; a camera's fields. The source may change or be removed afterwards.
- Copies share the scene's meshes, materials and textures. Nodes, instances, lights, cameras and `data` (copied with `structuredClone`) are each copy's own.
- A model of `scene.add` is copied as a model, with a skeleton, joints and clip clock of its own. A copy starts the clip that played, at its first frame, at the same speed and looping. With `setGraph`, it runs the same description, from its initial states, with the parameter values of the snapshot. Listeners (`on`) and IK, look-at and spring layers are not copied.
- Instances attached to an instance of the subtree (`parent`) come with it, joint attachments to the copy's own joints and each with its `onParentRemoved`.
- `spawn` options (`PrefabSpawnOptions`, below) are `parent`, `position`, `rotation`, `scale`, `visible`, `name`, `id` and `data` of the copy's root. Those left out are as the source was. A prefab of one object gives it a root group of its own.
- A `PrefabCopy` has `root`, `alive`, `node(id)` (the copy of the node that had that id in the source), `find(name)` and `remove()`. Every copy gets new ids. `remove()` takes its nodes, instances, lights and attached instances out, also the attached ones with `onParentRemoved: 'detach'`, and forgets their tags.
- Spawning is for loading a level, not for a frame: it allocates. A copy that cannot be made whole, for example when the instance or light slots are full, leaves nothing and throws.
- `createPrefab` refuses a node of a packed scene's hierarchy (`model.node`) and a light that casts shadows, because shadow views are made with the scene. It refuses an instance that follows a body, has its own `jointOffset`, or has an attached instance that `scene.add` did not make. It also refuses `data` that `structuredClone` cannot copy.

<!-- members: zorzajs/prefabs PrefabSpawnOptions -->
| `PrefabSpawnOptions` field | When left out | Meaning |
| --- | --- | --- |
| `parent` | none | Group the copy's root hangs from |
| `position` | as the source | Position of the root |
| `rotation` | as the source | Rotation, as a group takes it |
| `scale` | as the source | Scale, as a group takes it |
| `visible` | as the source | Whether the copy shows |
| `name` | as the source | Name of the root |
| `id` | a new one | The root's id; the other nodes always get new ids |
| `data` | as the source | The root's data |
