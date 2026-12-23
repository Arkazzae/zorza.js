// IES profiles: the floor 2 m under a light pointing down, against I(angle) / d² · cos from hand-made profiles (the
// floor is matte and seen from above, so its radiance is (1 − F0)(1 − (1 − V·H)⁵) · albedo / π of the irradiance).

import { iesLight, parseIes, type IesLightOptions } from '../../src/lights/index.ts';
import { check } from '../lifecycle/harness.ts';
import { floorContent, render, world, type Shot } from './common.ts';

function file(vertical: number[], horizontal: number[], candela: number[][]): string {
  return ['IESNA:LM-63-2002', 'TILT=NONE', `1 1000 1 ${vertical.length} ${horizontal.length} 1 2 0 0 0`, '1 1 10',
    vertical.join(' '), horizontal.join(' '), ...candela.map(row => row.join(' '))].join('\n');
}

const HEIGHT = 2, PEAK = 12, RANGE = 40;
const LAMP: IesLightOptions = { position: [0, HEIGHT, 0], direction: [0, -1, 0], up: [0, 0, -1], range: RANGE, intensity: PEAK };
const PROBES: readonly (readonly [number, number])[] = [[128, 128], [200, 128], [56, 128], [128, 56], [128, 200], [200, 56], [56, 200]];

/** The floor's radiance at (x, z) under a light of intensity `candela` in that direction. */
function radiance(x: number, z: number, candela: number): number {
  const d2 = x * x + z * z + HEIGHT * HEIGHT, cos = HEIGHT / Math.sqrt(d2);
  const half = Math.sqrt((1 + cos) / 2), fresnel = (1 - half) ** 5;
  return 0.96 * (1 - fresnel) * 0.8 / Math.PI * candela * cos / d2 * Math.max(0, 1 - (d2 / RANGE ** 2) ** 2) ** 2;
}

function compare(shot: Shot, profile: (vertical: number, horizontal: number) => number): { worst: number; values: string } {
  let worst = 0, values = '';
  for (const [px, pz] of PROBES) {
    const x = world(px), z = world(pz);
    const vertical = Math.atan2(Math.hypot(x, z), HEIGHT) * 180 / Math.PI;
    // Horizontal angle 0 is towards `up`, -z here; 90 is to its left seen from above, -x.
    const horizontal = (Math.atan2(-x, -z) * 180 / Math.PI + 360) % 360;
    const expected = radiance(x, z, PEAK * profile(vertical, horizontal));
    const seen = shot.at(px, pz)[0];
    // The share of the floor's own specular highlight (F0 0.04), which the diffuse formula leaves out, is under 2%.
    worst = Math.max(worst, Math.abs(seen - expected) - 0.02 * expected);
    values += `${seen.toFixed(3)}/${expected.toFixed(3)} `;
  }
  return { worst, values };
}

const linear = (a: number, b: number, t: number): number => a + (b - a) * Math.min(1, Math.max(0, t));

export async function checkIes(): Promise<void> {
  // Full down to 20 degrees, a tenth from 30 on: a sharp ring.
  const ring = parseIes(file([0, 20, 30, 90], [0], [[100, 100, 10, 10]]));
  const ringAt = (v: number): number => linear(1, 0.1, (v - 20) / 10);
  const symmetric = await render('ies ring', floorContent([iesLight(ring, LAMP)]));
  const a = compare(symmetric, ringAt);
  check('ies: a symmetric profile gives its intensity by angle', a.worst < 0.003 && symmetric.late === 0 && symmetric.errors === 0, { ...a, late: symmetric.late, errors: symmetric.errors });

  // Four sides of different strength: 0 (-z) 1, 90 (-x) 0.75, 180 (+z) 0.5, 270 (+x) 0.25.
  const sides = parseIes(file([0, 90], [0, 90, 180, 270, 360], [[80, 80], [60, 60], [40, 40], [20, 20], [80, 80]]));
  const sidesAt = (_: number, h: number): number => {
    const i = Math.floor(h / 90) % 4, share = [1, 0.75, 0.5, 0.25];
    return linear(share[i], share[(i + 1) % 4], (h % 90) / 90);
  };
  const full = await render('ies four sides', floorContent([iesLight(sides, LAMP)]));
  // The centre is straight down, where every horizontal angle meets: skip it.
  const b = compare(full, (v, h) => v < 1 ? full.at(128, 128)[0] / radiance(world(128), world(128), PEAK) : sidesAt(v, h));
  check('ies: horizontal angles turn from up to its left', b.worst < 0.003 && full.late === 0, { ...b, late: full.late });

  // A profile that ends at 25 degrees: the floor beyond is dark.
  const narrow = parseIes(file([0, 20, 25, 90], [0], [[100, 100, 0, 0]]));
  const cut = await render('ies narrow', floorContent([iesLight(narrow, LAMP)]));
  check('ies: dark beyond the profile', cut.at(128, 128)[0] > 0.3 && cut.at(30, 128)[0] === 0, { centre: cut.at(128, 128)[0], edge: cut.at(30, 128)[0] });
}
