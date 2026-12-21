// Rows and columns for a game's interface (the `zorzajs/ui` entry). The boxes are computed as plain data first
// (computeLayout, no renderer), then each node's `place` writes them to 2D sprites, text labels and groups. A Layout
// computes again only after a viewport resize, a text change or a change of what is hidden, never per frame.
// Coordinates are those of the 2D scene: +x right, +y down.

import { fail } from '../core/assert.ts';
import type { Group2D, Sprite2D } from '../2d/sprite-objects.ts';
import type { Text2D } from '../2d/text-types.ts';

export interface LayoutBox { x: number; y: number; width: number; height: number }
export type LayoutAlign = 'start' | 'center' | 'end';

/** A node: a leaf with a size, or a row or column of children. */
export interface LayoutNode {
  /** How children are placed. A node with children defaults to `column`. */
  direction?: 'row' | 'column';
  children?: readonly LayoutNode[];
  /** Space inside the box on all four sides. @default 0 */
  padding?: number;
  /** Space between neighbouring visible children. @default 0 */
  gap?: number;
  /** Where children sit across the direction; `stretch` gives them the whole inner size. @default 'start' */
  align?: LayoutAlign | 'stretch';
  /** Where children sit along the direction when the box is larger than they need. @default 'start' */
  justify?: LayoutAlign;
  /** A fixed size; without it a leaf asks `measure` and a container fits its children. */
  width?: number;
  height?: number;
  /** The box is at least this wide. @default 0 */
  minWidth?: number;
  /** Takes no space, and its items are hidden. Change it with Layout.setHidden. */
  hidden?: boolean;
  /** The leaf's own size, asked at each computation. */
  measure?: () => { width: number; height: number };
  /** Writes the computed box to whatever the node draws; `origin` is the position of the enclosing group. */
  place?: (box: Readonly<LayoutBox>, origin: Readonly<{ x: number; y: number }>, shown: boolean) => void;
  /** A group that holds the node's items and its descendants'; it moves to the box's corner. */
  group?: Group2D;
  /** The box from the last computation, in the area's coordinates. */
  readonly box: LayoutBox;
}

export type LayoutNodeOptions = Omit<LayoutNode, 'box'>;

/** Makes a node from its options. */
export function layoutNode(options: LayoutNodeOptions = {}): LayoutNode {
  return { ...options, box: { x: 0, y: 0, width: 0, height: 0 } };
}

export function layoutRow(options: LayoutNodeOptions, children: readonly LayoutNode[]): LayoutNode {
  return layoutNode({ ...options, direction: 'row', children });
}

export function layoutColumn(options: LayoutNodeOptions, children: readonly LayoutNode[]): LayoutNode {
  return layoutNode({ ...options, direction: 'column', children });
}

const size = (v: number | undefined, what: string): void => {
  if (v !== undefined && !(v >= 0 && v < Infinity)) fail(`ui layout: ${what} must be a finite number of 0 or more`);
};
const ALIGNS: readonly unknown[] = [undefined, 'start', 'center', 'end'];

function check(node: LayoutNode, seen: Set<LayoutNode>): void {
  if (seen.has(node)) fail('ui layout: a node appears twice in the tree');
  seen.add(node);
  size(node.padding, 'padding');
  size(node.gap, 'gap');
  size(node.width, 'width');
  size(node.height, 'height');
  size(node.minWidth, 'minWidth');
  if (node.direction !== undefined && node.direction !== 'row' && node.direction !== 'column') {
    fail('ui layout: direction must be row or column');
  }
  if (node.align !== 'stretch' && !ALIGNS.includes(node.align)) fail('ui layout: align must be start, center, end or stretch');
  if (!ALIGNS.includes(node.justify)) fail('ui layout: justify must be start, center or end');
  for (const child of node.children ?? []) check(child, seen);
}

const factor = (align: LayoutAlign | undefined): number => align === 'center' ? 0.5 : align === 'end' ? 1 : 0;

/** Writes each visible node's own size into its box, children first. */
function measureNode(node: LayoutNode): void {
  const box = node.box, children = node.children;
  let width = 0, height = 0;
  if (children) {
    const row = node.direction === 'row', gap = node.gap ?? 0;
    let along = 0, across = 0, shown = 0;
    for (const child of children) {
      if (child.hidden) continue;
      measureNode(child);
      const c = child.box;
      along += (row ? c.width : c.height) + (shown++ ? gap : 0);
      across = Math.max(across, row ? c.height : c.width);
    }
    const pad = 2 * (node.padding ?? 0);
    width = (row ? along : across) + pad;
    height = (row ? across : along) + pad;
  } else if (node.measure && (node.width === undefined || node.height === undefined)) {
    ({ width, height } = node.measure());
    size(width, 'a measured width');
    size(height, 'a measured height');
  }
  box.width = node.width ?? Math.max(width, node.minWidth ?? 0);
  box.height = node.height ?? height;
}

function arrange(node: LayoutNode): void {
  const children = node.children;
  if (!children) return;
  const box = node.box, row = node.direction === 'row', gap = node.gap ?? 0, pad = node.padding ?? 0;
  let used = 0, shown = 0;
  for (const child of children) if (!child.hidden) used += (row ? child.box.width : child.box.height) + (shown++ ? gap : 0);
  const innerAlong = (row ? box.width : box.height) - 2 * pad, innerAcross = (row ? box.height : box.width) - 2 * pad;
  let at = (row ? box.x : box.y) + pad + Math.max(0, innerAlong - used) * factor(node.justify);
  for (const child of children) {
    if (child.hidden) continue;
    const c = child.box;
    if (node.align === 'stretch' && (row ? child.height : child.width) === undefined) {
      if (row) c.height = Math.max(0, innerAcross);
      else c.width = Math.max(0, innerAcross);
    }
    const across = (row ? box.y : box.x) + pad +
      (innerAcross - (row ? c.height : c.width)) * factor(node.align === 'stretch' ? 'start' : node.align);
    c.x = row ? at : across;
    c.y = row ? across : at;
    at += (row ? c.width : c.height) + gap;
    arrange(child);
  }
}

export interface LayoutPlacement {
  /** Where the root sits in the area. @default 'start' */
  alignX?: LayoutAlign;
  alignY?: LayoutAlign;
}

/** Computes the boxes of a tree inside an area, without touching anything that draws. A hidden node keeps its old box. */
export function computeLayout(root: LayoutNode, area: Readonly<LayoutBox>, placement: LayoutPlacement = {}): void {
  if (root.hidden) return;
  measureNode(root);
  const box = root.box;
  box.x = area.x + (area.width - box.width) * factor(placement.alignX);
  box.y = area.y + (area.height - box.height) * factor(placement.alignY);
  arrange(root);
}

const ZERO = { x: 0, y: 0 };

/** Writes computed boxes to the nodes' groups and items. A group's descendants are placed relative to its corner. */
export function applyLayout(node: LayoutNode, origin: Readonly<{ x: number; y: number }> = ZERO, shown = true): void {
  shown &&= !node.hidden;
  let inner = origin;
  const group = node.group;
  if (group) {
    group.visible = shown;
    if (shown) {
      group.x = node.box.x - origin.x;
      group.y = node.box.y - origin.y;
      inner = node.box;
    }
  }
  node.place?.(node.box, inner, shown);
  for (const child of node.children ?? []) applyLayout(child, inner, shown);
}

export interface LayoutOptions extends LayoutPlacement {
  /** The rectangle the root is aligned in, usually the viewport in UI units. */
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface Layout {
  readonly root: LayoutNode;
  /** A new viewport size. The same size again changes nothing. */
  resize(width: number, height: number): void;
  /** Shows or hides a node and everything in it. */
  setHidden(node: LayoutNode, hidden: boolean): void;
  /** Changes the text of a textNode. The same text again changes nothing. */
  setText(node: LayoutNode, text: string): void;
  /** Marks the layout stale after changing a node's options directly. */
  invalidate(): void;
  /** Computes and applies the boxes if something changed, and says whether it did. */
  update(): boolean;
}

/** A layout that recomputes only when told something changed. The first update() places everything. */
export function createLayout(root: LayoutNode, options: LayoutOptions): Layout {
  check(root, new Set());
  const area = { x: options.x ?? 0, y: options.y ?? 0, width: options.width, height: options.height };
  const resizeCheck = (width: number, height: number): void => {
    size(width, 'the area width');
    size(height, 'the area height');
  };
  resizeCheck(area.width, area.height);
  const placement = { alignX: options.alignX, alignY: options.alignY };
  if (!ALIGNS.includes(placement.alignX) || !ALIGNS.includes(placement.alignY)) {
    fail('ui layout: alignX and alignY must be start, center or end');
  }
  let stale = true;
  return {
    root,
    resize(width, height) {
      resizeCheck(width, height);
      if (width === area.width && height === area.height) return;
      area.width = width;
      area.height = height;
      stale = true;
    },
    setHidden(node, hidden) {
      if (!!node.hidden === hidden) return;
      node.hidden = hidden;
      stale = true;
    },
    setText(node, text) {
      const label = texts.get(node);
      if (!label) fail('ui layout: setText needs a textNode');
      if (label.shown === text) return;
      label.text.text = text;
      label.shown = text;
      stale = true;
    },
    invalidate() { stale = true; },
    update() {
      if (!stale) return false;
      computeLayout(root, area, placement);
      applyLayout(root);
      stale = false;
      return true;
    },
  };
}

/** A sprite leaf. Its size at this call is its own size; a stretched box resizes it. */
export function spriteNode(sprite: Sprite2D, options: LayoutNodeOptions = {}): LayoutNode {
  const width = options.width ?? sprite.width, height = options.height ?? sprite.height;
  return layoutNode({
    ...options, width, height,
    place(box, origin, shown) {
      sprite.visible = shown;
      if (!shown) return;
      sprite.width = box.width;
      sprite.height = box.height;
      sprite.x = box.x - origin.x + sprite.anchorX * box.width;
      sprite.y = box.y - origin.y + sprite.anchorY * box.height;
    },
  });
}

export interface TextNodeOptions extends LayoutNodeOptions {
  /** Where the text sits in a box wider than the text. @default 'start' */
  textAlign?: LayoutAlign;
  /** The label's anchor, which must repeat what addText was given. @default 0 */
  anchorX?: number;
  anchorY?: number;
}

const texts = new WeakMap<LayoutNode, { text: Text2D; shown: string }>();

/** A text label leaf, sized by its text. The text is centred vertically in a taller box. */
export function textNode(text: Text2D, options: TextNodeOptions = {}): LayoutNode {
  const { textAlign, anchorX = 0, anchorY = 0, ...rest } = options;
  const measured = { width: 0, height: 0 };
  const node = layoutNode({
    ...rest,
    measure: () => text.measure(measured),
    place(box, origin, shown) {
      text.visible = shown;
      if (!shown) return;
      // A fixed or stretched box is not measured, so the block's size is read here.
      text.measure(measured);
      text.x = box.x - origin.x + (box.width - measured.width) * factor(textAlign) + anchorX * measured.width;
      text.y = box.y - origin.y + (box.height - measured.height) * 0.5 + anchorY * measured.height;
    },
  });
  texts.set(node, { text, shown: text.text });
  return node;
}
