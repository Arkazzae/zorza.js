import { support, type Solid } from './overlap.ts';
import type { Container } from './scenes.ts';

export interface BodyLoss {
  throughFloor: number;
  sunkIntoFloor: number;
  throughWall: number;
  overWall: number;
  fellOff: number;
}

/** Height of the last outward centre crossing, cleared when the centre re-enters. */
export function wallExitHeight(
  innerHalf: number, last: number, previous: ArrayLike<number>, current: ArrayLike<number>, offset = 0,
): number {
  const x = current[0], y = current[1], z = current[2];
  if (Math.abs(x) <= innerHalf && Math.abs(z) <= innerHalf) return NaN;
  if (!Number.isNaN(last)) return last;
  const px = previous[offset], py = previous[offset + 1], pz = previous[offset + 2];
  if (Math.abs(px) > innerHalf || Math.abs(pz) > innerHalf) return py;
  const tx = Math.abs(x) > innerHalf ? (Math.sign(x) * innerHalf - px) / (x - px) : Infinity;
  const tz = Math.abs(z) > innerHalf ? (Math.sign(z) * innerHalf - pz) / (z - pz) : Infinity;
  const t = Math.max(0, Math.min(1, tx, tz));
  return py + t * (y - py);
}

/** A shape has cleared an exterior face only after its whole projection passes that face. */
function beyondFace(body: Solid, half: number): boolean {
  const [x, , z] = body.c;
  return (Math.abs(x) > half && support(body, -Math.sign(x), 0, 0) < -half)
    || (Math.abs(z) > half && support(body, 0, 0, -Math.sign(z)) < -half);
}

export function classifyBodyLoss(body: Solid, container: Container, exitHeight: number): keyof BodyLoss | null {
  if (beyondFace(body, container.floorHalf)) return 'fellOff';
  if (support(body, 0, 1, 0) < container.floorTop) return 'throughFloor';
  const wall = container.wall;
  if (wall && beyondFace(body, wall.outerHalf)) return exitHeight >= wall.top ? 'overWall' : 'throughWall';
  return body.c[1] < container.floorTop ? 'sunkIntoFloor' : null;
}

export function lateralLoss(loss: BodyLoss): number {
  return loss.throughWall + loss.overWall + loss.fellOff;
}
