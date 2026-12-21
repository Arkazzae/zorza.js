// The handles of a transform gizmo in its own frame, one unit long: what is drawn (line segments) and what a press
// meets (the same points, projected). A handle's points are built once, when the gizmo is made.

/** Which handle of a gizmo: an axis, a plane, the free one (centre, or a free rotation inside the rings), the outer ring. */
export type GizmoHandle = 'x' | 'y' | 'z' | 'xy' | 'yz' | 'zx' | 'free' | 'screen' | 'uniform';

/** What a drag changes, and so which handles a gizmo shows. */
export type GizmoMode = 'translate' | 'rotate' | 'scale';

export interface HandleShape {
  readonly name: GizmoHandle;
  /**
   * How a press meets it: its segments ('lines'), the inside of its square ('quad'), a disc about the centre ('disc'),
   * or anywhere inside the rings ('ball').
   */
  readonly hit: 'lines' | 'quad' | 'disc' | 'ball';
  /** Drawn and met facing the camera, not turned with the object. */
  readonly facing: boolean;
  /** The gizmo-frame axis it moves along or turns about, or the normal of its plane; −1 without one. */
  readonly axis: number;
  /** Line segments, two vertices of three floats each. */
  readonly segments: Float32Array;
  /** 'quad': its four corners. */
  readonly corners?: Float32Array;
  /** Linear RGBA. */
  readonly color: readonly number[];
}

const RED = [1, 0.05, 0.08, 1], GREEN = [0.1, 0.75, 0.1, 1], BLUE = [0.08, 0.3, 1, 1], WHITE = [0.8, 0.8, 0.8, 1];
const GREY = [0.35, 0.35, 0.35, 1];
const COLORS = [RED, GREEN, BLUE];
export const HIGHLIGHT: readonly number[] = [1, 0.75, 0.02, 1];

/** Radii and reaches, in gizmo lengths. */
export const AXIS_FROM = 0.15, PLANE_FROM = 0.28, PLANE_TO = 0.55, CENTRE = 0.1, SCREEN_RADIUS = 1.25;
export const RING_SEGMENTS = 64;

function axisPoint(out: number[], axis: number, along: number, side1 = 0, side2 = 0): void {
  const p = [0, 0, 0];
  p[axis] = along; p[(axis + 1) % 3] = side1; p[(axis + 2) % 3] = side2;
  out.push(p[0], p[1], p[2]);
}

function line(out: number[], a: readonly number[], b: readonly number[]): void {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2]);
}

/** The twelve edges of a cube of half side h about centre c. */
function cube(out: number[], c: readonly number[], h: number): void {
  for (let i = 0; i < 8; i++) {
    for (let bit = 1; bit < 8; bit <<= 1) {
      if (i & bit) continue;
      const j = i | bit;
      for (const k of [i, j]) out.push(c[0] + (k & 1 ? h : -h), c[1] + (k & 2 ? h : -h), c[2] + (k & 4 ? h : -h));
    }
  }
}

/** A square of half side h facing +Z. */
function square(out: number[], h: number): void {
  const p = [[-h, -h, 0], [h, -h, 0], [h, h, 0], [-h, h, 0]];
  for (let i = 0; i < 4; i++) line(out, p[i], p[(i + 1) % 4]);
}

/** A circle of radius r in the plane with normal `axis`. */
function ring(out: number[], axis: number, r: number): void {
  for (let i = 0; i < RING_SEGMENTS; i++) {
    for (const k of [i, i + 1]) {
      const a = (k % RING_SEGMENTS) * (2 * Math.PI / RING_SEGMENTS);
      axisPoint(out, axis, 0, Math.cos(a) * r, Math.sin(a) * r);
    }
  }
}

function shaft(axis: number, tip: 'arrow' | 'box'): Float32Array {
  const out: number[] = [];
  axisPoint(out, axis, AXIS_FROM);
  axisPoint(out, axis, 1);
  if (tip === 'arrow') {
    for (const [a, b] of [[0.06, 0], [-0.06, 0], [0, 0.06], [0, -0.06]]) {
      axisPoint(out, axis, 1);
      axisPoint(out, axis, 0.82, a, b);
    }
  } else {
    const c = [0, 0, 0];
    c[axis] = 1;
    cube(out, c, 0.07);
  }
  return new Float32Array(out);
}

/** The square handle of the plane with normal `axis`, between the other two axes. */
function plane(name: GizmoHandle, axis: number): HandleShape {
  const c: number[] = [], out: number[] = [];
  for (const [a, b] of [[PLANE_FROM, PLANE_FROM], [PLANE_TO, PLANE_FROM], [PLANE_TO, PLANE_TO], [PLANE_FROM, PLANE_TO]]) axisPoint(c, axis, 0, a, b);
  for (let i = 0; i < 4; i++) line(out, c.slice(i * 3, i * 3 + 3), c.slice(((i + 1) % 4) * 3, ((i + 1) % 4) * 3 + 3));
  return { name, hit: 'quad', facing: false, axis, segments: new Float32Array(out), corners: new Float32Array(c), color: COLORS[axis] };
}

function segments(build: (out: number[]) => void): Float32Array {
  const out: number[] = [];
  build(out);
  return new Float32Array(out);
}

/** The handles of `mode`, in the order a press prefers them when two are equally near. */
export function handleShapes(mode: GizmoMode): HandleShape[] {
  const names: readonly GizmoHandle[] = ['x', 'y', 'z'];
  if (mode === 'rotate') {
    return [
      ...names.map((name, axis): HandleShape => ({
        name, hit: 'lines', facing: false, axis, segments: segments((o) => ring(o, axis, 1)), color: COLORS[axis],
      })),
      { name: 'screen', hit: 'lines', facing: true, axis: 2, segments: segments((o) => ring(o, 2, SCREEN_RADIUS)), color: WHITE },
      { name: 'free', hit: 'ball', facing: true, axis: -1, segments: segments((o) => ring(o, 2, 0.98)), color: GREY },
    ];
  }
  const scale = mode === 'scale';
  const centre: HandleShape = {
    name: scale ? 'uniform' : 'free', hit: 'disc', facing: true, axis: -1,
    segments: segments((o) => { square(o, CENTRE); if (scale) square(o, CENTRE * 0.5); }), color: WHITE,
  };
  return [
    centre,
    plane('yz', 0), plane('zx', 1), plane('xy', 2),
    ...names.map((name, axis): HandleShape => ({
      name, hit: 'lines', facing: false, axis, segments: shaft(axis, scale ? 'box' : 'arrow'), color: COLORS[axis],
    })),
  ];
}
