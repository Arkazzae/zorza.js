// All queries use the world's argument buffer and caller-owned results. Nothing imports the physics engine at runtime.
import type { PointHit, QueryFilterOptions, RayHit } from '../physics/queries.ts';
import type { World } from '../physics/world.ts';
import type { Cloth } from './cloth.ts';
import type { Numbers } from './numbers.ts';
import type { Net } from './solve.ts';

/** One-way contacts with the colliders of a physics world. */
export interface PhysicsOptions {
  /** Cloth meets these colliders in their current poses. Step the physics world first. */
  readonly world?: World;
  /** Which colliders cloth meets. @default { excludeDynamic: true } */
  readonly filter?: QueryFilterOptions;
}

/** Write the sphere of a net's bounds directly to the query arguments. */
function sphere(a: Float64Array, b: Float64Array, thickness: number, speed: number, dt: number, moving: boolean): void {
  const dx = b[3] - b[0], dy = b[4] - b[1], dz = b[5] - b[2];
  a[0] = b[0] + dx / 2; a[1] = b[1] + dy / 2; a[2] = b[2] + dz / 2;
  a[3] = 0.5 * Math.sqrt(dx * dx + dy * dy + dz * dz) + thickness + (moving ? 0.3 : 0.05 + speed * dt);
}

/** A point queried at least 5 cm past its thickness can reuse an empty result until it has moved 1 cm.
 * Refresh after at most 30 steps, staggered across the net. Moving colliders must always be tested afresh. */
export class ClearPoints {
  readonly position: Float64Array;
  readonly left: Uint8Array;
  moving = false;
  net = -1;

  constructor(count: number) {
    this.position = new Float64Array(3 * count);
    this.left = new Uint8Array(count);
  }
}

/** Query scratch shared by all the nets of one cloth world. */
export class PhysicsContacts {
  private readonly world: World;
  private readonly filter: QueryFilterOptions;
  private readonly moving: QueryFilterOptions = { excludeStatic: true };
  private readonly candidates: Int32Array;
  private readonly close: PointHit = { hit: false, collider: 0, body: null, distance: 0, point: new Float64Array(3), normal: new Float64Array(3), inside: false };
  private readonly ray: RayHit = { hit: false, collider: 0, body: null, distance: 0, point: new Float64Array(3), normal: new Float64Array(3), triangle: -1 };

  constructor(world: World, filter: QueryFilterOptions = { excludeDynamic: true }) {
    this.world = world;
    this.filter = filter;
    this.candidates = new Int32Array(Math.max(1024, world.config.maxColliders));
    this.refresh();
  }

  /** Refresh the moving-body query on a manual wake after a filter change. */
  refresh(): void {
    // QueryFilter.mask is a getter and a spread would lose it.
    const { filter, moving } = this;
    moving.mask = filter.mask;
    moving.excludeBody = filter.excludeBody;
    moving.excludeBody2 = filter.excludeBody2;
    moving.excludeDynamic = filter.excludeDynamic;
    moving.includeSensors = filter.includeSensors;
  }

  /** A sphere around the net rules out distant colliders before the per-point searches. */
  near(cloth: Cloth, dt: number, moving: boolean): boolean {
    const { world } = this, queries = world._q, a = queries[0];
    sphere(a, cloth.bounds, cloth.thickness, moving ? 0 : cloth.speed, dt, moving);
    return queries[2](world, this.candidates, this.close, moving ? this.moving : this.filter);
  }

  /** Record the closest surface to each free point as a wall for the small steps. */
  planes(net: Net, cloth: Cloth, dt: number, walls: Numbers, clear: ClearPoints): void {
    const { world, candidates, close, filter } = this, queries = world._q, a = queries[0];
    const { positions: p, velocity: v, weight } = net, { thickness } = cloth;
    if (!this.near(cloth, dt, false)) { clear.net = -1; return; }
    const { left, position, moving } = clear;
    if (clear.net !== net.id) { left.fill(0); clear.net = net.id; }
    walls.room(net.count * 5);
    const d = walls.data;
    for (let i = 0, o = 0; i < net.count; i++, o += 3) {
      if (weight[i] === 0) { left[i] = 0; continue; }
      const x = p[o], y = p[o + 1], z = p[o + 2];
      if (!moving && left[i] > 0) {
        const dx = x - position[o], dy = y - position[o + 1], dz = z - position[o + 2];
        if (dx * dx + dy * dy + dz * dz < 0.0001) { left[i]--; continue; }
      }
      left[i] = 0;
      a[0] = x; a[1] = y; a[2] = z;
      a[3] = thickness + 0.05 + dt * Math.sqrt(v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2]);
      if (!queries[2](world, candidates, close, filter)) {
        if (!moving) {
          left[i] = 29 - (i & 7);
          position[o] = x; position[o + 1] = y; position[o + 2] = z;
        }
        continue;
      }
      const { point: s, normal: n } = close;
      let nx = n[0], ny = n[1], nz = n[2];
      // On either side of a triangle the plane must face the cloth, regardless of winding.
      if (close.distance > 1e-9) {
        nx = (x - s[0]) / close.distance; ny = (y - s[1]) / close.distance; nz = (z - s[2]) / close.distance;
      } else if (nx === 0 && ny === 0 && nz === 0) continue;
      const k = walls.length;
      d[k] = i; d[k + 1] = nx; d[k + 2] = ny; d[k + 3] = nz;
      d[k + 4] = nx * s[0] + ny * s[1] + nz * s[2] + thickness;
      walls.length += 5;
    }
  }

  /** Sweep the actual displacement too. An impulse or another sheet can push a point through a thin wall in one step. */
  sweep(net: Net, { thickness }: Cloth): void {
    const { world, ray, filter } = this, queries = world._q, a = queries[0];
    const { positions: p, stepStart: start, velocity: v, weight } = net;
    for (let i = 0, o = 0; i < net.count; i++, o += 3) {
      if (weight[i] === 0) continue;
      const x = start[o], y = start[o + 1], z = start[o + 2], dx = p[o] - x, dy = p[o + 1] - y, dz = p[o + 2] - z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 <= 0.25 * thickness * thickness) continue;
      a[0] = x; a[1] = y; a[2] = z; a[3] = dx; a[4] = dy; a[5] = dz; a[6] = Math.sqrt(d2);
      if (!queries[1](world, ray, filter) || ray.distance <= 0) continue;
      const { normal: n, point: s } = ray, into = v[o] * n[0] + v[o + 1] * n[1] + v[o + 2] * n[2];
      for (let k = 0; k < 3; k++) {
        p[o + k] = s[k] + n[k] * thickness;
        if (into < 0) v[o + k] -= into * n[k];
      }
    }
  }
}
