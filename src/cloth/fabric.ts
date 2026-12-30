// What a cloth is made of, in the units of a textile laboratory. The solver turns them into compliances for a net of any
// spacing, so that a coarse and a fine net of one fabric hang and swing alike.

import { fail } from '../core/assert.ts';

/** Each field has its unit, what more of it does, and values to go by. Weigh and pull a sample, or start from `fabrics`. */
export interface Fabric {
  /** Mass of a square metre, kg/m². Heavy cloth hangs straighter and the wind moves it less. Voile 0.05, cotton 0.15, a wool blanket 0.4, a rubber sheet 1.2. */
  readonly density: number;
  /** Pull that makes a strip one metre wide twice as long down the net, N/m. More of it stretches less. Cotton 2500. */
  readonly warp: number;
  /** The same across the net, N/m. Most cloth is woven a little softer this way. Cotton 1500. */
  readonly weft: number;
  /** The same on the bias, along the diagonal of the threads, N/m. Less of it falls in softer folds. Cotton 40, stiff canvas 250, paper 9000. */
  readonly shear: number;
  /** Resistance to bending, N·m: the moment that bends a strip one metre wide to a radius of one metre. More of it makes wider folds. Voile 3e-6, cotton 1e-5, wool 5e-5. */
  readonly bend: number;
  /** Share of its made shape that bending works towards, 0 to 1. 0 wants to be flat, 1 keeps every pleat and crease that its rest points have. */
  readonly crease: number;
  /** How many times softer it is when pushed together than when pulled, 1 or more. Real threads give way by buckling finer than a net can show. Cotton 30, rubber 3. */
  readonly buckle: number;
  /** How much of a wind across the cloth presses on it, a coefficient without a unit. A closed sheet has 1.5 to 1.8, a loose weave lets air pass and has 1.1. */
  readonly drag: number;
  /** How much of a wind along the cloth pulls it with it, a coefficient without a unit. It is small, 0.02, and makes a long flag tremble. */
  readonly skim: number;
  /** Depth of the layer of air on each square metre that swings along with the cloth, m. More of it makes light cloth float and swing slowly. 0.06 weighs as much as voile itself, and does nothing to a drape. */
  readonly carried: number;
  /** Friction between the threads, 1/s: the rate at which neighbours take on the same speed. More of it stops ripples and leaves the swing of the whole. Voile 7, wool 16. */
  readonly inner: number;
  /** Rate at which all motion is lost, 1/s. More of it brings the whole cloth to rest sooner. 0.12 is hardly seen. */
  readonly damping: number;
  /** Coefficient of friction on bodies and walls, without a unit. More of it clings longer to who walks through. Voile 0.25, wool 0.55. */
  readonly friction: number;
}

const cotton: Fabric = {
  density: 0.15, warp: 2500, weft: 1500, shear: 40, bend: 1.2e-5, crease: 0.9, buckle: 30, drag: 1.5, skim: 0.02, carried: 0.06, inner: 9, damping: 0.12, friction: 0.35,
};

/** Fabrics to start from. */
export const fabrics = {
  voile: { ...cotton, density: 0.055, warp: 1200, weft: 900, shear: 12, bend: 3e-6, buckle: 60, drag: 1.1, carried: 0.07, inner: 7, friction: 0.25 },
  cotton,
  /** Heavy curtains, such as velvet or a lined drape. */
  drape: { ...cotton, density: 0.42, warp: 4000, weft: 3000, shear: 90, bend: 6e-5, buckle: 15, inner: 14, friction: 0.45 },
  wool: { ...cotton, density: 0.4, warp: 2000, weft: 1500, shear: 70, bend: 5e-5, buckle: 15, inner: 16, friction: 0.55 },
  coat: { ...cotton, density: 0.65, warp: 5000, weft: 4000, shear: 300, bend: 4e-4, buckle: 5, inner: 20, damping: 0.25, friction: 0.5 },
  rubber: { ...cotton, density: 1.1, warp: 6000, weft: 6000, shear: 1500, bend: 6e-4, buckle: 3, drag: 1.7, inner: 18, damping: 0.2, friction: 0.7 },
  canvas: { ...cotton, density: 0.38, warp: 6000, weft: 5000, shear: 250, bend: 1.5e-4, buckle: 8, drag: 1.7, inner: 12, friction: 0.45 },
  bunting: { ...cotton, density: 0.1, shear: 25, bend: 7e-6, drag: 1.4 },
  paper: { ...cotton, density: 0.18, warp: 20000, weft: 20000, shear: 9000, bend: 4e-3, buckle: 1, drag: 1.7, inner: 25, damping: 0.5 },
} as const satisfies Record<string, Fabric>;

/** Checks the physical parameters before they enter the solver. */
export function checkFabric(fabric: Fabric): void {
  for (const key of ['density', 'warp', 'weft', 'shear'] as const) {
    if (!(fabric[key] > 0 && fabric[key] < Infinity)) fail(`cloth: fabric ${key} must be finite and positive, got ${fabric[key]}`);
  }
  for (const key of ['bend', 'drag', 'skim', 'carried', 'inner', 'damping', 'friction'] as const) {
    if (!(fabric[key] >= 0 && fabric[key] < Infinity)) fail(`cloth: fabric ${key} must be finite and non-negative, got ${fabric[key]}`);
  }
  if (!(fabric.crease >= 0 && fabric.crease <= 1)) fail(`cloth: fabric crease must lie between 0 and 1, got ${fabric.crease}`);
  if (!(fabric.buckle >= 1 && fabric.buckle < Infinity)) fail(`cloth: fabric buckle must be finite and at least 1, got ${fabric.buckle}`);
}
