# Saving a scene

A snapshot is a versioned JSON record of a scene as you edited it. Use it to save a level a player changed, and to open it again. From 0.9.0.

```ts
import { restoreScene, saveScene, snapshotToJson } from 'zorzajs/snapshot';

const assets = { level: packBytes };
const text = snapshotToJson(saveScene(scene, { assets, cameras: { main: camera } }));
localStorage.setItem('save', text);

const { scene: next, cameras } = await restoreScene(engine, localStorage.getItem('save')!, {
  resolve: () => ({ content, assets }),
});
engine.frame(next, cameras.main, performance.now());
```

## Give your objects ids

A node keeps the id you give it, so you can find it after a restore. Add the object to a group and name it there.

```ts
const room = scene.createGroup({ id: 'room' });
room.add(scene.add('door'), { id: 'door' });
// after restoreScene
const door = restored.instances.get('door');
```

## Keep packed placements

Pass each placement with an id, so its hidden nodes and lamps come back.

```ts
import { addAuthoredModel } from 'zorzajs';

const house = addAuthoredModel(scene, content, 'house');
const saved = saveScene(scene, { assets, placements: { house } });
```

`resolve` must then return `pack`, the pack content to place from.

## Load the same options

`resolve` returns the `createScene` options the scene was made with, such as fog, hooks and the environment. The snapshot keeps their live values, not the code.

```ts
resolve: () => ({ content, options: { fog: { density: 0.01 }, hooks }, assets }),
```

## Find out what was left out

`onOmitted` tells you about bindings, attachments, listeners, animation, particles, lines and volumes. Set them up again after the restore.

```ts
saveScene(scene, { onOmitted: ({ what, count }) => console.warn(`${count} × ${what} not saved`) });
```

## Put a saved room back

`root` saves one group with what it holds, and `addSubtree` adds it to the scene that runs. The scene must have the meshes and materials already.

```ts
import { addSubtree, saveScene } from 'zorzajs/snapshot';

const saved = saveScene(scene, { root: room });
const annex = scene.createGroup({ id: 'annex' });
const copy = addSubtree(engine, scene, saved, { parent: annex });
copy.remove();
```

A lamp that casts shadows cannot be added this way.

## Changed assets

A restore refuses an asset whose bytes changed and names it. Keep the file that the save was made with, or convert the save with `migrations` and new hashes.

The [snapshot reference](../reference/api/snapshot.md) lists every option and everything a snapshot cannot hold.
