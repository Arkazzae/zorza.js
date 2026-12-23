# Elements in the scene

`zorzajs/css3d` places HTML elements in a 3D scene: a screen, a sign or a menu that turns and foreshortens with the camera. From 0.9.0.

> [!WARNING]
> `zorzajs/css3d` is experimental and may change in a later minor release.

**Scene geometry cannot cover an element.** The elements are in the page, drawn over the whole canvas. A character that walks in front of a screen is hidden behind it. For something the scene must cover, draw a texture on a mesh. For a name tag or a marker, use [labels](camera-and-views.md#labels), which stay flat and one size.

```ts
import { createPanels } from 'zorzajs/css3d';

const panels = createPanels(scene);
panels.add(menu, { width: 240, height: 150, position: [0, 1.5, 0] });
```

The engine writes each element's `transform` after every rendered frame. There is no call per frame. The guide is [HTML in the scene](../../guides/html-in-the-scene.md).

## `createPanels(scene, options?)`

`createPanels(scene: Scene, options?: PanelsOptions): Panels` creates the panels of one canvas view. A scene has one set per view, and can have labels beside them.

It throws `EngineError` in a worker or without a DOM, and on a destroyed scene. It throws for a second set on the same view and for a bad view. Without `container`, it throws when the canvas is not in a page.

<!-- members: zorzajs/css3d PanelsOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `container` | a box after the canvas | The positioned element that holds the panels, with its corner on the canvas's corner |
| `view` | — | The canvas view the panels belong to |

Without `view`, the panels cover the whole canvas, at whatever size the page shows it. With a view list, they follow its last canvas view, as labels do.

`view` takes one of two forms. `{ list, index }` names view `index` of a list from `engine.prepareViews`. `{ camera, rect }` names a camera and its rectangle in output pixels, as `CameraView.rect` does. A view that draws into a texture is refused.

| `Panels` member | Meaning |
| --- | --- |
| `add(element, options)` | Places an element and returns its `Panel` |
| `count` | Panels alive |
| `container` | The box that covers the view and clips to it |
| `setView(view)` | Moves the panels to another view, or back to the whole canvas with `null` |
| `fit()` | Measures the canvas again, after it moved in the page without changing size |
| `remove()` | Removes every panel and the box; safe to call twice |

## `panels.add(element, options)`

`add(element: HTMLElement, options: PanelOptions): Panel` moves `element` into the box and places it in the scene. Call it at load time. It throws `EngineError` for a bad option, a removed object or parent, and an element that already has a panel.

<!-- members: zorzajs/css3d PanelOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `width` | required | The element's width, CSS pixels, above 0 |
| `height` | required | The element's height, CSS pixels, above 0 |
| `unit` | `0.01` | World units per CSS pixel, above 0 |
| `position` | `[0, 0, 0]` | The centre in the world, or in the parent's frame; not with `follow` |
| `quaternion` | `[0, 0, 0, 1]` | The rotation in the world, in the parent's frame or in the object's |
| `follow` | — | An instance from `scene.add` or a group node |
| `offset` | `[0, 0, 0]` | The centre in the followed object's own space |
| `parent` | — | A panel of the same set whose frame this one stands in; not with `follow` |
| `enabled` | `true` | Whether the panel shows |

The front of a panel faces its +Z. The element gets its size, `position: absolute`, `transform-origin: 0 0`, `pointer-events: auto` and `backface-visibility: hidden`. The engine writes `transform` and `visibility`. Style the element through a class or its children.

## `Panel`

| Member | Meaning |
| --- | --- |
| `element` | The element |
| `position` | A `Float64Array(3)`: the centre, or the offset of a follower. Write it at any time |
| `quaternion` | A `Float64Array(4)`, x, y, z, w |
| `unit` | World units per CSS pixel |
| `width`, `height` | The size from `add`, CSS pixels; read-only |
| `follow`, `parent` | What the panel stands on, or `null` |
| `enabled` | `false` hides the panel and the panels nested in it |
| `visible` | Whether the element showed at the last frame |
| `removed` | Whether the panel was removed |
| `remove()` | Removes the element and the panels nested in it; safe to call twice |

### Following an object

A follower stands in the object's own space: it moves, turns and scales with it, per-axis scale included. A group node gives its world pose. A negative scale moves the panel to the mirrored place, and the front still faces the object's +Z with the content not mirrored.

### When an element is hidden

A hidden element has `visibility: hidden`, so it takes neither the pointer nor keyboard focus. A descendant styled `visibility: visible` overrides that.

| Cause | Result |
| --- | --- |
| The followed instance or group is not visible | Hidden until it shows again; nested panels too |
| The followed object was removed | The panel and its nested panels are removed |
| The whole element is behind the camera | Hidden |
| The camera sees its back | Hidden |
| Another scene was drawn into the canvas | All panels of the set are hidden |
| Its view list was released | All panels of the set are hidden |

A panel partly behind the camera shows the part in front. A camera's visibility mask does not hide panels. `engine.destroy()`, `scene.destroy()` and `panels.remove()` take every element out of the page. A scene snapshot does not hold panels.

## Keyboard and pointer

Elements take the Tab order of the `add` calls. The browser tests the pointer against the turned outline, to about a CSS pixel on screen. Around the elements the pointer reaches the canvas.

## Cost

A frame in which no camera and no panel moved writes no style and allocates nothing. A panel that moves on screen gets one `matrix3d` string, which allocates. A camera that moves does that for every visible panel.

## Limits

- One element stands in one place. A split screen needs a set and its own elements per view.
- Give each view with panels its own camera when you use `{ camera, rect }`.
- A steeply foreshortened element aliases: the browser does not filter it as the engine filters a texture.
- CSS `zoom` and `transform` on an ancestor of the canvas are not supported. Browser page zoom is.
- With a transparent canvas and a `container` before it, the canvas covers an element wherever it drew, behind the element too. Set `pointer-events: none` on the canvas.
