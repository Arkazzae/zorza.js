// The `zorzajs/ui` entry: menus, layout and localisation for a game's own interface. The HTML anchors and labels
// beside it are part of `zorzajs` and `zorzajs/2d` (createLabels, createLabels2D) and are not repeated here.

export { createLocale, type Catalogue, type Locale, type LocaleOptions, type PluralForms, type TextValues } from './locale.ts';
export {
  applyLayout, computeLayout, createLayout, layoutColumn, layoutNode, layoutRow, spriteNode, textNode,
  type Layout, type LayoutAlign, type LayoutBox, type LayoutNode, type LayoutNodeOptions, type LayoutOptions,
  type LayoutPlacement, type TextNodeOptions,
} from './layout.ts';
export {
  createMenu, type Menu, type MenuButton, type MenuChoice, type MenuItem, type MenuLabel, type MenuOptions, type MenuSlider,
} from './menu.ts';
export type { MenuColors, MenuViewOptions } from './menu-view.ts';
