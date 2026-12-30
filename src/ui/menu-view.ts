// The drawing of a menu (menu.ts): a column of rows, each a background sprite with its text, and a fill that shows a
// slider's value. It lays out again only when a text, a hidden item or the viewport changes.

import { createLayout, layoutColumn, layoutRow, textNode, type Layout, type LayoutBox, type LayoutNode } from './layout.ts';
import type { Sprite2D, Tint2D } from '../2d/sprite-objects.ts';
import type { Texture2D } from '../2d/scene.ts';
import type { Font2D, Text2D, TextScene2D } from '../2d/text-types.ts';

export interface MenuColors {
  /** @default 0x23262e */
  item?: Tint2D;
  /** @default 0x3d63c9 */
  focus?: Tint2D;
  /** The filled part of a slider. @default 0x8fb4ff */
  fill?: Tint2D;
  /** @default 0xffffff */
  text?: Tint2D;
}

export interface MenuViewOptions {
  /** A scene with room for two sprites (three for a slider) and one text label per item. */
  scene: TextScene2D;
  font: Font2D;
  /** A white texture for the rectangles. */
  texture: Texture2D;
  /** The viewport in UI units; the menu is centred in it. */
  width: number;
  height: number;
  /** Text size. @default 16 */
  size?: number;
  /** The narrowest a row is; longer text widens all rows. @default 240 */
  itemWidth?: number;
  /** Space inside a row. @default 8 */
  padding?: number;
  /** Space between rows. @default 6 */
  gap?: number;
  /** Draw order of the backgrounds; fills and text draw in the two layers above. @default 100 */
  layer?: number;
  colors?: MenuColors;
}

/** What the view reads of an item. It writes `box`. */
export interface MenuViewItem {
  readonly item: { readonly kind: string; readonly min?: number; readonly max?: number };
  readonly value: number;
  readonly text: string;
  readonly hidden: boolean;
  readonly box: LayoutBox;
}

export interface MenuView {
  /** Item `index` has a new value, and a new text when `textChanged`. */
  set(index: number, textChanged: boolean): void;
  paint(focus: number): void;
  hide(index: number, hidden: boolean): void;
  show(visible: boolean): void;
  resize(width: number, height: number): void;
  /** Computes and places the rows if something changed. */
  layout(): void;
  destroy(): void;
}

export function createMenuView(options: MenuViewOptions, items: readonly MenuViewItem[]): MenuView {
  const { scene, font, texture, size = 16, itemWidth = 240, padding = 8, gap = 6, layer = 100, colors = {} } = options;
  const item = colors.item ?? 0x23262e, focus = colors.focus ?? 0x3d63c9, fill = colors.fill ?? 0x8fb4ff;
  const group = scene.addGroup();
  let shown = false;
  const backgrounds: Sprite2D[] = [], fills: (Sprite2D | null)[] = [], labels: Text2D[] = [];
  const rows: LayoutNode[] = [], texts: LayoutNode[] = [];

  /** A slider's fill: a strip along the bottom of its row, as long as the value. */
  function setFill(index: number): void {
    const bar = fills[index], state = items[index], { min, max } = state.item, box = state.box;
    if (!bar) return;
    const length = box.width * (state.value - min!) / (max! - min!);
    bar.visible = !state.hidden && length > 0;
    bar.x = box.x - group.x;
    bar.y = box.y - group.y + box.height - 3;
    if (length > 0) bar.width = length;
  }

  let layout: Layout;
  try {
    for (let i = 0; i < items.length; i++) {
      const background = group.addSprite({ texture, width: 1, height: 1, tint: item, layer });
      backgrounds.push(background);
      fills.push(items[i].item.kind === 'slider' ? group.addSprite({ texture, width: 1, height: 3, tint: fill, layer: layer + 1 }) : null);
      const label = group.addText({ font, text: items[i].text, size, layer: layer + 2, ...(colors.text === undefined ? {} : { tint: colors.text }) });
      labels.push(label);
      const text = textNode(label);
      texts.push(text);
      rows.push(layoutRow({
        padding, justify: 'center', align: 'center', minWidth: itemWidth,
        place(box, origin, visible) {
          background.visible = visible;
          const bar = fills[i];
          if (bar) bar.visible = visible;
          if (!visible) return;
          Object.assign(items[i].box, box);
          background.x = box.x - origin.x;
          background.y = box.y - origin.y;
          background.width = box.width;
          background.height = box.height;
          setFill(i);
        },
      }, [text]));
    }
    const root = layoutColumn({ gap, align: 'stretch', group }, rows);
    layout = createLayout(root, { width: options.width, height: options.height, alignX: 'center', alignY: 'center' });
    layout.update();
    group.visible = false;
  } catch (error) {
    group.remove();
    throw error;
  }

  const view: MenuView = {
    set(index, textChanged) {
      if (textChanged) layout.setText(texts[index], items[index].text);
      setFill(index);
    },
    paint(focused) {
      for (let i = 0; i < backgrounds.length; i++) backgrounds[i].tint = i === focused ? focus : item;
    },
    hide(index, hidden) { layout.setHidden(rows[index], hidden); },
    show(visible) {
      shown = visible;
      // A game may destroy the scene before the menu.
      if (group.alive) group.visible = visible;
    },
    resize(width, height) {
      layout.resize(width, height);
      view.layout();
    },
    layout() {
      // Placing the root group shows it, so a closed menu is hidden again.
      if (layout.update()) group.visible = shown;
    },
    destroy() {
      if (group.alive) group.remove();
    },
  };
  return view;
}
