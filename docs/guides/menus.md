# Menus

`zorzajs/ui` draws a menu of buttons, choice lists and sliders over a 2D scene, and takes input while it is open. Its layout and localisation also work on their own.

```ts
import { createEngine2D } from 'zorzajs/2d';
import { createActionMap, createInput } from 'zorzajs/input';
import { createMenu } from 'zorzajs/ui';

const engine = await createEngine2D(canvas, { text: true });
const scene = engine.createScene({ spriteCapacity: 8, textCapacity: 3, glyphCapacity: 256 });
const font = engine.createFont({ family: 'sans-serif' });
const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
const input = createInput({ element: canvas });
const actions = createActionMap(input);
const menu = createMenu({
  actions,
  items: [
    { kind: 'button', id: 'resume', label: 'Resume', onPress: () => menu.close() },
    { kind: 'slider', id: 'volume', label: 'Volume', min: 0, max: 10, step: 1, value: 5 },
    { kind: 'choice', id: 'colour', label: 'Colour', options: ['Red', 'Blue'] },
  ],
  view: { scene, font, texture, width: 640, height: 360 },
});
menu.open();
```

The camera that draws the menu uses CSS pixels: `engine.createCamera({ x: width / 2, y: height / 2 })`.

## Run it each frame

Call `menu.update()` after `input.beginFrame()`.

```ts
function frame(now: number) {
  input.beginFrame(now);
  menu.update();
  engine.render(scene, camera);
  requestAnimationFrame(frame);
}
```

Call `menu.resize(width, height)` when the viewport changes. The rows stay centred and the focus stays where it was.

| Input | Move | Change | Press | Cancel |
| --- | --- | --- | --- | --- |
| Keyboard | Up, Down, W, S, Tab | Left, Right, A, D | Enter, Space | Escape |
| Gamepad | D-pad, left stick | D-pad, left stick | A | B |
| Mouse and touch | hover or press | drag a slider; tap a side of a choice | release on the item | none |

## Keep the game still

The menu's action context is exclusive, so your other contexts read nothing while it is open. Look controllers and touch controls read devices directly, so list them in `suspend`.

```ts
const menu = createMenu({ actions, items, suspend: [look, touch] });
```

The menu switches them off when it opens and restores them when it closes. Code that reads `input.keyboard` or `input.mouse` itself must check `menu.isOpen`.

## Keep or undo changes

`menu.close()` keeps the values. `menu.cancel()`, Escape and B put back the values the menu opened with and call `onChange` for each.

## Switch languages

Pass a locale and use `{ key }` labels. A change of locale relabels the open menu and keeps the focused item.

```ts
import { createLocale } from 'zorzajs/ui';

const locale = createLocale({
  catalogues: {
    pl: { resume: 'Graj', keys: { one: '{count} klucz', few: '{count} klucze', many: '{count} kluczy', other: '{count} klucza' } },
    en: { resume: 'Play', keys: { one: '{count} key', other: '{count} keys' } },
  },
  locale: 'pl',
  fallback: 'en',
});
locale.t('keys', { count: 5 }); // "5 kluczy"
const translated = createMenu({ actions, locale, items: [{ kind: 'button', id: 'resume', label: { key: 'resume' } }] });
locale.set('en');
```

A key that neither catalogue has shows as the key itself, and `onMissing` hears of it once.

## Lay out your own items

`layoutRow` and `layoutColumn` arrange sprites and text labels with padding, gaps and alignment.

```ts
import { createLayout, layoutColumn, textNode } from 'zorzajs/ui';

const title = textNode(scene.addText({ font, text: 'Paused', size: 32 }));
const layout = createLayout(layoutColumn({ gap: 8, align: 'center' }, [title]),
  { width: 640, height: 360, alignX: 'center', alignY: 'center' });
layout.update();
```

`update()` computes again only after `resize`, `setText`, `setHidden` or `invalidate`. Rows do not wrap, and groups used by a layout keep scale 1 and no rotation.

## Draw the menu yourself

Without `view` the menu draws nothing. Read `menu.focused`, `menu.text(id)` and `menu.value(id)`, and write each item's rectangle to `menu.box(id)` for pointers.

See the [menu check](../../examples/menu-check/main.ts) and the [UI reference](../reference/api/ui.md).
