# UI

`zorzajs/ui` holds menus, layout and localisation for a game's own interface. The guide is [Menus](../../guides/menus.md).

```ts
import { createLayout, createLocale, createMenu } from 'zorzajs/ui';
```

## `createLocale(options)`

Creates a text lookup over your catalogues. It copies them and throws an `EngineError` for a tag that is not BCP 47, a bad entry or a locale without a catalogue.

| Option | Meaning |
| --- | --- |
| `catalogues` | Keys to strings or plural forms, by tag. Plural forms need `other`. |
| `locale` | The starting tag. |
| `fallback` | The catalogue read for a key the current one lacks. No default. |
| `onMissing(key, locale)` | Called once per missing key. Defaults to `console.warn`. |

| Member | Meaning |
| --- | --- |
| `t(key, values?)` | The text, with `{name}` filled from `values`. Plural forms need a numeric `count` and follow `Intl.PluralRules`. A missing key returns the key. |
| `locale` | The current tag. |
| `locales` | The tags that have catalogues. |
| `set(tag)` | Switches the locale and calls subscribers. |
| `subscribe(fn)` | Calls `fn(tag)` after each change. Returns the function that removes it. |

## Layout

| Export | Meaning |
| --- | --- |
| `layoutNode(options)` | Makes one node. |
| `layoutRow(options, children)` | Makes a node that places children left to right. |
| `layoutColumn(options, children)` | Makes a node that places children top to bottom. |
| `spriteNode(sprite, options?)` | A leaf the size of the sprite. The layout writes its position and size. |
| `textNode(text, options?)` | A leaf sized by `text.measure()`. Pass the label's `anchorX` and `anchorY` if it has any. `textAlign` places it in a wider box. |
| `computeLayout(root, area, placement?)` | Writes each node's `box`. It draws nothing. |
| `applyLayout(root)` | Calls each node's `place` and moves its `group`. |
| `createLayout(root, options)` | Checks the tree and returns a `Layout` aligned in `width` by `height` UI units. |

`LayoutOptions` also takes `alignX` and `alignY` (`LayoutPlacement`, default `'start'`), where the root sits in the `width` by `height` area.

Node options are `direction`, `children`, `padding`, `gap`, `align` (`start`, `center`, `end`, `stretch`), `justify`, `width`, `height`, `minWidth`, `hidden`, `measure`, `place` and `group`. Sizes are finite UI units of 0 or more.

| `Layout` member | Meaning |
| --- | --- |
| `root` | The tree. |
| `resize(width, height)` | Sets the area. The same size changes nothing. |
| `setText(node, text)` | Changes a `textNode`'s text. |
| `setHidden(node, hidden)` | Hides or shows a node and its descendants. A hidden node takes no space. |
| `invalidate()` | Marks the layout stale after you edit node options. |
| `update()` | Computes and applies if stale. Returns whether it did. |

## `createMenu(options)`

Creates a closed menu. It throws an `EngineError` for a bad item, a repeated id or a `{ key }` label without a locale.

If the scene runs out of sprite or text capacity, creation throws and releases the partially built view. You can retry with fewer items.

| Option | Meaning |
| --- | --- |
| `actions` | Required action map. The menu adds an exclusive context. |
| `items` | Required list of buttons, choices and sliders, each with `id` and `label`. |
| `locale` | Resolves `{ key, values }` labels. |
| `name` | Context name and action prefix. Defaults to `ui-menu`. |
| `priority` | Context priority while this menu is open, also when menus share a `name`. Defaults to 100. |
| `suspend` | Objects whose `enabled` is false while the menu is open. |
| `toUi(x, y, out)` | Converts a pointer position in CSS px to UI units. Defaults to the same numbers. |
| `onClose(cancelled)` | Called after the menu closes. |
| `view` | Draws the menu (`MenuViewOptions`): `scene`, `font`, `texture`, `width`, `height`; optional `size` (16), `itemWidth` (240), `padding` (8), `gap` (6), `layer` (100) and `colors`. |

A `button` has `onPress`. A `choice` has `options`, `value` (0) and `onChange(index)`. A `slider` has `min`, `max`, `step`, `value` (`min`), `format` and `onChange(value)`.

To activate a button or choice, press and release over the same item. The menu converts both positions through `toUi`, even when both events reach it in one frame.

| `Menu` member | Meaning |
| --- | --- |
| `isOpen` | Whether the menu owns input. |
| `focused` | The focused id, or `''` when all items are hidden. |
| `open()` | Takes input. Throws if a menu of the same `name` is open. |
| `close()` | Closes and keeps the values. |
| `cancel()` | Restores the opening values and closes. |
| `update()` | Call once per frame after `input.beginFrame()`. With `fixedStep`, menu commands still follow the frame and leave pending tick input intact. |
| `focus(id)` | Focuses a visible item. |
| `value(id)` | A choice's index or a slider's value. |
| `setValue(id, value)` | Sets a value without calling `onChange`. |
| `setLabel(id, label)` | Changes a label. |
| `setHidden(id, hidden)` | Hides or shows an item. |
| `text(id)` | The text shown. |
| `box(id)` | The item's rectangle in UI units. Write it yourself without a view. |
| `resize(width, height)` | Sets the view's viewport. |
| `destroy()` | Closes, removes the drawing and unsubscribes from the locale. |

The view needs two sprites per item, three for a slider, and one text label per item in the scene's capacities.
