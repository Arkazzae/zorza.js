# HTML in the scene

`zorzajs/css3d` stands your HTML elements in a 3D scene, so that a screen or a menu turns with the camera. Use [labels](../reference/api/camera-and-views.md#labels) for name tags. From 0.9.0, experimental.

```ts
import { createPanels } from 'zorzajs/css3d';

const panels = createPanels(scene);
const menu = document.createElement('div');
menu.className = 'menu';
const start = document.createElement('button');
start.textContent = 'Start';
menu.append(start);
panels.add(menu, { width: 240, height: 150, position: [0, 1.5, 0] });
```

The element is 2.4 by 1.5 metres at the default `unit` of 0.01. The engine moves it after each frame.

> [!NOTE]
> Scene geometry cannot cover an element. Keep panels in front of the scene, or draw a texture on a mesh.

## Put a sign on an object

Pass `follow` and an `offset` in the object's own space. The sign turns and scales with the object.

```ts
const crate = scene.add('crate');
panels.add(sign, { width: 120, height: 60, follow: crate, offset: [0, 1.2, 0] });
```

## Draw on one view of a split screen

Make one set per view, each with its own elements.

```ts
const left = createPanels(scene, { view: { list: views, index: 0 } });
const right = createPanels(scene, { view: { list: views, index: 1 } });
```

After a resize makes a new view list, call `left.setView` with it.

## Reference

- [`zorzajs/css3d`](../reference/api/css3d.md)
