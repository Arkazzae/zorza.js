// The analytic cases: a camera 5 units up +z looking at the origin, splats placed so that their answer is known, and
// a surface facing it or slanted through a splat.

import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { readSplatPly, type SplatScene } from './ply.ts';
import type { Surface } from './reference.ts';
import type { SplatView, TriangleData } from './renderer.ts';
import { createSource, writeSplatPly } from './synthetic.ts';

export const SIZE = 256;
const EYE = 5, TAN = 0.4, NEAR = 0.05;
/** World units per pixel at the origin's depth. */
const PIXEL = 2 * EYE * TAN / SIZE;
const WALL = [0.2, 0.4, 0.6] as const;

export interface Splat {
  readonly at: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly opacity: number;
  /** Standard deviations in pixels at the origin's depth. */
  readonly sigma: readonly [number, number, number];
  /** Radians about the view axis. */
  readonly turn?: number;
}

export interface Case {
  readonly name: string;
  readonly scene: SplatScene;
  readonly view: SplatView;
  readonly triangles: TriangleData;
  readonly surface: Surface | null;
  /** Splat indices back to front. */
  readonly order: Uint32Array<ArrayBuffer>;
  readonly skip: (x: number, y: number) => boolean;
}

export function sceneOf(splats: readonly Splat[]): SplatScene {
  const source = createSource(splats.length);
  splats.forEach((s, i) => {
    source.positions.set(s.at, i * 3);
    source.colors.set(s.color, i * 3);
    source.opacities[i] = s.opacity;
    source.scales.set(s.sigma.map((v) => v * PIXEL), i * 3);
    source.rotations.set([Math.cos((s.turn ?? 0) / 2), 0, 0, Math.sin((s.turn ?? 0) / 2)], i * 4);
  });
  return readSplatPly(writeSplatPly(source), { maxSplats: splats.length });
}

export function cameraView(blur: number): SplatView {
  const camera = createCamera({ fovY: 2 * Math.atan(TAN), near: NEAR });
  lookAt(camera, 0, 0, EYE, 0, 0, 0);
  updateCamera(camera, 1);
  return { viewProj: camera.viewProj as Float32Array, near: NEAR, blur, background: [0, 0, 0] };
}

/** The plane z = z0 + slope * x, large enough to fill the view. */
function wall(z0: number, slope: number): { triangles: TriangleData; surface: Surface } {
  const corners = [[-6, -6], [6, -6], [6, 6], [-6, -6], [6, 6], [-6, 6]];
  const triangles = new Float32Array(corners.flatMap(([x, y]) => [x, y, z0 + slope * x, ...WALL]));
  // A pixel's ray has x = ndc_x * TAN * depth, and depth = EYE - z.
  const depth = (x: number): number => (EYE - z0) / (1 + slope * (2 * x / SIZE - 1) * TAN);
  return { triangles, surface: { color: WALL, depth } };
}

// The centre of pixel (128, 128): half a pixel right of and below the view axis, at depth EYE - z.
const centre = (z: number, dx = 0): [number, number, number] => [(0.5 + dx) * PIXEL * (EYE - z) / EYE, -0.5 * PIXEL * (EYE - z) / EYE, z];
const RED = [0.9, 0.1, 0.1] as const, GREEN = [0.1, 0.8, 0.2] as const;
const round = (z: number, color: readonly [number, number, number] = RED, opacity = 0.6, dx = 0): Splat => ({ at: centre(z, dx), color, opacity, sigma: [14, 14, 14] });

export function analyticCases(): Case[] {
  const make = (name: string, splats: readonly Splat[], order: number[], plane?: [number, number]): Case => {
    const w = plane ? wall(...plane) : null;
    // Where the plane crosses a splat at the origin's depth, a pixel either side of the cut may fall either way.
    let skip = (_x: number, _y: number): boolean => false;
    if (plane && plane[1] !== 0) {
      const edge = splats[0].at;
      const depth = EYE - edge[2];
      const ndc = ((EYE - plane[0]) / depth - 1) / (plane[1] * TAN);
      skip = (x) => Math.abs(x - (ndc + 1) * SIZE / 2) < 1;
    }
    return {
      name, scene: sceneOf(splats), view: cameraView(0), triangles: w?.triangles ?? new Float32Array(0),
      surface: w?.surface ?? null, order: new Uint32Array(order), skip,
    };
  };
  return [
    make('one splat', [round(0)], [0]),
    make('one anisotropic turned splat', [{ at: centre(0), color: GREEN, opacity: 0.9, sigma: [30, 6, 6], turn: 0.5 }], [0]),
    make('two overlapping, red behind green', [round(0, RED, 0.6, -10), round(0.5, GREEN, 0.5, 10)], [0, 1]),
    make('behind a wall', [round(-0.5)], [0], [0, 0]),
    make('in front of a wall', [round(0.5)], [0], [0, 0]),
    make('centre just in front of a facing wall', [{ ...round(0.001), sigma: [14, 14, 40] }], [0], [0, 0]),
    make('centre just behind a facing wall', [{ ...round(-0.001), sigma: [14, 14, 40] }], [0], [0, 0]),
    make('crossing a slanted wall', [round(0)], [0], [0, 0.6]),
  ];
}
