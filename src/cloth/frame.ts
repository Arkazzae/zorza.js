// A moving cloth owner. Positions and speeds of free points stay in world space while the owner moves.
// Only a jump takes them with it, so there is no speed to give back when the next step starts.
import { assertFiniteArray, fail } from '../core/assert.ts';
import type { Net } from './solve.ts';

export class Frame {
  readonly position = new Float64Array(3);
  private readonly quaternion = Float64Array.of(0, 0, 0, 1);
  private readonly turn = Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1);

  /** Returns false for the same pose, including when all four signs have changed. */
  set(position: ArrayLike<number>, quaternion?: ArrayLike<number>): boolean {
    assertFiniteArray(position, 3, 'cloth: position');
    const p = this.position, q = this.quaternion;
    const moved = p[0] !== position[0] || p[1] !== position[1] || p[2] !== position[2];
    let turned = false;
    if (quaternion !== undefined) {
      assertFiniteArray(quaternion, 4, 'cloth: quaternion');
      const a = quaternion[0], b = quaternion[1], c = quaternion[2], d = quaternion[3];
      const norm = Math.sqrt(a * a + b * b + c * c + d * d);
      if (!(norm > 0 && norm < Infinity)) fail(`cloth: a quaternion needs a finite, non-zero length, got ${norm}`);
      const sign = a * q[0] + b * q[1] + c * q[2] + d * q[3] < 0 ? -norm : norm;
      const x = a / sign, y = b / sign, z = c / sign, w = d / sign;
      turned = x !== q[0] || y !== q[1] || z !== q[2] || w !== q[3];
      if (turned) {
        q[0] = x; q[1] = y; q[2] = z; q[3] = w;
        const t = this.turn;
        t[0] = 1 - 2 * (y * y + z * z); t[1] = 2 * (x * y - w * z); t[2] = 2 * (x * z + w * y);
        t[3] = 2 * (x * y + w * z); t[4] = 1 - 2 * (x * x + z * z); t[5] = 2 * (y * z - w * x);
        t[6] = 2 * (x * z - w * y); t[7] = 2 * (y * z + w * x); t[8] = 1 - 2 * (x * x + y * y);
      }
    }
    p[0] = position[0]; p[1] = position[1]; p[2] = position[2];
    return moved || turned;
  }

  copy(other: Frame): void {
    this.position.set(other.position);
    this.quaternion.set(other.quaternion);
    this.turn.set(other.turn);
  }

  /** The angle between two quaternions is half the angle of the turn. */
  jumped(from: Frame, limit: number): boolean {
    const p = this.position, a = from.position, q = this.quaternion, b = from.quaternion;
    const x = p[0] - a[0], y = p[1] - a[1], z = p[2] - a[2];
    const dot = q[0] * b[0] + q[1] * b[1] + q[2] * b[2] + q[3] * b[3];
    return x * x + y * y + z * z > limit * limit || Math.abs(dot) < Math.SQRT1_2;
  }

  world(local: Float64Array, o: number, out: Float64Array): void {
    const p = this.position, t = this.turn;
    for (let k = 0; k < 3; k++) out[o + k] = p[k] + t[k * 3] * local[o] + t[k * 3 + 1] * local[o + 1] + t[k * 3 + 2] * local[o + 2];
  }

  local(x: number, y: number, z: number, out: Float64Array, o: number): void {
    const p = this.position, t = this.turn;
    x -= p[0]; y -= p[1]; z -= p[2];
    for (let k = 0; k < 3; k++) out[o + k] = t[k] * x + t[k + 3] * y + t[k + 6] * z;
  }

  /** Carries points from the old frame by its inverse followed by the new frame. Speeds only turn. */
  carry(from: Frame, net: Net): void {
    const { positions, velocity, home, weight } = net, a = from.position, b = this.position, t = from.turn, u = this.turn;
    let turned = false;
    for (let k = 0; k < 9; k++) if (t[k] !== u[k]) turned = true;
    for (let o = 0; o < positions.length; o += 3) {
      if (weight[o / 3] === 0) {
        for (let k = o; k < o + 3; k++) { positions[k] = home[k]; velocity[k] = 0; }
      } else if (!turned) {
        for (let k = 0; k < 3; k++) positions[o + k] += b[k] - a[k];
      } else for (let pass = 0; pass < 2; pass++) {
        const v = pass === 0 ? positions : velocity;
        const x = v[o] - (pass ? 0 : a[0]), y = v[o + 1] - (pass ? 0 : a[1]), z = v[o + 2] - (pass ? 0 : a[2]);
        const l = t[0] * x + t[3] * y + t[6] * z, m = t[1] * x + t[4] * y + t[7] * z, n = t[2] * x + t[5] * y + t[8] * z;
        for (let k = 0; k < 3; k++) v[o + k] = (pass ? 0 : b[k]) + u[k * 3] * l + u[k * 3 + 1] * m + u[k * 3 + 2] * n;
      }
    }
    net.stepStart.set(positions);
    net.previous.set(positions);
    net.findNormals();
  }
}
