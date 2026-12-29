// What the editing tests share: a scene on the fake WebGPU, a canvas of CSS pixels with a device pixel ratio that takes
// pointer and key events, and projection written from a camera's own numbers (eye, target, field of view), so the
// expected pixels do not come from the matrices the code under test reads.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneOptions } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { FakeCanvas, FakeTarget } from './fake-canvas.ts';
import { pickBox } from './pick-box.ts';

export type V = [number, number, number];
export const add = (a: ArrayLike<number>, b: ArrayLike<number>): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: ArrayLike<number>, b: ArrayLike<number>): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: ArrayLike<number>, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: ArrayLike<number>, b: ArrayLike<number>): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const unit = (a: ArrayLike<number>): V => mul(a, 1 / Math.hypot(a[0], a[1], a[2]));
export const axisAngle = (axis: ArrayLike<number>, angle: number): number[] => {
  const n = unit(axis), s = Math.sin(angle / 2);
  return [n[0] * s, n[1] * s, n[2] * s, Math.cos(angle / 2)];
};
export const qmul = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
export const rotate = (q: ArrayLike<number>, v: ArrayLike<number>): V => {
  const r = qmul(qmul(q, [v[0], v[1], v[2], 0]), [-q[0], -q[1], -q[2], q[3]]);
  return [r[0], r[1], r[2]];
};

export class EditingCanvasFake extends FakeCanvas {
  width = 1600;
  height = 1200;
  // The listeners of a GizmoCanvas take an Event, as HTMLElement's do; the fake dispatches plain objects.
  override addEventListener(type: string, fn: (event: Event) => void): void { super.addEventListener(type, fn as (e: object) => void); }
  override removeEventListener(type: string, fn: (event: Event) => void): void { super.removeEventListener(type, fn as (e: object) => void); }
  /** A CSS scale of the canvas or of a holder of it: its rectangle and the client coordinates grow by it. */
  scale = 1;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 10, top: 20, width: this.clientWidth * this.scale, height: this.clientHeight * this.scale };
  }
  /** A pointer event on the canvas at its CSS pixel (x, y). */
  send(type: string, x: number, y: number, more: Record<string, unknown> = {}): void {
    this.dispatch(type, { target: this, offsetX: x, offsetY: y, clientX: x * this.scale + 10, clientY: y * this.scale + 20, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : type === 'pointermove' ? 0 : 1, ...more });
  }
}

export interface CameraSpec {
  readonly eye: V;
  readonly target: V;
  readonly projection: 'perspective' | 'orthographic';
  readonly fovY: number;
  readonly height: number;
}

export const PERSPECTIVE: CameraSpec = { eye: [4, 3, 6], target: [0, 0, 0], projection: 'perspective', fovY: 0.8, height: 0 };
export const ORTHOGRAPHIC: CameraSpec = { eye: [4, 3, 6], target: [0, 0, 0], projection: 'orthographic', fovY: 0, height: 5 };

/** A view in CSS pixels of the canvas. */
export interface Area { x: number; y: number; width: number; height: number }
export const WHOLE: Area = { x: 0, y: 0, width: 800, height: 600 };

export function basis(spec: CameraSpec): { f: V; r: V; u: V } {
  const f = unit(sub(spec.target, spec.eye)), r = unit(cross(f, [0, 1, 0]));
  return { f, r, u: cross(r, f) };
}

export function project(spec: CameraSpec, area: Area, p: ArrayLike<number>): [number, number] {
  const { f, r, u } = basis(spec), v = sub(p, spec.eye);
  const half = spec.projection === 'perspective' ? Math.tan(spec.fovY / 2) * dot(v, f) : spec.height / 2;
  const x = dot(v, r) / (half * (area.width / area.height)), y = dot(v, u) / half;
  return [area.x + ((x + 1) / 2) * area.width, area.y + ((1 - y) / 2) * area.height];
}

/** World units a gizmo axis of `size` CSS pixels spans at world point p. */
export function gizmoLength(spec: CameraSpec, area: Area, p: ArrayLike<number>, size = 90): number {
  const { f } = basis(spec);
  const tall = spec.projection === 'perspective' ? 2 * Math.tan(spec.fovY / 2) * dot(sub(p, spec.eye), f) : spec.height;
  return (size * tall) / area.height;
}

export function meshes(): MeshDesc[] {
  return [
    { ...pickBox('box'), pick: true },
    { ...pickBox('sbox'), pick: true, stretch: true },
    pickBox('plain'),
    { ...buildMesh({ name: 'tri', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] }), pick: true },
  ];
}

export interface EditingRig {
  engine: Engine;
  scene: Scene;
  canvas: EditingCanvasFake;
  keys: FakeTarget & EventTarget;
  /** The fake GPU. */
  gpu: ReturnType<typeof installFakeWebGpu>;
  camera(spec: CameraSpec): Camera;
  frame(): void;
  close(): void;
}

let now = 0;

export async function editingRig(options: SceneOptions = {}, content: { statics?: unknown[] } = {}): Promise<EditingRig> {
  const gpu = installFakeWebGpu();
  const engine = await createEngine(gpu.canvas, { backend: 'webgpu' });
  const scene = await engine.createScene({ meshes: meshes(), ...(content as object) }, { lines: true, groups: true, ...options });
  const drawCamera = engine.createCamera();
  lookAt(drawCamera, 0, 0, 10, 0, 0, 0);
  return {
    engine, scene, gpu, canvas: new EditingCanvasFake(), keys: new FakeTarget() as FakeTarget & EventTarget,
    camera(spec) {
      const c = engine.createCamera({ projection: spec.projection, fovY: spec.fovY || 1, height: spec.height || 1 });
      lookAt(c, ...spec.eye, ...spec.target);
      return c;
    },
    frame() { now += 16; engine.frame(scene, drawCamera, now); },
    close() { engine.destroy(); gpu.restore(); },
  };
}
