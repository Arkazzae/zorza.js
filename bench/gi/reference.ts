import { blue, boxesFor, probes, receiver, red, type RoomBox, type RoomLight, type RoomState, type Vec3 } from './rig.ts';

const PI = Math.PI;
const epsilon = 0.00001;

function segmentBlocked(a: Vec3, b: Vec3, boxes: readonly RoomBox[], surface?: RoomBox): boolean {
  for (const box of boxes) {
    if (box === surface) continue;
    let enter = epsilon, leave = 1 - epsilon;
    for (let axis = 0; axis < 3; axis++) {
      const lo = box.position[axis] - box.size[axis] / 2;
      const hi = box.position[axis] + box.size[axis] / 2;
      const delta = b[axis] - a[axis];
      if (Math.abs(delta) < epsilon) {
        if (a[axis] < lo || a[axis] > hi) { leave = -1; break; }
      } else {
        const first = (lo - a[axis]) / delta, last = (hi - a[axis]) / delta;
        enter = Math.max(enter, Math.min(first, last));
        leave = Math.min(leave, Math.max(first, last));
        if (enter > leave) break;
      }
    }
    if (enter <= leave) return true;
  }
  return false;
}

function illumination(point: Vec3, axis: 0 | 2, sign: -1 | 1, light: RoomLight): number {
  const x = light.position[0] - point[0], y = light.position[1] - point[1], z = light.position[2] - point[2];
  const distance = Math.hypot(x, y, z);
  const cosine = Math.max(0, sign * (axis === 0 ? x : z) / distance);
  const fade = Math.max(0, 1 - (distance / light.range) ** 4);
  return cosine * light.intensity * fade * fade / Math.max(distance * distance, epsilon);
}

function bounceAt(point: Vec3, relay: RoomBox, sign: -1 | 1, state: RoomState, boxes: readonly RoomBox[], steps: number): Vec3 {
  const patchArea = relay.size[1] * relay.size[2] / (steps * steps);
  const faceX = relay.position[0] + sign * (relay.size[0] / 2 + epsilon);
  let transfer = 0;
  for (let y = 0; y < steps; y++) for (let z = 0; z < steps; z++) {
    const patch: Vec3 = [
      faceX,
      relay.position[1] + ((y + 0.5) / steps - 0.5) * relay.size[1],
      relay.position[2] + ((z + 0.5) / steps - 0.5) * relay.size[2],
    ];
    if (segmentBlocked(state.light.position, patch, boxes, relay) || segmentBlocked(patch, point, boxes, relay)) continue;
    const dx = point[0] - patch[0], dy = point[1] - patch[1], dz = point[2] - patch[2];
    const distance = Math.hypot(dx, dy, dz);
    const geometry = Math.max(0, sign * dx) * Math.max(0, -dz) / distance ** 4;
    transfer += illumination(patch, 0, sign, state.light) * patchArea * geometry / (PI * PI);
  }
  return [relay.albedo[0] * receiver.albedo[0] * transfer, relay.albedo[1] * receiver.albedo[1] * transfer,
    relay.albedo[2] * receiver.albedo[2] * transfer];
}

/** Integrates two Lambert panels directly. The reference does not use a probe grid, engine or GPU. */
export function reference(state: RoomState, steps = 160) {
  const boxes = boxesFor(state);
  return probes.map(point => {
    const direct = segmentBlocked(state.light.position, point, boxes) ? 0 : illumination(point, 2, 1, state.light) / PI;
    const r = bounceAt(point, red, 1, state, boxes, steps);
    const b = bounceAt(point, blue, -1, state, boxes, steps);
    return { direct, bounce: r.map((value, i) => value + b[i]) };
  });
}
