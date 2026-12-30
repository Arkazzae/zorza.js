// SVG outlines as engine shapes, ready for outline and extrude: the `d` grammar of paths (SVG 1.1 § 8.3, arcs by the
// endpoint-to-centre conversion of appendix F.6), and a small reader of an SVG document's filled elements with their
// transforms (§ 7.6). Load-time code, pure: no DOM, so it runs under Node and in a worker. Entry `zorzajs/svg`.
//
// The reader is not a browser: no CSS style sheets, no viewBox scaling, no strokes, text or references. Coordinates
// are the document's user units. What it leaves out it lists.

import { fail } from '../core/assert.ts';
import { flattenCubic, nestContours, NEST_STEPS, type FillRule, type NestBudget, type Point } from './contours.ts';
import type { OutlineShape } from './shape.ts';

export type { FillRule, OutlineShape };

export interface SvgOptions {
  /** The furthest a flattened curve may lie from the true one, in the output's units. Default 0.1. */
  tolerance?: number;
  /** Negate y, so SVG's downward axis becomes the engine's upward one. Default true. */
  flipY?: boolean;
}

export interface SvgPathOptions extends SvgOptions {
  /** Default 'nonzero', SVG's. */
  fillRule?: FillRule;
}

/** One filled element of a document. */
export interface SvgElement {
  readonly element: 'path' | 'rect' | 'circle' | 'ellipse' | 'polygon';
  readonly id: string | null;
  /** The fill as written (`#f00`, `url(#g)`), inherited from its groups; null where none is set (SVG paints black). */
  readonly fill: string | null;
  readonly fillRule: FillRule;
  readonly shapes: OutlineShape[];
}

export interface SvgSkipped {
  readonly element: string;
  readonly id: string | null;
  readonly reason: string;
}

export interface SvgDocument {
  readonly elements: readonly SvgElement[];
  /** Everything that gives no shape, in document order; a skipped element's children are not listed again. */
  readonly skipped: readonly SvgSkipped[];
}

/** x' = a·x + c·y + e, y' = b·x + d·y + f (SVG's matrix(a b c d e f)). */
type Matrix = readonly [number, number, number, number, number, number];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
// For the whole document. A point costs about 120 bytes in the shapes returned and three times that while they are made,
// so this is some 120 MB kept and 400 MB at the peak: as much as one element was let ask for, and more than a page on
// a phone can give.
const MAX_POINTS = 1 << 20;
const TOO_MANY = 'raise the tolerance for curves, or simplify or split the file';
const MAX_DEPTH = 256;

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

/** What one document may ask for, whatever its elements: points of its contours, and the steps of nesting them. */
interface Budget extends NestBudget { points: number }

const budgetOf = (): Budget => ({ points: MAX_POINTS, steps: NEST_STEPS });

/** Collects contours drawn in local coordinates, as transformed points. */
class Pen {
  readonly contours: Point[][] = [];
  private readonly budget: Budget;
  private current: Point[] | null = null;
  /** The current point and the subpath's start, in local coordinates. */
  x = 0;
  y = 0;
  private startX = 0;
  private startY = 0;
  private readonly m: Matrix;
  private readonly tolerance: number;
  /** The most the matrix stretches a length, for the arc steps. */
  private readonly stretch: number;

  constructor(m: Matrix, tolerance: number, budget: Budget) {
    this.budget = budget;
    this.m = m;
    this.tolerance = tolerance;
    const [a, b, c, d] = m;
    const sum = a * a + b * b + c * c + d * d, det = a * d - b * c;
    this.stretch = Math.sqrt((sum + Math.sqrt(Math.max(0, sum * sum - 4 * det * det))) / 2);
  }

  private map(x: number, y: number): Point {
    const m = this.m;
    const px = m[0] * x + m[2] * y + m[4], py = m[1] * x + m[3] * y + m[5];
    if (!Number.isFinite(px) || !Number.isFinite(py)) fail('svg: a coordinate is not finite');
    return [px, py];
  }

  private grow(n: number): void {
    if ((this.budget.points -= n) < 0) fail(`svg: more than ${MAX_POINTS} points in the document; ${TOO_MANY}`);
  }

  move(x: number, y: number): void {
    this.current = null;
    this.x = this.startX = x;
    this.y = this.startY = y;
  }

  /** The open contour, begun at the current point if a command follows a close. */
  private contour(): Point[] {
    if (this.current === null) {
      this.current = [this.map(this.x, this.y)];
      this.contours.push(this.current);
      this.grow(1);
    }
    return this.current;
  }

  line(x: number, y: number): void {
    this.contour().push(this.map(x, y));
    this.grow(1);
    this.x = x;
    this.y = y;
  }

  cubic(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void {
    const out = this.contour(), before = out.length;
    flattenCubic(out, ...this.map(c1x, c1y), ...this.map(c2x, c2y), ...this.map(x, y), this.tolerance);
    this.grow(out.length - before);
    this.x = x;
    this.y = y;
  }

  quadratic(cx: number, cy: number, x: number, y: number): void {
    this.cubic((this.x + 2 * cx) / 3, (this.y + 2 * cy) / 3, (x + 2 * cx) / 3, (y + 2 * cy) / 3, x, y);
  }

  /** An elliptic arc of angle `sweep` round (cx, cy) from angle `start`, ending exactly at (x, y). */
  turn(cx: number, cy: number, rx: number, ry: number, rotation: number, start: number, sweep: number, x: number, y: number): void {
    const radius = Math.max(rx, ry) * this.stretch;
    const widest = 2 * Math.acos(Math.max(-1, 1 - this.tolerance / radius));
    const steps = Math.max(Math.ceil(Math.abs(sweep) / Math.min(widest, Math.PI / 2) - 1e-9), 1);
    if (!(steps <= MAX_POINTS)) fail(`svg: more than ${MAX_POINTS} points in the document; ${TOO_MANY}`);
    const c = Math.cos(rotation), s = Math.sin(rotation);
    for (let i = 1; i < steps; i++) {
      const a = start + sweep * i / steps, px = rx * Math.cos(a), py = ry * Math.sin(a);
      this.line(cx + c * px - s * py, cy + s * px + c * py);
    }
    this.line(x, y);
  }

  /** SVG's arc command: from the current point to (x, y) (appendix F.6, with its out-of-range corrections). */
  arc(rx: number, ry: number, degrees: number, large: boolean, sweepFlag: boolean, x: number, y: number): void {
    const x0 = this.x, y0 = this.y;
    if (x === x0 && y === y0) return;
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    if (rx === 0 || ry === 0) { this.line(x, y); return; }
    const rotation = degrees * Math.PI / 180, c = Math.cos(rotation), s = Math.sin(rotation);
    const hx = (x0 - x) / 2, hy = (y0 - y) / 2;
    const u = c * hx + s * hy, v = -s * hx + c * hy;
    const over = (u / rx) ** 2 + (v / ry) ** 2;
    if (over > 1) { rx *= Math.sqrt(over); ry *= Math.sqrt(over); }
    const denominator = (rx * v) ** 2 + (ry * u) ** 2;
    const k = (large === sweepFlag ? -1 : 1) * Math.sqrt(Math.max(0, ((rx * ry) ** 2 - denominator) / denominator));
    const cu = k * rx * v / ry, cv = -k * ry * u / rx;
    const cx = c * cu - s * cv + (x0 + x) / 2, cy = s * cu + c * cv + (y0 + y) / 2;
    const start = Math.atan2((v - cv) / ry, (u - cu) / rx);
    let sweep = Math.atan2((-v - cv) / ry, (-u - cu) / rx) - start;
    if (sweepFlag && sweep < 0) sweep += 2 * Math.PI;
    if (!sweepFlag && sweep > 0) sweep -= 2 * Math.PI;
    this.turn(cx, cy, rx, ry, rotation, start, sweep, x, y);
  }

  close(): void {
    this.current = null;
    this.x = this.startX;
    this.y = this.startY;
  }
}

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const SPACE = /[\s,]*/y;

/** Reads a `d` string into the pen. */
function drawPath(pen: Pen, d: string): void {
  let pos = 0;
  const skip = (): void => {
    SPACE.lastIndex = pos;
    SPACE.exec(d);
    pos = SPACE.lastIndex;
  };
  const bad = (what: string): never => fail(`svg path: expected ${what} at character ${pos} of "${d.length > 60 ? `${d.slice(0, 57)}...` : d}"`);
  const number = (): number => {
    skip();
    NUMBER.lastIndex = pos;
    const match = NUMBER.exec(d);
    if (match === null) return bad('a number');
    pos = NUMBER.lastIndex;
    return Number(match[0]);
  };
  const flag = (): boolean => {
    skip();
    const c = d[pos];
    if (c !== '0' && c !== '1') return bad('an arc flag (0 or 1)');
    pos++;
    return c === '1';
  };

  let command = '', previous = '';
  // The last control point, for the smooth commands.
  let cx = 0, cy = 0;
  for (;;) {
    skip();
    if (pos >= d.length) return;
    const letter = d[pos];
    if (/[a-zA-Z]/.test(letter)) {
      if (!'MmZzLlHhVvCcSsQqTtAa'.includes(letter)) bad('a path command');
      if (command === '' && letter !== 'M' && letter !== 'm') bad('a moveto first');
      command = letter;
      pos++;
    } else {
      // Numbers with no letter repeat the command; after a moveto they are linetos.
      if (command === '' || command === 'Z' || command === 'z') bad('a path command');
      command = command === 'M' ? 'L' : command === 'm' ? 'l' : command;
    }
    const upper = command.toUpperCase(), relative = command !== upper;
    const ox = relative ? pen.x : 0, oy = relative ? pen.y : 0;
    const px = (): number => ox + number(), py = (): number => oy + number();
    switch (upper) {
      case 'M': { const x = px(), y = py(); pen.move(x, y); break; }
      case 'L': { const x = px(), y = py(); pen.line(x, y); break; }
      case 'H': pen.line(px(), pen.y); break;
      case 'V': pen.line(pen.x, py()); break;
      case 'C':
      case 'S': {
        let ax = pen.x, ay = pen.y;
        if (upper === 'C') { ax = px(); ay = py(); } else if (previous === 'C' || previous === 'S') { ax = 2 * pen.x - cx; ay = 2 * pen.y - cy; }
        cx = px();
        cy = py();
        const x = px(), y = py();
        pen.cubic(ax, ay, cx, cy, x, y);
        break;
      }
      case 'Q':
      case 'T': {
        if (upper === 'Q') { cx = px(); cy = py(); }
        else if (previous === 'Q' || previous === 'T') { cx = 2 * pen.x - cx; cy = 2 * pen.y - cy; }
        else { cx = pen.x; cy = pen.y; }
        const x = px(), y = py();
        pen.quadratic(cx, cy, x, y);
        break;
      }
      case 'A': {
        const rx = number(), ry = number(), rotation = number(), large = flag(), sweep = flag();
        const x = px(), y = py();
        pen.arc(rx, ry, rotation, large, sweep, x, y);
        break;
      }
      default: pen.close();
    }
    previous = upper;
  }
}

function settings({ tolerance = 0.1, flipY = true }: SvgOptions): { tolerance: number; root: Matrix } {
  if (!Number.isFinite(tolerance) || tolerance <= 0) fail('svg: tolerance must be a positive number');
  return { tolerance, root: flipY ? [1, 0, 0, -1, 0, 0] : IDENTITY };
}

/**
 * The shapes a path's `d` string fills: one for each outer boundary, with its holes under `fillRule`; open subpaths
 * are closed, as filling closes them. Pass each to outline or extrude. Contours that cross one another or themselves
 * are not resolved, and extrude refuses them. A malformed string throws with the position.
 */
export function svgPathShapes(d: string, options: SvgPathOptions = {}): OutlineShape[] {
  const { tolerance, root } = settings(options);
  if (typeof d !== 'string') fail('svgPathShapes: d must be a string');
  const budget = budgetOf(), pen = new Pen(root, tolerance, budget);
  drawPath(pen, d);
  return nestContours(pen.contours, options.fillRule ?? 'nonzero', budget);
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, name: string) => {
    // Own keys only: the name is the file's, and `&constructor;` names no entity.
    if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : whole;
    const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

interface Tag {
  readonly name: string;
  readonly attributes: Map<string, string>;
  readonly closing: boolean;
  readonly empty: boolean;
}

/** The document's tags in order; comments, CDATA, processing instructions, the doctype and text are passed over. */
function* tags(svg: string): Generator<Tag> {
  const name = /[^\s/>=]+/y;
  const skipSpace = (at: number): number => {
    while (at < svg.length && /\s/.test(svg[at])) at++;
    return at;
  };
  for (let pos = svg.indexOf('<'); pos >= 0; pos = svg.indexOf('<', pos)) {
    const past = (close: string): number => {
      const at = svg.indexOf(close, pos);
      return at < 0 ? fail(`svg: unterminated markup at character ${pos}`) : at + close.length;
    };
    if (svg.startsWith('<!--', pos)) { pos = past('-->'); continue; }
    if (svg.startsWith('<![CDATA[', pos)) { pos = past(']]>'); continue; }
    if (svg.startsWith('<?', pos)) { pos = past('?>'); continue; }
    if (svg.startsWith('<!', pos)) {
      // A doctype may hold an internal subset in brackets.
      // The bracket is looked for up to the first > only: searching the whole text from each <! is quadratic.
      const close = svg.indexOf('>', pos), open = close < 0 ? -1 : svg.slice(pos, close).indexOf('[');
      if (open >= 0) pos = svg.indexOf(']', pos + open);
      if (pos < 0) fail('svg: unterminated doctype');
      pos = past('>');
      continue;
    }
    const closing = svg[pos + 1] === '/';
    name.lastIndex = pos + (closing ? 2 : 1);
    const found = name.exec(svg);
    if (found === null) fail(`svg: malformed tag at character ${pos}`);
    const attributes = new Map<string, string>();
    const malformed = (): never => fail(`svg: malformed <${found[0]}> at character ${pos}`);
    let at = skipSpace(name.lastIndex);
    for (;;) {
      name.lastIndex = at;
      const key = name.exec(svg);
      if (key === null) break;
      at = skipSpace(name.lastIndex);
      if (svg[at] !== '=') malformed();
      at = skipSpace(at + 1);
      const quote = svg[at];
      if (quote !== '"' && quote !== "'") malformed();
      const close = svg.indexOf(quote, at + 1);
      if (close < 0) malformed();
      attributes.set(key[0], decode(svg.slice(at + 1, close)));
      at = skipSpace(close + 1);
    }
    const empty = svg[at] === '/';
    if (empty) at++;
    if (svg[at] !== '>') malformed();
    pos = at + 1;
    yield { name: found[0].replace(/^svg:/, ''), attributes, closing, empty };
  }
}

/** A transform list (§ 7.6), applied left to right. */
function transform(list: string): Matrix {
  let m = IDENTITY;
  const call = /[\s,]*([a-zA-Z]+)\s*\(([^)]*)\)[\s,]*/y;
  while (call.lastIndex < list.length) {
    const found = call.exec(list);
    if (found === null) fail(`svg: malformed transform "${list}"`);
    const [, kind, body] = found;
    const v = body.trim().split(/[\s,]+/).map(Number);
    const count = (...allowed: number[]): void => {
      if (!allowed.includes(v.length) || !v.every(Number.isFinite)) fail(`svg: ${kind} takes ${allowed.join(' or ')} numbers, got "${body}"`);
    };
    let next: Matrix;
    const radians = v[0] * Math.PI / 180;
    if (kind === 'matrix') { count(6); next = [v[0], v[1], v[2], v[3], v[4], v[5]]; }
    else if (kind === 'translate') { count(1, 2); next = [1, 0, 0, 1, v[0], v[1] ?? 0]; }
    else if (kind === 'scale') { count(1, 2); next = [v[0], 0, 0, v[1] ?? v[0], 0, 0]; }
    else if (kind === 'skewX') { count(1); next = [1, 0, Math.tan(radians), 1, 0, 0]; }
    else if (kind === 'skewY') { count(1); next = [1, Math.tan(radians), 0, 1, 0, 0]; }
    else if (kind === 'rotate') {
      count(1, 3);
      const c = Math.cos(radians), s = Math.sin(radians), [, x = 0, y = 0] = v;
      next = [c, s, -s, c, x - c * x + s * y, y - s * x - c * y];
    } else fail(`svg: unknown transform "${kind}"`);
    m = multiply(m, next);
  }
  return m;
}

/** The declaration of `name` in the style attribute, the last of several. */
function declared(tag: Tag, name: string): string | undefined {
  let value: string | undefined;
  for (const declaration of tag.attributes.get('style')?.split(';') ?? []) {
    const colon = declaration.indexOf(':');
    if (declaration.slice(0, colon).trim() === name) value = declaration.slice(colon + 1).replace('!important', '').trim();
  }
  return value;
}

/** A presentation property: the style attribute's declaration, else the attribute. */
function property(tag: Tag, name: string): string | undefined {
  const value = declared(tag, name) ?? tag.attributes.get(name)?.trim();
  return value === 'inherit' ? undefined : value;
}

/** A length in user units; null where it needs a unit or a viewport this reader has none of. */
function length(tag: Tag, name: string, missing = 0): number | null {
  const value = tag.attributes.get(name)?.trim();
  if (value === undefined || value === 'auto') return missing;
  // Each digit can be read one way only: \d+\.?\d* tries every split of a run of digits that ends in something else.
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(px)?$/.exec(value);
  return match ? Number(match[1]) : null;
}

/** Draws a basic shape (§ 9) into the pen; a reason string where it draws nothing. */
function drawShape(pen: Pen, tag: Tag): string | null {
  const ring = (cx: number, cy: number, rx: number, ry: number): void => {
    pen.move(cx + rx, cy);
    pen.turn(cx, cy, rx, ry, 0, 0, 2 * Math.PI, cx + rx, cy);
    pen.close();
  };
  if (tag.name === 'path') {
    const d = tag.attributes.get('d');
    if (d === undefined || d.trim() === 'none') return 'no path data';
    drawPath(pen, d);
    return null;
  }
  if (tag.name === 'polygon') {
    const text = tag.attributes.get('points')?.trim() ?? '';
    const v = text === '' ? [] : text.split(/(?:\s*,\s*|\s+|(?<=[\d.])(?=-))/).map(Number);
    if (v.length % 2 !== 0 || !v.every(Number.isFinite)) fail(`svg: <polygon> points is not a list of coordinate pairs: "${text}"`);
    if (v.length < 6) return 'fewer than three points';
    pen.move(v[0], v[1]);
    for (let i = 2; i < v.length; i += 2) pen.line(v[i], v[i + 1]);
    pen.close();
    return null;
  }
  const units = 'a length with a unit other than px';
  if (tag.name === 'circle' || tag.name === 'ellipse') {
    const cx = length(tag, 'cx'), cy = length(tag, 'cy');
    const rx = length(tag, tag.name === 'circle' ? 'r' : 'rx'), ry = length(tag, tag.name === 'circle' ? 'r' : 'ry');
    if (cx === null || cy === null || rx === null || ry === null) return units;
    if (!(rx > 0 && ry > 0)) return 'no positive radius';
    ring(cx, cy, rx, ry);
    return null;
  }
  const x = length(tag, 'x'), y = length(tag, 'y'), w = length(tag, 'width'), h = length(tag, 'height');
  const givenX = length(tag, 'rx', -1), givenY = length(tag, 'ry', -1);
  if (x === null || y === null || w === null || h === null || givenX === null || givenY === null) return units;
  if (!(w > 0 && h > 0)) return 'no positive size';
  // One corner radius stands for both, and neither passes half its side.
  const rx = Math.min(givenX >= 0 ? givenX : Math.max(givenY, 0), w / 2), ry = Math.min(givenY >= 0 ? givenY : Math.max(givenX, 0), h / 2);
  if (rx === 0 || ry === 0) {
    pen.move(x, y);
    pen.line(x + w, y);
    pen.line(x + w, y + h);
    pen.line(x, y + h);
  } else {
    const quarter = Math.PI / 2;
    pen.move(x + rx, y);
    pen.line(x + w - rx, y);
    pen.turn(x + w - rx, y + ry, rx, ry, 0, -quarter, quarter, x + w, y + ry);
    pen.line(x + w, y + h - ry);
    pen.turn(x + w - rx, y + h - ry, rx, ry, 0, 0, quarter, x + w - rx, y + h);
    pen.line(x + rx, y + h);
    pen.turn(x + rx, y + h - ry, rx, ry, 0, quarter, quarter, x, y + h - ry);
    pen.line(x, y + ry);
    pen.turn(x + rx, y + ry, rx, ry, 0, 2 * quarter, quarter, x + rx, y);
  }
  pen.close();
  return null;
}

interface Scope {
  readonly name: string;
  readonly matrix: Matrix;
  readonly fill: string | null;
  readonly fillRule: FillRule;
  readonly visible: boolean;
  readonly skipped: boolean;
}

/**
 * Reads the filled `<path>`, `<rect>`, `<circle>`, `<ellipse>` and `<polygon>` elements of an SVG document, with the
 * transforms of the elements round them, inherited `fill` and `fill-rule` (attributes or `style`). Every other element
 * is listed in `skipped`, as is one with `fill="none"`, a hidden one or one with no area.
 */
export function svgShapes(svg: string, options: SvgOptions = {}): SvgDocument {
  const { tolerance, root } = settings(options);
  if (typeof svg !== 'string') fail('svgShapes: svg must be a string');
  const elements: SvgElement[] = [], skipped: SvgSkipped[] = [], budget = budgetOf();
  const open: Scope[] = [];
  let seen = false;
  for (const tag of tags(svg)) {
    if (tag.closing) {
      if (open.pop()?.name !== tag.name) fail(`svg: </${tag.name}> closes an element that is not open`);
      continue;
    }
    const parent: Scope = open.at(-1) ?? { name: '', matrix: root, fill: null, fillRule: 'nonzero', visible: true, skipped: false };
    if (!seen && tag.name !== 'svg') fail(`svg: the root element is <${tag.name}>, not <svg>`);
    const isRoot = !seen;
    seen = true;
    const id = tag.attributes.get('id') ?? null;
    const local = tag.attributes.get('transform')?.trim();
    const fill = property(tag, 'fill') ?? parent.fill;
    const rule = property(tag, 'fill-rule') ?? parent.fillRule;
    if (rule !== 'nonzero' && rule !== 'evenodd') fail(`svg: <${tag.name}> has fill-rule "${rule}"`);
    const visibility = property(tag, 'visibility');
    const scope: Scope = {
      name: tag.name, fill, fillRule: rule, matrix: local === undefined || local === 'none' ? parent.matrix : multiply(parent.matrix, transform(local)),
      visible: visibility === undefined ? parent.visible : visibility === 'visible', skipped: parent.skipped,
    };
    let reason: string | null = null, group = false;
    if (!parent.skipped) {
      const drawn = ['path', 'rect', 'circle', 'ellipse', 'polygon'].includes(tag.name);
      // CSS's transform has units and an origin that transform() does not read; on the root it only places the picture.
      const styled = isRoot ? undefined : declared(tag, 'transform');
      if (property(tag, 'display') === 'none') reason = 'display is none';
      else if (styled !== undefined && styled !== 'none') reason = 'a transform in style is not supported (use the transform attribute)';
      else if (isRoot || tag.name === 'g' || tag.name === 'a') group = true;
      else if (!drawn) reason = 'element not supported';
      else if (fill === 'none') reason = 'fill is none';
      else if (!scope.visible) reason = 'not visible';
      else {
        const pen = new Pen(scope.matrix, tolerance, budget);
        reason = drawShape(pen, tag);
        if (reason === null) {
          const shapes = nestContours(pen.contours, rule, budget);
          if (shapes.length === 0) reason = 'encloses no area';
          else elements.push({ element: tag.name as SvgElement['element'], id, fill, fillRule: rule, shapes });
        }
      }
      if (reason !== null) skipped.push({ element: tag.name, id, reason });
    }
    if (!tag.empty) {
      if (open.length === MAX_DEPTH) fail(`svg: elements nest deeper than ${MAX_DEPTH}`);
      // Only a group's children are read; an ignored attribute such as <title> inside a drawn element is not listed.
      open.push({ ...scope, skipped: !group });
    }
  }
  if (!seen) fail('svg: no <svg> element');
  if (open.length > 0) fail(`svg: <${open.at(-1)!.name}> is not closed`);
  return { elements, skipped };
}
