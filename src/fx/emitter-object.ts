import { fail } from '../core/assert.ts';
import { fromEuler, type EulerOrder } from '../core/math/quat.ts';
import { checkVisibilityBits, DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import type { Instance } from '../scene/instance.ts';
import { LiveVector } from '../scene/instance-transform.ts';
import type { SystemState } from './particle-system.ts';

export interface EmitterOptions {
  readonly rate?: number;
  /** World position, or offset in the parent's frame. */
  readonly position?: ArrayLike<number>;
  /** Radians. Give either rotation or quaternion. */
  readonly rotation?: readonly [number, number, number, EulerOrder?];
  readonly quaternion?: ArrayLike<number>;
  readonly parent?: Instance | null;
  /**
   * Visibility bits, as an instance's: a camera view draws it when they overlap the view's mask. Not 0. The parent's
   * bits are not taken over.
   *
   * @default 1
   */
  readonly visibility?: number;
  /**
   * A `lit` kind's emitter takes the lights whose `channels` overlap these bits, as an instance does. Other kinds
   * ignore it.
   *
   * @default 0xffffffff
   */
  readonly lightMask?: number;
}

export interface EmitterRoot {
  state: SystemState | null;
  remove(st: SystemState, slot: number, now: boolean): void;
  place(st: SystemState, slot: number): void;
  mask(st: SystemState, slot: number, bits: number): void;
}

function checkParent(st: SystemState, parent: Instance | null): void {
  if (parent !== null && (parent?._root?.dyn !== st.dyn || !parent.alive)) {
    fail('emitter.parent: expected a live instance of this scene');
  }
}

function checkRate(rate: number): void {
  if (!Number.isFinite(rate) || rate < 0) fail('emitter.rate: expected a finite nonnegative number');
}

/** A particle source. Removing it leaves its particles in the world unless now is true. */
export class Emitter {
  /** @internal */
  readonly _slot: number;
  private readonly root: EmitterRoot;
  private owner: Instance | null;
  private speed: number;
  private bits = DEFAULT_VISIBILITY;
  private lamps = 0xffffffff;
  private readonly xyz = new Float32Array(3);
  private readonly q = new Float64Array([0, 0, 0, 1]);
  readonly position: LiveVector;
  readonly quaternion: {
    readonly x: number; readonly y: number; readonly z: number; readonly w: number;
    set(x: number, y: number, z: number, w: number): void;
  };
  readonly rotation: {
    x: number; y: number; z: number; readonly order: EulerOrder;
    set(x: number, y: number, z: number, order?: EulerOrder): void;
  };

  /** @internal Validate everything before the system reserves a slot. */
  constructor(root: EmitterRoot, slot: number, rate: number, options?: EmitterOptions) {
    // development only {
    if (options && ('attach' in options || 'offset' in options)) fail('addEmitter: use parent and position instead of attach and offset');
    // } development only
    this.root = root;
    this._slot = slot;
    this.owner = options?.parent ?? null;
    checkParent(root.state!, this.owner);
    checkRate(rate);
    this.speed = rate;
    this.visibility = options?.visibility ?? DEFAULT_VISIBILITY;
    this.lightMask = options?.lightMask ?? 0xffffffff;
    const pos = new Float32Array(3);
    const self = this, q = this.q;
    let initializing = true;
    this.position = new LiveVector(pos, 0, () => {
      if (initializing) { this.xyz.set(pos); return; }
      if (!this.alive) { pos.set(this.xyz); return; }
      this.xyz.set(pos);
      const st = this.root.state!, slot = this._slot;
      const pose = this.owner ? st.offset : st.pose, i = slot * 7;
      pose[i] = pos[0]; pose[i + 1] = pos[1]; pose[i + 2] = pos[2];
      if (!st.placed[slot]) this.root.place(st, slot);
    }, 'emitter.position');
    if (options?.position !== undefined) this.position.copy(options.position);
    initializing = false;

    let x = 0, y = 0, z = 0, order: EulerOrder = 'XYZ', known = true;
    function checkAngles(): void {
      if (!known && self.alive) fail('emitter.rotation: use rotation.set to supply all angles after quaternion.set');
    }
    function angles(a: number, b: number, c: number, next: EulerOrder): void {
      if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) fail('emitter.rotation: expected finite radians');
      if (typeof next === 'number') fail('addEmitter: use quaternion for four numbers');
      fromEuler(q, a, b, c, next);
      x = a; y = b; z = c; order = next; known = true;
    }
    function quaternion(a: number, b: number, c: number, d: number): void {
      if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) fail('emitter.quaternion: expected four finite numbers');
      q[0] = a; q[1] = b; q[2] = c; q[3] = d; known = false;
    }
    this.rotation = {
      get x() { checkAngles(); return x; }, set x(v) { checkAngles(); this.set(v, y, z); },
      get y() { checkAngles(); return y; }, set y(v) { checkAngles(); this.set(x, v, z); },
      get z() { checkAngles(); return z; }, set z(v) { checkAngles(); this.set(x, y, v); },
      get order() { return order; },
      set(a, b, c, next = order) {
        if (!self.alive) return;
        angles(a, b, c, next);
        self._write(false);
      },
    };
    this.quaternion = {
      get x() { return q[0]; }, get y() { return q[1]; }, get z() { return q[2]; }, get w() { return q[3]; },
      set(a, b, c, d) {
        if (!self.alive) return;
        quaternion(a, b, c, d);
        self._write(false);
      },
    };
    const r = options?.rotation, h = options?.quaternion;
    if (r !== undefined && h !== undefined) fail('addEmitter: choose rotation or quaternion');
    if (r !== undefined) angles(r[0], r[1], r[2], r[3] ?? 'XYZ');
    if (h !== undefined) quaternion(h[0], h[1], h[2], h[3]);
  }

  /** Its visibility bits (EmitterOptions.visibility), live: particles already in the world follow them. */
  get visibility(): number { return this.bits; }
  set visibility(bits: number) {
    checkVisibilityBits(bits, 'emitter.visibility');
    this.bits = bits >>> 0;
    if (this.alive) this.root.state!.bits[this._slot] = bits;
  }

  /** The light channels a `lit` kind's emitter takes (EmitterOptions.lightMask), live. */
  get lightMask(): number { return this.lamps; }
  set lightMask(bits: number) {
    if (!Number.isInteger(bits) || bits < 0 || bits > 0xffffffff) fail('emitter.lightMask: expected an integer from 0 to 0xffffffff');
    this.lamps = bits;
    if (this.alive) this.root.mask(this.root.state!, this._slot, bits);
  }

  get alive(): boolean {
    const st = this.root.state;
    if (!st || st.owners[this._slot] !== this) return false;
    if (this.owner === null || this.owner.alive) return true;
    this.root.remove(st, this._slot, false);
    return false;
  }

  /** @internal Write local pose. Only the first position change establishes a path origin. */
  _write(place: boolean): void {
    const st = this.root.state!, slot = this._slot, i = slot * 7;
    const pose = this.owner ? st.offset : st.pose;
    st.attached[slot] = this.owner?._handle ?? 0;
    pose.set(this.xyz, i);
    pose.set(this.q, i + 3);
    if (place && !st.placed[slot]) this.root.place(st, slot);
  }

  get parent(): Instance | null { return this.owner; }
  set parent(value: Instance | null) {
    if (!this.alive) return;
    checkParent(this.root.state!, value);
    this.owner = value;
    this._write(false);
  }

  get rate(): number { return this.speed; }
  set rate(value: number) {
    checkRate(value);
    if (!this.alive) return;
    const st = this.root.state!;
    st.rate[this._slot] = this.speed = value;
    if (!value) st.acc[this._slot] = 0;
  }

  /** Spawns in the next frame; while `timeScale` is 0 the count waits for the first frame in which the clock runs. */
  burst(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) fail('emitter.burst: expected a nonnegative integer');
    if (this.alive) this.root.state!.bursts[this._slot] += count;
  }

  remove(options?: { now?: boolean }): boolean {
    if (!this.alive) return false;
    this.root.remove(this.root.state!, this._slot, options?.now ?? false);
    return true;
  }
}
