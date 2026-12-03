export type WorkShape2D =
  | { kind: 'box'; width: number; height: number }
  | { kind: 'circle'; radius: number };

export interface WorkBody2D {
  type: 'static' | 'kinematic' | 'dynamic';
  x: number;
  y: number;
  shape: WorkShape2D;
  angle?: number;
  sensor?: boolean;
  ccd?: boolean;
}

export interface WorkInput2D {
  move(index: number, x: number, y: number): void;
  velocity(index: number, x: number, y: number): void;
}

export interface WorkScene2D {
  name: 'stack' | 'pile' | 'sparse' | 'shared-x' | 'ccd';
  gravity: number;
  bodies: WorkBody2D[];
  input?: (tick: number, target: WorkInput2D) => void;
}

const box = (width: number, height: number): WorkShape2D => ({ kind: 'box', width, height });
const circle = (radius: number): WorkShape2D => ({ kind: 'circle', radius });

function stack(pile: boolean): WorkScene2D {
  const bodies: WorkBody2D[] = [{ type: 'static', x: 0, y: -0.5, shape: box(20, 1) }];
  const columns = pile ? 8 : 1, shape = box(0.5, 0.5);
  for (let i = 0; i < (pile ? 64 : 12); i++) {
    bodies.push({
      type: 'dynamic', shape,
      x: (i % columns - (columns - 1) / 2) * 0.58 + 0.003 * (i % 2),
      y: pile ? 0.27 + 0.54 * Math.floor(i / columns) : 0.255 + 0.505 * i,
    });
  }
  return { name: pile ? 'pile' : 'stack', gravity: -9.81, bodies };
}

function sensors(sharedX: boolean): WorkScene2D {
  const count = 192, width = sharedX ? 1 : 16, shape = circle(0.22);
  const bodies: WorkBody2D[] = [];
  for (let i = 0; i < count; i++) {
    bodies.push({ type: 'kinematic', x: i % width * 0.7, y: Math.floor(i / width) * 0.7, shape, sensor: true });
  }
  return {
    name: sharedX ? 'shared-x' : 'sparse', gravity: 0, bodies,
    input(tick, target) {
      const slot = tick % count, previous = (slot + count - 1) % count;
      target.move(previous, bodies[previous].x, bodies[previous].y);
      target.move(slot, bodies[slot].x, bodies[slot].y + 0.31);
    },
  };
}

function bullets(): WorkScene2D {
  const bodies: WorkBody2D[] = [], wall = box(0.01, 0.8), projectile = circle(0.05), count = 12;
  for (let i = 0; i < count; i++) {
    bodies.push(
      { type: 'static', x: 0, y: i, angle: i % 2 ? 0.12 : 0, shape: wall },
      { type: 'dynamic', x: -0.5, y: i, ccd: true, shape: projectile },
    );
  }
  return {
    name: 'ccd', gravity: 0, bodies,
    input(tick, target) {
      const lane = tick % count, body = lane * 2 + 1;
      target.move(body, -0.5, lane);
      target.velocity(body, 100, 0.8);
    },
  };
}

export function physicsScenes2D(): WorkScene2D[] {
  return [stack(false), stack(true), sensors(false), sensors(true), bullets()];
}
