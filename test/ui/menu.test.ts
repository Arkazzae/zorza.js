// The menu (src/ui/menu.ts) over the real input module on a fake DOM: keyboard, mouse, touch and gamepad; that the
// gameplay context, a look controller and held keys stay quiet while it is open; cancel; and, with a 2D view on both
// fake backends, a language change that keeps the focused control.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createActionMap, createLook } from '../../src/input/index.ts';
import { createLocale } from '../../src/ui/locale.ts';
import { createMenu, type Menu, type MenuItem } from '../../src/ui/menu.ts';
import type { MenuViewOptions } from '../../src/ui/menu-view.ts';
import { FakeGamepad, rig } from '../input/fake-dom.ts';
import { fakeRasterizer, textEngine } from '../2d/text-fixtures.ts';

function setup(extra: { view?: MenuViewOptions; items?: MenuItem[] } = {}) {
  const r = rig();
  const map = createActionMap(r.input);
  const play = map.context('gameplay');
  const move = map.action('move', { kind: 'axis2', context: play, bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'PadLStick'] });
  const jump = map.action('jump', { context: play, bindings: ['Space', 'PadA', 'Escape'] });
  const look = createLook(r.input, { pointerLock: false });
  r.input.addProcessor(look);
  const log: unknown[] = [];
  const items: MenuItem[] = extra.items ?? [
    { kind: 'button', id: 'resume', label: 'Resume', onPress: () => log.push('resume') },
    { kind: 'slider', id: 'volume', label: 'Volume', min: 0, max: 1, step: 0.1, value: 0.5, onChange: v => log.push(v) },
    { kind: 'choice', id: 'color', label: 'Color', options: ['Red', 'Green', 'Blue'], onChange: v => log.push(v) },
  ];
  const menu = createMenu({
    actions: map, items, suspend: [look], view: extra.view, onClose: cancelled => log.push(cancelled ? 'cancelled' : 'closed'),
  });
  if (!extra.view) items.forEach((item, i) => Object.assign(menu.box(item.id), { x: 100, y: 100 + i * 40, width: 200, height: 30 }));
  const frame = () => { r.frame(); menu.update(); };
  const key = (code: string) => {
    r.win.dispatch('keydown', { code, key: code });
    frame();
    r.win.dispatch('keyup', { code, key: code });
    frame();
  };
  const pointer = (type: string, x: number, y: number, pointerType = 'mouse', buttons = type === 'pointerup' ? 0 : 1) =>
    r.el.dispatch(type, {
      pointerId: pointerType === 'mouse' ? 1 : 7, pointerType, clientX: x, clientY: y, buttons, button: 0, isPrimary: true,
      pressure: buttons ? 0.5 : 0,
    });
  return { r, map, move, jump, look, menu, log, frame, key, pointer };
}

test('menu: keyboard navigation changes values while gameplay and the camera stay still; cancel restores them', () => {
  const s = setup();
  const { r, menu, move, jump, look, log, frame, key } = s;
  r.win.dispatch('keydown', { code: 'KeyW', key: 'w' });
  frame();
  assert.equal(move.y, 1);
  menu.open();
  assert.equal(look.enabled, false);
  frame();
  assert.equal(move.y, 0, 'the held key stops reaching gameplay');
  assert.equal(menu.focused, 'resume');
  r.win.dispatch('keyup', { code: 'KeyW', key: 'w' });
  frame();
  key('ArrowDown');
  assert.equal(menu.focused, 'volume');
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(menu.value('volume'), 0.7);
  assert.equal(menu.text('volume'), 'Volume: 0.7');
  key('KeyS');
  key('ArrowLeft');
  assert.equal(menu.value('color'), 2, 'a choice wraps');
  assert.equal(menu.text('color'), 'Color: < Blue >');
  r.el.dispatch('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 500, clientY: 500, buttons: 1, button: 0 });
  frame();
  r.el.dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 700, clientY: 520, buttons: 1, button: -1, movementX: 200, movementY: 20 });
  frame();
  frame();
  r.el.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 700, clientY: 520, buttons: 0, button: 0 });
  frame();
  assert.deepEqual([look.yaw, look.pitch, move.x, move.y, jump.held], [0, 0, 0, 0, false]);
  // Escape cancels the menu; the same key is a gameplay binding and must not fire on close.
  r.win.dispatch('keydown', { code: 'Escape', key: 'Escape' });
  frame();
  assert.equal(menu.isOpen, false);
  assert.equal(menu.value('volume'), 0.5);
  assert.equal(menu.value('color'), 0);
  assert.deepEqual(log, [0.6, 0.7, 2, 0.5, 0, 'cancelled']);
  assert.equal(look.enabled, true);
  frame();
  assert.equal(jump.held, false);
  r.win.dispatch('keyup', { code: 'Escape', key: 'Escape' });
  r.win.dispatch('keydown', { code: 'Space', key: ' ' });
  frame();
  assert.equal(jump.pressed, true, 'gameplay input is back');
});

test('menu: frame commands are independent of zero, one or several fixed ticks', () => {
  const r = rig({ fixedStep: true }), map = createActionMap(r.input);
  const pressed: string[] = [];
  const menu = createMenu({
    actions: map,
    items: ['a', 'b', 'c'].map(id => ({ id, kind: 'button', label: id, onPress: () => pressed.push(id) })),
  });
  menu.open();
  const frame = () => { r.frame(); menu.update(); };
  frame();
  const confirm = map.get('ui-menu.confirm');
  r.key('keydown', 'Enter');
  frame();
  assert.deepEqual(pressed, ['a']);
  assert.equal(confirm.pressed, false);
  r.key('keyup', 'Enter');
  frame();
  r.input.beginTick();
  assert.equal(confirm.pressed && confirm.released, true, 'the tick still gets both edges');
  frame();
  frame();
  assert.deepEqual(pressed, ['a'], 'the old tick cannot fire another frame command');
  r.key('keydown', 'ArrowDown');
  r.frame();
  r.input.beginTick();
  r.input.beginTick();
  menu.update();
  assert.equal(menu.focused, 'b');
  r.key('keyup', 'ArrowDown');
  frame();
  r.key('keydown', 'Escape');
  frame();
  assert.equal(menu.isOpen, false);
  menu.destroy();
});

test('menu: pressing outside a button and releasing over it never activates it, even in one frame', () => {
  const r = rig(), pressed: string[] = [];
  const menu = createMenu({
    actions: createActionMap(r.input),
    items: ['cancel', 'delete'].map(id => ({ id, kind: 'button', label: id, onPress: () => pressed.push(id) })),
    toUi(x, y, out) { out.x = x / 2; out.y = y / 2; },
  });
  Object.assign(menu.box('cancel'), { x: 100, y: 100, width: 200, height: 30 });
  Object.assign(menu.box('delete'), { x: 100, y: 130, width: 200, height: 30 });
  menu.open();
  const frame = () => { r.frame(); menu.update(); };
  frame();
  for (const split of [true, false]) {
    for (const y of [129, 199, 131]) {
      r.ptr('pointerdown', 1, 300, y * 2);
      if (split) frame();
      r.ptr('pointerup', 1, 300, 262);
      frame();
    }
    assert.deepEqual(pressed.splice(0), ['delete']);
  }
  menu.destroy();
});

test('menu: close keeps values; a held direction repeats; hidden items are skipped', () => {
  const { r, menu, log, frame, key } = setup();
  menu.open();
  frame();
  menu.setHidden('volume', true);
  key('ArrowDown');
  assert.equal(menu.focused, 'color');
  menu.setHidden('color', true);
  assert.equal(menu.focused, 'resume');
  menu.setHidden('volume', false);
  menu.setHidden('color', false);
  menu.focus('volume');
  r.win.dispatch('keydown', { code: 'ArrowRight', key: 'ArrowRight' });
  // 30 frames of 16 ms are 0.48 s: the press, then one repeat at 0.4 s.
  for (let i = 0; i < 30; i++) frame();
  assert.equal(menu.value('volume'), 0.7);
  r.win.dispatch('keyup', { code: 'ArrowRight', key: 'ArrowRight' });
  frame();
  menu.close();
  assert.equal(menu.value('volume'), 0.7);
  assert.equal(log.at(-1), 'closed');
});

test('menu: a long frame gives one step of a held direction, not the missed ones', () => {
  const items: MenuItem[] = Array.from({ length: 8 }, (_, i) => ({ kind: 'button', id: `b${i}`, label: `B${i}` }));
  const { r, menu, frame } = setup({ items });
  menu.open();
  frame();
  r.win.dispatch('keydown', { code: 'ArrowDown', key: 'ArrowDown' });
  frame();
  assert.equal(menu.focused, 'b1');
  r.frame(3000);
  menu.update();
  assert.equal(menu.focused, 'b2', 'one repeat for the long frame');
  for (let i = 0; i < 5; i++) frame(); // 80 ms: the next repeat is 100 ms after the last
  assert.equal(menu.focused, 'b2');
  for (let i = 0; i < 2; i++) frame();
  assert.equal(menu.focused, 'b3');
});

test('menu: mouse and touch press, drag, hover and a cancelled touch', () => {
  const { menu, look, log, frame, pointer, r } = setup();
  menu.open();
  frame();
  // Hover moves focus.
  pointer('pointermove', 150, 150, 'mouse', 0);
  pointer('pointermove', 160, 150, 'mouse', 0);
  frame();
  assert.equal(menu.focused, 'volume');
  // A drag on the slider: x 100..300 is 0..1.
  pointer('pointerdown', 140, 150);
  frame();
  assert.equal(menu.value('volume'), 0.2);
  pointer('pointermove', 260, 400);
  frame();
  assert.equal(menu.value('volume'), 0.8);
  pointer('pointerup', 260, 400);
  frame();
  assert.equal(r.input.pointers.owner[r.input.pointers.mouse], 0);
  // A click activates only when released on the item it pressed.
  pointer('pointerdown', 150, 110);
  pointer('pointerup', 150, 400);
  frame();
  assert.equal(log.includes('resume'), false);
  pointer('pointerdown', 150, 110);
  pointer('pointerup', 150, 110);
  frame();
  assert.equal(log.filter(e => e === 'resume').length, 1);
  // Touch: the right half of a choice goes on, the left half back.
  pointer('pointerdown', 280, 190, 'touch');
  pointer('pointerup', 280, 190, 'touch');
  frame();
  frame();
  assert.equal(menu.value('color'), 1);
  pointer('pointerdown', 120, 190, 'touch');
  pointer('pointerup', 120, 190, 'touch');
  frame();
  frame();
  assert.equal(menu.value('color'), 0);
  // A cancelled drag puts back what the slider had.
  pointer('pointerdown', 120, 150, 'touch');
  frame();
  assert.equal(menu.value('volume'), 0.1);
  pointer('pointercancel', 120, 150, 'touch', 0);
  frame();
  assert.equal(menu.value('volume'), 0.8);
  assert.equal(look.yaw, 0);
});

test('menu: hiding a dragged slider, or closing the menu, ends the drag', () => {
  const { r, map, menu, log, frame, pointer } = setup();
  const changes = () => log.filter(e => typeof e === 'number').length;
  menu.open();
  frame();
  pointer('pointerdown', 140, 150); // x 100..300 is 0..1
  frame();
  assert.equal(menu.value('volume'), 0.2);
  menu.setHidden('volume', true);
  pointer('pointermove', 260, 150);
  frame();
  menu.setHidden('volume', false);
  pointer('pointermove', 280, 150);
  frame();
  assert.equal(menu.value('volume'), 0.2, 'shown again, the old press no longer drags');
  assert.equal(changes(), 1);
  assert.equal(r.input.pointers.owner[r.input.pointers.mouse], 16, 'the press stays with the menu until release');
  pointer('pointerup', 280, 150);
  frame();
  assert.equal(r.input.pointers.owner[r.input.pointers.mouse], 0);

  // Closed, and another menu of the same name opened, during a drag.
  pointer('pointerdown', 140, 150);
  frame();
  menu.close();
  const next = createMenu({ actions: map, items: [{ kind: 'slider', id: 's', label: 'S', min: 0, max: 1, step: 0.1, onChange: v => log.push(v) }] });
  Object.assign(next.box('s'), { x: 100, y: 140, width: 200, height: 30 });
  next.open();
  const before = changes();
  pointer('pointermove', 260, 150);
  r.frame();
  menu.update();
  next.update();
  assert.equal(menu.value('volume'), 0.2);
  assert.equal(next.value('s'), 0);
  assert.equal(changes(), before);
});

test('menu: menus of one name share the context, which takes the priority of the one that opens', () => {
  const r = rig();
  const map = createActionMap(r.input);
  // A game context between the two menus that reads Enter first when it is higher.
  const game = map.context('tool', { priority: 200 });
  const use = map.action('use', { context: game, bindings: ['Enter'] });
  const pressed: string[] = [];
  const make = (id: string, priority?: number) => createMenu({
    actions: map, name: 'm', priority, items: [{ kind: 'button', id, label: id, onPress: () => pressed.push(id) }],
  });
  const low = make('low'), high = make('high', 500);
  const enter = (menu: Menu): boolean => {
    r.win.dispatch('keydown', { code: 'Enter', key: 'Enter' });
    r.frame();
    menu.update();
    const tool = use.pressed;
    r.win.dispatch('keyup', { code: 'Enter', key: 'Enter' });
    r.frame();
    menu.update();
    return tool;
  };
  high.open();
  assert.equal(map.getContext('m').priority, 500);
  assert.equal(enter(high), false, 'above the tool');
  high.close();
  low.open();
  assert.equal(map.getContext('m').priority, 100, 'its own, the default');
  assert.equal(enter(low), true, 'below the tool, which consumes Enter');
  assert.deepEqual(pressed, ['high']);
  low.close();
});

test('menu: a gamepad navigates, changes, confirms and cancels', () => {
  const { r, menu, move, jump, log, frame } = setup();
  const pad = new FakeGamepad(0);
  r.nav.pads[0] = pad;
  r.win.dispatch('gamepadconnected', { gamepad: pad });
  const stick = (x: number, y: number) => { pad.axes = [x, y, 0, 0]; pad.timestamp++; };
  frame();
  menu.open();
  frame();
  const tap = (set: (on: boolean) => void) => { set(true); frame(); set(false); frame(); };
  tap(on => pad.press(13, on ? 1 : 0)); // D-pad down
  assert.equal(menu.focused, 'volume');
  tap(on => stick(on ? 1 : 0, 0));
  assert.equal(menu.value('volume'), 0.6);
  assert.equal(move.x, 0);
  tap(on => stick(0, on ? -1 : 0));
  assert.equal(menu.focused, 'resume');
  tap(on => pad.press(0, on ? 1 : 0)); // A
  assert.equal(log.at(-1), 'resume');
  assert.equal(jump.held, false);
  tap(on => pad.press(1, on ? 1 : 0)); // B
  assert.equal(menu.isOpen, false);
  assert.equal(menu.value('volume'), 0.5);
});

test('menu: one menu of a name at a time, bad items are refused, destroy restores input', () => {
  const { map, menu, look } = setup();
  const items: MenuItem[] = [{ kind: 'button', id: 'a', label: 'A' }];
  const second = createMenu({ actions: map, items });
  menu.open();
  assert.throws(() => second.open(), /another 'ui-menu' menu is open/);
  menu.destroy();
  menu.destroy();
  assert.equal(look.enabled, true);
  assert.equal(map.getContext('ui-menu').enabled, false);
  assert.throws(() => menu.open(), /destroyed/);
  second.open();
  second.destroy();
  const bad = (item: unknown) => () => createMenu({ actions: map, items: [item as MenuItem] });
  assert.throws(bad({ kind: 'choice', id: 'c', label: 'C', options: [] }), /needs options/);
  assert.throws(bad({ kind: 'choice', id: 'c', label: 'C', options: ['x'], value: 1 }), /not an option/);
  assert.throws(bad({ kind: 'slider', id: 's', label: 'S', min: 1, max: 1, step: 1 }), /min < max/);
  assert.throws(bad({ kind: 'slider', id: 's', label: 'S', min: 0, max: 1, step: 0 }), /positive step/);
  assert.throws(bad({ kind: 'slider', id: 's', label: 'S', min: 0, max: 1, step: 1, value: 2 }), /outside/);
  assert.throws(bad({ kind: 'toggle', id: 't', label: 'T' }), /kind must be/);
  assert.throws(bad({ kind: 'button', id: '', label: 'T' }), /needs an id/);
  assert.throws(bad({ kind: 'button', id: 'b', label: { key: 'x' } }), /needs a locale/);
  assert.throws(() => createMenu({ actions: map, items: [...items, ...items] }), /used twice/);
  assert.throws(() => createMenu({ actions: map, items: [] }), /no items/);
  assert.throws(() => second.value('zzz'), /no item/);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`menu (${backend}): failed construction returns both sprites and text to the scene`, async t => {
    const { engine, destroy } = await textEngine(backend);
    t.after(destroy);
    const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
    const texture = engine.createTexture({ width: 1, height: 1 });
    const actions = createActionMap(rig().input);
    const items: MenuItem[] = ['a', 'b', 'c'].map(id => ({ id, label: id, kind: 'button' }));
    for (const [spriteCapacity, textCapacity] of [[2, 4], [4, 2]]) {
      const scene = engine.createScene({ spriteCapacity, textCapacity, glyphCapacity: 64 });
      const view = { scene, font, texture, width: 640, height: 360 };
      assert.throws(() => createMenu({ actions, view, items }), /capacity/i);
      const menu = createMenu({ actions, view, items: items.slice(0, 2) });
      menu.destroy();
    }
    engine.destroyTexture(texture);
  });

  test(`menu (${backend}): switching language while open keeps the focused control and lays the rows out again`, async () => {
    const gfx = await textEngine(backend);
    const { engine } = gfx;
    const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
    const scene = engine.createScene({ spriteCapacity: 16, textCapacity: 4, glyphCapacity: 256 });
    const texture = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
    const r = rig();
    const map = createActionMap(r.input);
    const locale = createLocale({
      catalogues: { pl: { play: 'Graj', lang: 'Język' }, en: { play: 'Play the whole long game now', lang: 'Language' } },
      locale: 'pl',
    });
    const tags = ['pl', 'en'];
    const menu: Menu = createMenu({
      actions: map, locale,
      items: [
        { kind: 'button', id: 'play', label: { key: 'play' } },
        { kind: 'choice', id: 'lang', label: { key: 'lang' }, options: ['Polski', 'English'], onChange: i => locale.set(tags[i]) },
      ],
      view: { scene, font, texture, width: 640, height: 360, itemWidth: 150, padding: 8, gap: 6 },
    });
    const frame = () => { r.frame(); menu.update(); };
    const key = (code: string) => {
      r.win.dispatch('keydown', { code, key: code });
      frame();
      r.win.dispatch('keyup', { code, key: code });
      frame();
    };
    menu.open();
    frame();
    key('ArrowDown');
    assert.equal(menu.focused, 'lang');
    assert.equal(menu.text('play'), 'Graj');
    // "Język: < Polski >": letters are 8 wide, "i" and spaces 4; 14 * 8 + 4 * 4 = 128, so the row is the minimum 150.
    assert.equal(menu.box('lang').width, 150);
    key('ArrowRight');
    assert.equal(locale.locale, 'en');
    assert.equal(menu.focused, 'lang');
    assert.equal(menu.text('play'), 'Play the whole long game now');
    assert.equal(menu.text('lang'), 'Language: < English >');
    // 28 characters, 5 of them spaces: 23 * 8 + 5 * 4 = 204, plus 16 of padding.
    assert.equal(menu.box('play').width, 220);
    assert.equal(menu.box('lang').width, 220);
    assert.equal(menu.box('lang').y, menu.box('play').y + menu.box('play').height + 6);
    assert.equal(menu.box('play').x, (640 - 220) / 2);
    menu.resize(360, 640);
    assert.equal(menu.box('play').x, 70);
    assert.equal(menu.focused, 'lang');
    engine.render(scene, engine.createCamera({ x: 180, y: 320 }));
    menu.cancel();
    assert.equal(locale.locale, 'pl', 'cancel restores the language too');
    assert.equal(menu.text('play'), 'Graj');
    menu.destroy();
    locale.set('en');
    assert.equal(menu.text('play'), 'Graj', 'a destroyed menu no longer listens');
    const last = createMenu({ actions: map, items: [{ kind: 'button', id: 'a', label: 'A' }], view: { scene, font, texture, width: 64, height: 64 } });
    last.open();
    scene.destroy();
    last.destroy();
    assert.equal(map.getContext('ui-menu').enabled, false, 'destroy after the scene still gives input back');
    gfx.destroy();
  });
}

test('menu view: the fill bar of a hidden slider stays hidden through setValue and cancel', async () => {
  const gfx = await textEngine('webgpu');
  const { engine } = gfx;
  const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
  const scene = engine.createScene({ spriteCapacity: 16, textCapacity: 4, glyphCapacity: 256 });
  const texture = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const sprites: { visible: boolean }[] = [];
  const addGroup = scene.addGroup.bind(scene);
  scene.addGroup = (...args) => {
    const group = addGroup(...args), add = group.addSprite.bind(group);
    group.addSprite = options => { const sprite = add(options); sprites.push(sprite); return sprite; };
    return group;
  };
  const r = rig();
  const menu = createMenu({
    actions: createActionMap(r.input),
    items: [
      { kind: 'slider', id: 'volume', label: 'Volume', min: 0, max: 1, step: 0.01, value: 0.5, format: v => (v * 10).toFixed(0) },
      { kind: 'button', id: 'ok', label: 'OK' },
    ],
    view: { scene, font, texture, width: 640, height: 360 },
  });
  const bar = sprites[1]; // a slider adds its background, then its fill
  menu.open();
  assert.equal(bar.visible, true);
  menu.setValue('volume', 0.8);
  menu.setHidden('volume', true);
  assert.equal(bar.visible, false);
  menu.setValue('volume', 0.81); // the same text, so no new layout puts it right
  assert.equal(bar.visible, false, 'setValue');
  menu.cancel();
  assert.equal(menu.value('volume'), 0.5);
  assert.equal(bar.visible, false, 'cancel');
  menu.open();
  menu.setHidden('volume', false);
  assert.equal(bar.visible, true, 'shown again');
  menu.destroy();
  gfx.destroy();
});
