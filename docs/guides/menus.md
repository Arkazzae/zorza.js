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

## Draw a menu over a 3D game

The menu draws in a 2D scene, so a 3D game gives it a second canvas on top. This page has a spinning cube, and Escape opens the menu over it.

```html
<!doctype html>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; height: 100%; }
  canvas { position: fixed; inset: 0; width: 100%; height: 100%; }
  #hud { pointer-events: none; }
</style>
<canvas id="view"></canvas>
<canvas id="hud"></canvas>
<script type="module" src="./main.ts"></script>
```

`pointer-events: none` sends every click to the lower canvas, where `createInput` listens. Both canvases have the same box, so the pointer positions match the menu. Save the game as `main.ts`:

```ts
import { createEngine, createOrbit, geometry } from 'zorzajs';
import { createEngine2D, onResize } from 'zorzajs/2d';
import { createActionMap, createInput } from 'zorzajs/input';
import { createMenu } from 'zorzajs/ui';

async function main() {
  const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
  const hud = document.querySelector<HTMLCanvasElement>('#hud')!;

  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    materials: { paint: { color: '#c83c27' } },
    meshes: { cube: { ...geometry.box(), material: 'paint' } },
    lights: { sun: { kind: 'directional', direction: [-1, -2, -1], intensity: 3 } },
  });
  const cube = scene.add('cube');
  const camera = engine.createCamera({ position: [3, 2, 4] });

  const overlay = await createEngine2D(hud, { text: true, transparent: true });
  const panel = overlay.createScene({ spriteCapacity: 8, textCapacity: 3, glyphCapacity: 256 });
  const flat = overlay.createCamera();
  const font = overlay.createFont({ family: 'sans-serif' });
  const texture = overlay.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });

  const input = createInput({ element: canvas });
  const actions = createActionMap(input);
  const pause = actions.action('pause', { bindings: ['Escape', 'PadStart'] });
  const menu = createMenu({
    actions,
    items: [{ kind: 'button', id: 'resume', label: 'Resume', onPress: () => menu.close() }],
    view: { scene: panel, font, texture, width: hud.clientWidth, height: hud.clientHeight },
  });
  createOrbit(camera, canvas, { claimPointer: () => menu.isOpen });

  // The menu's units are CSS pixels, with (0, 0) at the top left of the canvas.
  const fit = (width: number, height: number) => {
    menu.resize(width, height);
    flat.setView(width / 2, height / 2);
  };
  fit(hud.clientWidth, hud.clientHeight);
  onResize(overlay, fit);
  await panel.ready;

  engine.start(scene, camera, dt => {
    input.beginFrame();
    if (pause.pressed && !menu.isOpen) menu.open();
    menu.update();
    if (!menu.isOpen) cube.rotation.y += dt;
    overlay.render(panel, flat);
  });
}

main();
```

One loop serves both canvases: the 3D engine's callback updates the menu and draws the 2D scene, on every frame. A closed menu draws nothing, so the cube shows through. The orbit camera listens to the canvas itself, so `claimPointer` keeps a press on the menu from turning it. The mouse wheel still zooms.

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
