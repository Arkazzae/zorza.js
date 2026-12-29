# Visual editor scope

Experiment for the 0.9.0 plan row [Visual editor scope](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can select, transform, undo, redo, save and reload be built from the public entries alone, in one page? What does a game still have to write itself, and what would a full editor need that the engine does not give?

## Set-up

Base commit `bc1f65d2`. The code is [examples/editor-experiment/](../../../examples/editor-experiment/main.ts), with nothing in `src/` or in the package exports. A test refuses an import of a module that is no package entry.

| File | Contents |
| --- | --- |
| `history.ts` | Undo and redo over plain data |
| `editor.ts` | The level's items, the selection, the commands and the document. No DOM |
| `level.ts` | The example's assets |
| `main.ts` | Canvas, buttons, keys, an outliner, a small inspector and the checks |

It uses `zorzajs`, `zorzajs/editing` (gizmo and outline), `zorzajs/snapshot` and `rayFromCss` of `zorzajs/input`.

Chrome 158 on Linux 6.18, RTX 4070 SUPER, inside a headless gamescope session. Pointer events were synthetic.

```
node --test test/examples/editor-experiment.test.ts
node tools/build.ts && node tools/shot.ts --page examples/editor-experiment/index.html --url-params "backend=webgpu&check=1"
```

`backend=webgl2` takes the other backend.

## Results

All 10 checks of the page passed on WebGPU and on WebGL 2, and the 11 tests on the fake WebGPU device.

| Case | Result |
| --- | --- |
| A gizmo drag of one metre with pointer events | Moved 1 m within 0.02 m, one undo step |
| Undo and redo of the drag | Same pixels as before and after |
| Delete all, undo | Same pixels as the empty level, then as before the delete |
| Save, delete all, reload | Same pixels, and saving again gives the same text |
| Four undo steps after the reload | Back to the empty level, to the pixel; redo returns |
| GPU errors and pipelines compiled in a frame | None |

A level of 303 items, times on the CPU, preliminary (other work ran on the machine):

| Operation | WebGPU | WebGL 2 |
| --- | ---: | ---: |
| Save to text | 7.2 ms | 4.3 ms |
| Delete all items, one step | 23.6 ms | 18.7 ms |
| Undo of that | 4.9 ms | 6.0 ms |
| Load the document | 9.5 ms | 21.1 ms |

The document is 78 KB. The history of 303 additions and one delete is 316 KB, about 500 B a snapshot.

## What made it work

- **Ids, not references.** A command names its item by the node id, which a snapshot keeps. So history survives a delete, a reload and a new session, and it can be written to a file.
- **One node an item.** Deleting saves the item with `saveScene(scene, { root })` and undo adds it with `addSubtree`. The editor has no code of its own to rebuild an object.
- **Snapshots** hold what the editor changes: poses, visibility, tints, materials of each submesh and lamps.

## What the engine does not give

| Gap | Effect on an editor |
| --- | --- |
| `addSubtree` refuses a light that casts shadows | Deleting one could not be undone, so the example makes none |
| `createOutline` and `createGizmo` belong to one scene | Both are made again after a load |
| `restoreScene` takes the options of the caller | A scene without `lines: true` has no gizmo after a load; it is easy to forget |
| The gizmo moves one object | Moving a selection of several needs a pivot group of the editor's own |
| Lights and cameras cannot be picked | Each needs a marker mesh, as the lamps here have |
| `Instance.material` reads the first submesh only | Undo of a material change on a model with several is wrong unless it saves the whole item |
| A snapshot omits particles, volumes, water, lines and animation state | An editor for those needs its own record beside the document |
| Meshes and materials cannot be added to a running scene without `editable`, which a snapshot refuses | New assets mean a new scene |

Not tried: real mouse and touch input, a level with packed placements or models, an asset browser and large levels.

## Cost

The model and the history are about 370 lines and the page about 290. No current page downloads any of it.

A full editor would add asset import and browsing, multi-selection transforms, property panels for every material and light, and a project file. That is a product of its own, larger than any one engine feature. It would also change [decision 9](../../architecture/decisions.md).

## Decision (proposal to the owner)

**Do not adopt a visual editor, and keep decision 9.** The pieces an in-game or a project-specific editor needs are public and hold up: this one is a few hundred lines. Keep the example as the recipe.

**Adopt later, if a game builds such an editor:** shadow-casting lights in `addSubtree`, a gizmo over several objects and a getter for each submesh's material. Each is a small change to an entry that exists.
