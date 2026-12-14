// 2D outlines drawn with lines, Bézier curves and arcs, as three.js's Path and Shape are drawn, then sampled into the
// rings that outline and extrude take (outline.ts: an object with extractPoints or getPoints stands for a ring there).
// Load-time code, pure: it runs under Node and in a worker.
//
// A path is one ring. It starts where its first segment starts (the first moveTo, the start of an arc drawn first, or
// (0, 0) as three.js's), and every segment starts where the last one ended: an arc drawn after other segments is
// joined to the current point by a straight line, as on a canvas. Sampling takes a line's end, `divisions` points
// along a Bézier curve (equal steps of its parameter) and 2 · divisions along an arc, three.js's counts, so a shape
// drawn the same way in both gives the same points.

import { fail } from '../core/assert.ts';
import { count, finite, vec2Of, type Vec2Like } from './primitives.ts';

const TAU = Math.PI * 2;

/** A ring drawn as on a canvas (three.js's Path). Every drawing method returns the path, for chaining. */
export interface Path {
  /** Where the ring starts, when nothing has been drawn yet. Only once, before the first segment. */
  moveTo(x: number, y: number): this;
  /** A straight segment from the current point to (x, y). */
  lineTo(x: number, y: number): this;
  /** A quadratic Bézier segment with control point (cpX, cpY) to (x, y). */
  quadraticCurveTo(cpX: number, cpY: number, x: number, y: number): this;
  /** A cubic Bézier segment with two control points to (x, y). */
  bezierCurveTo(cp1X: number, cp1Y: number, cp2X: number, cp2Y: number, x: number, y: number): this;
  /** A circular arc round the current point plus (x, y), from `startAngle` to `endAngle` (radians, counter-clockwise from +x; `clockwise` the other way round). */
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, clockwise?: boolean): this;
  /** A circular arc round (x, y). */
  absarc(x: number, y: number, radius: number, startAngle: number, endAngle: number, clockwise?: boolean): this;
  /** An elliptic arc round the current point plus (x, y), its axes turned by `rotation`. */
  ellipse(x: number, y: number, xRadius: number, yRadius: number, startAngle: number, endAngle: number, clockwise?: boolean, rotation?: number): this;
  /** An elliptic arc round (x, y). */
  absellipse(x: number, y: number, xRadius: number, yRadius: number, startAngle: number, endAngle: number, clockwise?: boolean, rotation?: number): this;
  /** A straight segment back to the first point, which becomes the current point. */
  closePath(): this;
  /** The ring's points, each segment sampled (see the file's head); a point equal to the one before is left out. */
  getPoints(divisions?: number): [number, number][];
}

/** An outer ring and its holes (three.js's Shape): pass it to outline or extrude in place of the outer ring. */
export interface OutlineShape extends Path {
  /** The openings: paths, or rings of points. Push to it, as to three.js's `shape.holes`. */
  readonly holes: (Path | readonly Vec2Like[])[];
  /** The outer ring's points and each hole's, as getPoints samples them. */
  extractPoints(divisions?: number): { shape: [number, number][]; holes: [number, number][][] };
}

/** A drawn segment from the point before it: kind 0 a line, 1 a quadratic and 2 a cubic Bézier, 3 an elliptic arc. */
interface Segment {
  readonly kind: 0 | 1 | 2 | 3;
  /** Line and Bézier: control points then the end, x and y each. Arc: centre x, y, radii x, y, start, sweep, rotation. */
  readonly v: readonly number[];
}

/** Where an elliptic arc is at angle `a` from its start axis. */
function onEllipse(v: readonly number[], a: number): [number, number] {
  const [cx, cy, rx, ry, , , rotation] = v;
  // Exact quadrant endpoints keep a tangent line and its adjoining arc on the same vertex.
  const quadrant = a / (Math.PI / 2);
  const cardinal = Number.isSafeInteger(quadrant);
  const px = rx * (cardinal ? [1, 0, -1, 0][quadrant & 3] : Math.cos(a));
  const py = ry * (cardinal ? [0, 1, 0, -1][quadrant & 3] : Math.sin(a));
  if (rotation === 0) return [cx + px, cy + py];
  const c = Math.cos(rotation), s = Math.sin(rotation);
  return [cx + px * c - py * s, cy + px * s + py * c];
}

class Drawing implements OutlineShape {
  readonly holes: (Path | readonly Vec2Like[])[] = [];
  readonly #name: string;
  readonly #segments: Segment[] = [];
  #x = 0;
  #y = 0;
  /** The first point: the moveTo point, else the start of the first segment. */
  #x0 = 0;
  #y0 = 0;

  constructor(name: string) { this.#name = name; }

  #number(method: string, name: string, v: number): number {
    return finite(`${this.#name}.${method}`, name, v);
  }

  #to(kind: 0 | 1 | 2, v: number[]): this {
    if (this.#segments.length === 0) { this.#x0 = this.#x; this.#y0 = this.#y; }
    this.#segments.push({ kind, v });
    this.#x = v[v.length - 2];
    this.#y = v[v.length - 1];
    return this;
  }

  moveTo(x: number, y: number): this {
    this.#number('moveTo', 'x', x); this.#number('moveTo', 'y', y);
    if (this.#segments.length > 0) fail(`${this.#name}.moveTo: the path has segments already; it is one ring, so draw another ring as a hole`);
    this.#x = this.#x0 = x;
    this.#y = this.#y0 = y;
    return this;
  }

  lineTo(x: number, y: number): this {
    this.#number('lineTo', 'x', x); this.#number('lineTo', 'y', y);
    return this.#to(0, [x, y]);
  }

  quadraticCurveTo(cpX: number, cpY: number, x: number, y: number): this {
    const m = 'quadraticCurveTo';
    this.#number(m, 'cpX', cpX); this.#number(m, 'cpY', cpY); this.#number(m, 'x', x); this.#number(m, 'y', y);
    return this.#to(1, [cpX, cpY, x, y]);
  }

  bezierCurveTo(cp1X: number, cp1Y: number, cp2X: number, cp2Y: number, x: number, y: number): this {
    const m = 'bezierCurveTo';
    this.#number(m, 'cp1X', cp1X); this.#number(m, 'cp1Y', cp1Y); this.#number(m, 'cp2X', cp2X); this.#number(m, 'cp2Y', cp2Y);
    this.#number(m, 'x', x); this.#number(m, 'y', y);
    return this.#to(2, [cp1X, cp1Y, cp2X, cp2Y, x, y]);
  }

  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, clockwise = false): this {
    this.#number('arc', 'x', x); this.#number('arc', 'y', y);
    return this.#ellipse('arc', this.#x + x, this.#y + y, radius, radius, startAngle, endAngle, clockwise, 0);
  }

  absarc(x: number, y: number, radius: number, startAngle: number, endAngle: number, clockwise = false): this {
    return this.#ellipse('absarc', x, y, radius, radius, startAngle, endAngle, clockwise, 0);
  }

  ellipse(x: number, y: number, xRadius: number, yRadius: number, startAngle: number, endAngle: number, clockwise = false, rotation = 0): this {
    this.#number('ellipse', 'x', x); this.#number('ellipse', 'y', y);
    return this.#ellipse('ellipse', this.#x + x, this.#y + y, xRadius, yRadius, startAngle, endAngle, clockwise, rotation);
  }

  absellipse(x: number, y: number, xRadius: number, yRadius: number, startAngle: number, endAngle: number, clockwise = false, rotation = 0): this {
    return this.#ellipse('absellipse', x, y, xRadius, yRadius, startAngle, endAngle, clockwise, rotation);
  }

  /**
   * The sweep is the end angle less the start, brought into [0, 2π] by whole turns (or [−2π, 0] clockwise): equal
   * angles draw nothing, angles a non-zero number of turns apart a whole ellipse.
   */
  #ellipse(m: string, x: number, y: number, rx: number, ry: number, start: number, end: number, clockwise: boolean, rotation: number): this {
    this.#number(m, 'x', x); this.#number(m, 'y', y);
    this.#number(m, 'xRadius', rx); this.#number(m, 'yRadius', ry);
    this.#number(m, 'startAngle', start); this.#number(m, 'endAngle', end); this.#number(m, 'rotation', rotation);
    const delta = this.#number(m, 'sweep', end - start);
    let sweep = 0;
    if (Math.abs(delta) >= Number.EPSILON) {
      sweep = delta % TAU;
      if (sweep < 0) sweep += TAU;
      if (sweep < Number.EPSILON) sweep = TAU;
      if (clockwise === true) sweep = sweep === TAU ? -TAU : sweep - TAU;
    }
    const v = [x, y, rx, ry, start, sweep, rotation];
    const [sx, sy] = onEllipse(v, start);
    if (this.#segments.length === 0) {
      this.#x0 = sx; this.#y0 = sy;
    } else if (sx !== this.#x || sy !== this.#y) {
      this.#segments.push({ kind: 0, v: [sx, sy] });
    }
    this.#segments.push({ kind: 3, v });
    [this.#x, this.#y] = onEllipse(v, Math.abs(sweep) === TAU ? start : start + sweep);
    return this;
  }

  closePath(): this {
    if (this.#segments.length > 0 && (this.#x !== this.#x0 || this.#y !== this.#y0)) this.#to(0, [this.#x0, this.#y0]);
    return this;
  }

  getPoints(divisions = 12): [number, number][] {
    const d = count(`${this.#name}.getPoints`, 'divisions', divisions);
    const out: [number, number][] = [];
    if (this.#segments.length === 0) return out;
    let x = this.#x0, y = this.#y0;
    out.push([x, y]);
    const add = (px: number, py: number): void => {
      const last = out[out.length - 1];
      if (px !== last[0] || py !== last[1]) out.push([px, py]);
    };
    for (const { kind, v } of this.#segments) {
      if (kind === 0) {
        add(v[0], v[1]);
      } else if (kind === 3) {
        const steps = 2 * d;
        for (let i = 1; i <= steps; i++) add(...onEllipse(v, i === steps && Math.abs(v[5]) === TAU ? v[4] : v[4] + v[5] * (i / steps)));
      } else {
        for (let i = 1; i <= d; i++) {
          const t = i / d, s = 1 - t;
          if (kind === 1) {
            add(s * s * x + 2 * s * t * v[0] + t * t * v[2], s * s * y + 2 * s * t * v[1] + t * t * v[3]);
          } else {
            const a = s * s * s, b = 3 * s * s * t, c = 3 * s * t * t, e = t * t * t;
            add(a * x + b * v[0] + c * v[2] + e * v[4], a * y + b * v[1] + c * v[3] + e * v[5]);
          }
        }
      }
      // The next segment starts where this one ends as drawn, not where its last sample rounded to.
      if (kind === 3) [x, y] = onEllipse(v, Math.abs(v[5]) === TAU ? v[4] : v[4] + v[5]);
      else { x = v[v.length - 2]; y = v[v.length - 1]; }
    }
    return out;
  }

  extractPoints(divisions = 12): { shape: [number, number][]; holes: [number, number][][] } {
    const name = this.#name;
    return {
      shape: this.getPoints(divisions),
      holes: this.holes.map((h, k) => {
        if (Array.isArray(h)) return h.map((p, i) => vec2Of(`${name}.holes[${k}][${i}]`, p));
        if (h === null || typeof h !== 'object' || typeof (h as Path).getPoints !== 'function') {
          return fail(`${name}.extractPoints: holes[${k}] is neither a path nor an array of 2D points`);
        }
        return (h as Path).getPoints(divisions);
      }),
    };
  }
}

function drawn(name: string, points: readonly Vec2Like[] | undefined): Drawing {
  const d = new Drawing(name);
  if (points === undefined) return d;
  if (!Array.isArray(points)) fail(`${name}: points is not an array of 2D points`);
  points.forEach((p, i) => {
    const [x, y] = vec2Of(`${name}: points[${i}]`, p);
    if (i === 0) d.moveTo(x, y); else d.lineTo(x, y);
  });
  return d;
}

/** An empty path, or one through `points` (a moveTo to the first, then lines), as three.js's `new Path(points)`. */
export function path(points?: readonly Vec2Like[]): Path {
  return drawn('path', points);
}

/** An empty shape, or one through `points`, as three.js's `new Shape(points)`; push its openings to `holes`. */
export function shape(points?: readonly Vec2Like[]): OutlineShape {
  return drawn('shape', points);
}
