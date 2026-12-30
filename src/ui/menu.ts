// A menu of buttons, choice lists and sliders (the `zorzajs/ui` entry), driven by keyboard, gamepad, mouse and touch
// through the input module. While it is open it owns input: its action context is exclusive, so lower contexts read
// nothing, it takes the pointers that press while it is open, and it switches off whatever the game lists in `suspend`
// (look controllers and touch controls read devices directly, not through contexts). Cancel puts back the values the
// menu opened with. Without a `view` it draws nothing: the game draws the controls and writes their boxes.

import { fail } from '../core/assert.ts';
import type { ActionContext, Action, ActionMap } from '../input/actions.ts';
import type { LayoutBox } from './layout.ts';
import type { Locale, TextValues } from './locale.ts';
import { createMenuView, type MenuView, type MenuViewOptions } from './menu-view.ts';

/** A literal string, or a key of the menu's locale. */
export type MenuLabel = string | { key: string; values?: TextValues };

export interface MenuButton {
  kind: 'button';
  id: string;
  label: MenuLabel;
  onPress?: () => void;
}

export interface MenuChoice {
  kind: 'choice';
  id: string;
  label: MenuLabel;
  options: readonly MenuLabel[];
  /** Index into `options`. @default 0 */
  value?: number;
  onChange?: (value: number) => void;
}

export interface MenuSlider {
  kind: 'slider';
  id: string;
  label: MenuLabel;
  min: number;
  max: number;
  /** The change of one left or right press, and the grid that pointer drags snap to. */
  step: number;
  /** @default min */
  value?: number;
  /** The value as shown. @default String */
  format?: (value: number) => string;
  onChange?: (value: number) => void;
}

export type MenuItem = MenuButton | MenuChoice | MenuSlider;

export interface MenuOptions {
  /** The game's action map. The menu adds one exclusive context to it, shared by menus of the same `name`. */
  actions: ActionMap;
  items: readonly MenuItem[];
  /** Resolves `{ key }` labels; its changes relabel the menu. */
  locale?: Locale;
  /** The context's name, and the prefix of its actions. @default 'ui-menu' */
  name?: string;
  /**
   * The context's priority while this menu is open; menus of one `name` share the context.
   * @default 100
   */
  priority?: number;
  /** Things switched off while the menu is open and then restored, such as a look controller. @default [] */
  suspend?: readonly { enabled: boolean }[];
  /** Converts a pointer position in CSS px of the input element to UI units. @default the same numbers */
  toUi?: (x: number, y: number, out: { x: number; y: number }) => void;
  /** Called after the menu closes; `cancelled` is true when its changes were undone. */
  onClose?: (cancelled: boolean) => void;
  /** Draws the menu with 2D sprites and text. */
  view?: MenuViewOptions;
}

export interface Menu {
  readonly isOpen: boolean;
  /** The focused item's id, or '' when every item is hidden. */
  readonly focused: string;
  /** Shows the menu and takes input. Only one menu of a name can be open. */
  open(): void;
  /** Closes and keeps the values. */
  close(): void;
  /** Restores the values the menu opened with, calling onChange for those that changed, and closes. */
  cancel(): void;
  /** Call once a frame after input.beginFrame(). It does nothing while the menu is closed. */
  update(): void;
  focus(id: string): void;
  /** A choice's index or a slider's value. */
  value(id: string): number;
  /** Sets a value without calling onChange. */
  setValue(id: string, value: number): void;
  setLabel(id: string, label: MenuLabel): void;
  setHidden(id: string, hidden: boolean): void;
  /** The text an item shows, resolved in the current locale. */
  text(id: string): string;
  /** An item's rectangle in UI units, for pointers. With a view the layout writes it; otherwise the game does. */
  box(id: string): LayoutBox;
  /** A new viewport size for the view. */
  resize(width: number, height: number): void;
  /** Closes the menu, removes its drawing and its locale subscription. */
  destroy(): void;
}

/** The repeat of a held direction: first after this many seconds, then every REPEAT_EVERY. */
const REPEAT_AFTER = 0.4, REPEAT_EVERY = 0.1;
/** Set on a pointer the menu took (input's OWNER_USER range), so look and drag helpers leave it. */
const OWNER_MENU = 16;

const BINDINGS = {
  up: ['ArrowUp', 'KeyW', 'Shift+Tab', 'PadUp', 'PadLY+'],
  down: ['ArrowDown', 'KeyS', 'Tab', 'PadDown', 'PadLY-'],
  left: ['ArrowLeft', 'KeyA', 'PadLeft', 'PadLX-'],
  right: ['ArrowRight', 'KeyD', 'PadRight', 'PadLX+'],
  confirm: ['Enter', 'NumpadEnter', 'Space', 'PadA'],
  cancel: ['Escape', 'PadB'],
} as const;
type Command = keyof typeof BINDINGS;
const DIRECTIONS = ['up', 'down', 'left', 'right'] as const;

interface Controls {
  readonly context: ActionContext;
  readonly actions: Readonly<Record<Command, Action>>;
  open: object | null;
}

const controls = new WeakMap<ActionMap, Map<string, Controls>>();

function controlsOf(map: ActionMap, name: string, priority: number): Controls {
  let byName = controls.get(map);
  if (!byName) controls.set(map, byName = new Map());
  let found = byName.get(name);
  if (!found) {
    const context = map.context(name, { priority, exclusive: true, enabled: false });
    const actions = {} as Record<Command, Action>;
    for (const command of Object.keys(BINDINGS) as Command[]) {
      actions[command] = map.action(`${name}.${command}`, { context, bindings: BINDINGS[command] });
    }
    byName.set(name, found = { context, actions, open: null });
  }
  return found;
}

interface State {
  readonly item: MenuItem;
  label: MenuLabel;
  value: number;
  opened: number;
  hidden: boolean;
  text: string;
  readonly box: LayoutBox;
}

function checkItem(item: MenuItem): number {
  const what = `ui menu item '${item.id}'`;
  if (typeof item.id !== 'string' || !item.id) fail('ui menu: every item needs an id');
  if (item.kind === 'button') return 0;
  if (item.kind === 'choice') {
    const value = item.value ?? 0;
    if (!item.options?.length) fail(`${what}: a choice needs options`);
    if (!Number.isInteger(value) || value < 0 || value >= item.options.length) fail(`${what}: value is not an option`);
    return value;
  }
  if (item.kind !== 'slider') fail(`${what}: kind must be button, choice or slider`);
  const value = item.value ?? item.min;
  if (!(Number.isFinite(item.min) && Number.isFinite(item.max) && item.min < item.max && item.step > 0 && item.step < Infinity)) {
    fail(`${what}: expected finite min < max and a positive step`);
  }
  if (!(value >= item.min && value <= item.max)) fail(`${what}: value is outside min and max`);
  return value;
}

export function createMenu(options: MenuOptions): Menu {
  const { actions: map, locale, name = 'ui-menu', suspend = [], toUi, onClose } = options;
  const input = map.input;
  const seen = new Set<string>();
  const items: State[] = options.items.map(item => {
    const value = checkItem(item);
    if (seen.has(item.id)) fail(`ui menu: the id '${item.id}' is used twice`);
    seen.add(item.id);
    return { item, label: item.label, value, opened: value, hidden: false, text: '', box: { x: 0, y: 0, width: 0, height: 0 } };
  });
  if (!items.length) fail('ui menu: no items');

  const resolve = (label: MenuLabel): string => {
    if (typeof label === 'string') return label;
    if (!locale) fail(`ui menu: the label key '${label.key}' needs a locale`);
    return locale.t(label.key, label.values);
  };
  const describe = (state: State): string => {
    const { item } = state, label = resolve(state.label);
    if (item.kind === 'choice') return `${label}: < ${resolve(item.options[state.value])} >`;
    if (item.kind === 'slider') return `${label}: ${(item.format ?? String)(state.value)}`;
    return label;
  };
  for (const state of items) state.text = describe(state);

  const priority = options.priority ?? 100;
  const bundle = controlsOf(map, name, priority);
  let view: MenuView | null = null;
  let open = false, focus = 0, destroyed = false;
  const self = {};
  const restored: boolean[] = [];
  const capacity = input.pointers.capacity;
  /** Per pointer slot: the pressed item's index + 1, -1 for a press on no item, 0 for a pointer not taken. */
  const held = new Int32Array(capacity), heldId = new Int32Array(capacity);
  const heldValue = new Float64Array(capacity);
  const nextRepeat = new Float64Array(DIRECTIONS.length);
  const point = { x: 0, y: 0 };

  const find = (id: string): State => items.find(state => state.item.id === id) ?? fail(`ui menu: no item '${id}'`);

  function paint(): void {
    view?.paint(focus);
  }

  function setFocus(index: number): void {
    if (focus === index) return;
    focus = index;
    paint();
  }

  function step(by: number): void {
    for (let i = 1; i <= items.length; i++) {
      const index = (focus + by * i + items.length * i) % items.length;
      if (!items[index].hidden) return setFocus(index);
    }
  }

  function refresh(index: number): void {
    const state = items[index], text = describe(state);
    const changed = text !== state.text;
    state.text = text;
    view?.set(index, changed);
  }

  function change(index: number, value: number): void {
    const state = items[index], { item } = state;
    if (item.kind === 'button' || value === state.value) return;
    state.value = value;
    refresh(index);
    item.onChange?.(value);
  }

  /** The slider value nearest to v on the step grid from min. */
  function snap(item: MenuSlider, v: number): number {
    const at = item.min + Math.round((v - item.min) / item.step) * item.step;
    // Nine decimals drop the binary noise of adding steps such as 0.1.
    return Math.min(item.max, Math.max(item.min, Math.round(at * 1e9) / 1e9));
  }

  function adjust(index: number, by: number): void {
    const state = items[index], { item } = state;
    if (item.kind === 'choice') change(index, (state.value + by + item.options.length) % item.options.length);
    else if (item.kind === 'slider') change(index, snap(item, state.value + by * item.step));
  }

  function press(index: number): void {
    const { item } = items[index];
    if (item.kind === 'button') item.onPress?.();
    else if (item.kind === 'choice') adjust(index, 1);
  }

  function itemAt(x: number, y: number): number {
    if (toUi) toUi(x, y, point);
    else { point.x = x; point.y = y; }
    for (let i = 0; i < items.length; i++) {
      const b = items[i].box;
      if (!items[i].hidden && point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height) return i;
    }
    return -1;
  }

  function drag(index: number, x: number): void {
    const { item, box } = items[index];
    if (item.kind !== 'slider' || !(box.width > 0)) return;
    change(index, snap(item, item.min + Math.min(1, Math.max(0, (x - box.x) / box.width)) * (item.max - item.min)));
  }

  function releasePointer(s: number): void {
    const p = input.pointers;
    if (held[s] !== 0 && p.id[s] === heldId[s] && p.owner[s] === OWNER_MENU) p.owner[s] = 0;
    held[s] = 0;
  }

  function pointers(): void {
    if (input.claimed('pointer')) return;
    const p = input.pointers;
    for (let s = 0; s < capacity && open; s++) {
      if (held[s] !== 0 && (!p.used[s] || p.id[s] !== heldId[s])) held[s] = 0;
      if (!p.used[s]) continue;
      // Contact of the primary button (a touch and a pen tip report button 0).
      if (p.began[s] && ((p.pressed[s] | p.buttons[s]) & 1)) {
        const down = itemAt(p.downX[s], p.downY[s]);
        held[s] = down < 0 ? -1 : down + 1;
        heldId[s] = p.id[s];
        p.owner[s] = OWNER_MENU;
        if (down >= 0) {
          heldValue[s] = items[down].value;
          setFocus(down);
        }
      }
      // The press and release can share one frame. Leave point at the current position for sliders and choices.
      const over = itemAt(p.x[s], p.y[s]);
      if (held[s] === 0 && s === p.mouse && !p.buttons[s] && (p.dx[s] !== 0 || p.dy[s] !== 0) && over >= 0) {
        setFocus(over);
      }
      const index = held[s] - 1;
      if (held[s] === 0) continue;
      if (index >= 0 && !p.cancelled[s]) drag(index, point.x);
      if (!p.lifted[s] && !p.cancelled[s]) continue;
      releasePointer(s);
      if (index < 0 || items[index].hidden) continue;
      if (p.cancelled[s]) change(index, heldValue[s]);
      else if (over === index) {
        const { item, box } = items[index];
        if (item.kind === 'choice') adjust(index, point.x < box.x + box.width / 2 ? -1 : 1);
        else if (item.kind === 'button') item.onPress?.();
      }
    }
  }

  /** Whether direction d acts this frame: on the press, then repeating while held. */
  function fires(d: number): boolean {
    const action = bundle.actions[DIRECTIONS[d]];
    if (action.pressedThisFrame) {
      nextRepeat[d] = REPEAT_AFTER;
      return true;
    }
    if (!action.held || action.heldTime < nextRepeat[d]) return false;
    nextRepeat[d] += REPEAT_EVERY;
    // Repeats a long frame passed over are dropped, not played one per frame.
    if (nextRepeat[d] <= action.heldTime) nextRepeat[d] = action.heldTime + REPEAT_EVERY;
    return true;
  }

  function finish(cancelled: boolean): void {
    if (!open) return;
    open = false;
    bundle.context.enabled = false;
    bundle.open = null;
    for (let s = 0; s < capacity; s++) releasePointer(s);
    suspend.forEach((target, i) => { target.enabled = restored[i]; });
    view?.show(false);
    onClose?.(cancelled);
  }

  const relabel = (): void => {
    for (let i = 0; i < items.length; i++) refresh(i);
    view?.layout();
  };

  const menu: Menu = {
    get isOpen() { return open; },
    get focused() { return items[focus]?.hidden === false ? items[focus].item.id : ''; },

    open() {
      if (destroyed) fail('ui menu was destroyed');
      if (open) return;
      if (bundle.open) fail(`ui menu: another '${name}' menu is open`);
      open = true;
      bundle.open = self;
      // Menus of one name share the context, each with its own priority.
      bundle.context.priority = priority;
      bundle.context.enabled = true;
      suspend.forEach((target, i) => {
        restored[i] = target.enabled;
        target.enabled = false;
      });
      for (const state of items) state.opened = state.value;
      if (items[focus].hidden) step(1);
      view?.show(true);
      paint();
    },

    close() { finish(false); },

    cancel() {
      if (!open) return;
      for (let i = 0; i < items.length; i++) change(i, items[i].opened);
      finish(true);
    },

    update() {
      if (!open) return;
      const a = bundle.actions;
      if (a.cancel.pressedThisFrame) return menu.cancel();
      pointers();
      if (!open) return;
      if (fires(0)) step(-1);
      if (fires(1)) step(1);
      const usable = !items[focus].hidden;
      if (fires(2) && usable) adjust(focus, -1);
      if (fires(3) && usable) adjust(focus, 1);
      if (a.confirm.pressedThisFrame && usable) press(focus);
      view?.layout();
    },

    focus(id) {
      const index = items.indexOf(find(id));
      if (items[index].hidden) fail(`ui menu: item '${id}' is hidden`);
      setFocus(index);
    },
    value(id) { return find(id).value; },
    setValue(id, value) {
      const state = find(id), { item } = state;
      if (item.kind === 'button') fail(`ui menu: button '${id}' has no value`);
      state.value = checkItem({ ...item, value });
      refresh(items.indexOf(state));
      view?.layout();
    },
    setLabel(id, label) {
      const state = find(id);
      state.label = label;
      refresh(items.indexOf(state));
      view?.layout();
    },
    setHidden(id, hidden) {
      const state = find(id), index = items.indexOf(state);
      if (state.hidden === hidden) return;
      state.hidden = hidden;
      // A press on it ends as a press on nothing: the menu keeps the pointer until release.
      if (hidden) for (let p = 0; p < capacity; p++) if (held[p] === index + 1) held[p] = -1;
      view?.hide(index, hidden);
      if (hidden && index === focus) step(1);
      else if (!hidden && items[focus].hidden) setFocus(index);
      view?.layout();
      paint();
    },
    text(id) { return find(id).text; },
    box(id) { return find(id).box; },
    resize(width, height) { view?.resize(width, height); },

    destroy() {
      if (destroyed) return;
      finish(false);
      destroyed = true;
      unsubscribe?.();
      view?.destroy();
      view = null;
    },
  };

  if (options.view) view = createMenuView(options.view, items);
  const unsubscribe = locale?.subscribe(relabel);
  return menu;
}
