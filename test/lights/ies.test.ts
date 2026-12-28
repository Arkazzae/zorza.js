// The LM-63 parser against hand-made profiles (no downloaded file): each horizontal symmetry, the factors, the forms of
// the format, and what it refuses.

import assert from 'node:assert/strict';
import test from 'node:test';
import { iesLight, parseIes } from '../../src/lights/index.ts';
import { IES_HORIZONTAL, IES_VERTICAL } from '../../src/lights/ies-parse.ts';

/** A type C file: `candela[h][v]`. */
function file(vertical: number[], horizontal: number[], candela: number[][], { head = 'IESNA:LM-63-2002', tilt = 'NONE', type = 1, multiplier = 1, ballast = 1, factor = 1 } = {}): string {
  return [head, '[TEST] hand made', `TILT=${tilt}`,
    `1 1000 ${multiplier} ${vertical.length} ${horizontal.length} ${type} 2 0 0 0`, `${ballast} ${factor} 10`,
    vertical.join(' '), horizontal.join(', '), ...candela.map(row => row.join(' '))].join('\r\n');
}

/** The table's value at vertical and horizontal angle in degrees (multiples of the table's steps). */
function sample(p: ReturnType<typeof parseIes>, v: number, h = 0): number {
  return p.samples[(p.horizontal === 1 ? 0 : h / 2.5) * IES_VERTICAL + v * 2];
}

const close = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test('one horizontal angle: the same all round, linear between angles, dark outside them', () => {
  const p = parseIes(file([0, 45, 90], [0], [[200, 100, 0]], { multiplier: 2, ballast: 0.5, factor: 3 }));
  close(p.peak, 600);
  assert.equal(p.horizontal, 1);
  close(sample(p, 0), 1);
  close(sample(p, 45), 0.5);
  close(sample(p, 22.5), 0.75);
  close(sample(p, 90), 0);
  close(sample(p, 135), 0);
  assert.ok(p.extent > 89 * Math.PI / 180 && p.extent <= 90 * Math.PI / 180);
  // An uplight: nothing below 90 degrees, and lit to the zenith.
  const up = parseIes(file([90, 180], [0], [[50, 100]]));
  close(sample(up, 89.5), 0);
  close(sample(up, 180), 1);
  close(up.extent, Math.PI);
});

test('quadrant, bilateral and full horizontal symmetry', () => {
  const quarter = parseIes(file([0, 90], [0, 90], [[100, 100], [50, 50]]));
  assert.equal(quarter.horizontal, IES_HORIZONTAL);
  for (const [h, want] of [[0, 1], [45, 0.75], [90, 0.5], [135, 0.75], [180, 1], [270, 0.5], [315, 0.75]]) close(sample(quarter, 30, h), want);
  const half = parseIes(file([0, 90], [0, 90, 180], [[100, 100], [60, 60], [20, 20]]));
  for (const [h, want] of [[0, 1], [90, 0.6], [180, 0.2], [270, 0.6], [315, 0.8]]) close(sample(half, 30, h), want);
  const full = parseIes(file([0, 90], [0, 90, 180, 270, 360], [[100, 100], [80, 80], [60, 60], [40, 40], [100, 100]]));
  for (const [h, want] of [[90, 0.8], [180, 0.6], [270, 0.4], [315, 0.7]]) close(sample(full, 30, h), want);
});

test('90 to 270: mirrored in that plane, as the same profile written all round', () => {
  // Lopsided along the plane (90 is not 270) and across it (180 is not 90).
  const half = parseIes(file([0, 90], [90, 135, 180, 270], [[100, 100], [80, 80], [50, 50], [20, 20]]));
  const whole = parseIes(file([0, 90], [0, 45, 90, 135, 180, 270, 360], [[50, 50], [80, 80], [100, 100], [80, 80], [50, 50], [20, 20], [50, 50]]));
  assert.equal(half.horizontal, IES_HORIZONTAL);
  assert.deepEqual([...half.samples], [...whole.samples]);
  close(sample(half, 30, 0), 0.5);
  close(sample(half, 30, 90), 1);
  close(sample(half, 30, 270), 0.2);
});

test('the format lines of 1986, 1991 and 1995, a byte-order mark', () => {
  for (const head of ['[TEST] 1986 has no format line', 'IESNA91', 'IESNA:LM-63-1995', '\uFEFFIESNA:LM-63-2002']) {
    close(parseIes(file([0, 90], [0], [[10, 0]], { head })).peak, 10);
  }
});

test('lines ending in a lone carriage return, a DOS end of file, a format line that names 1986', () => {
  const text = file([0, 90], [0], [[10, 0]]);
  for (const same of [text.replaceAll('\r\n', '\r'), `${text}\r\n\x1a`, text.replace('LM-63-2002', 'LM-63-1986')]) {
    close(parseIes(same).peak, 10);
  }
});

test('refusals', () => {
  const refuses = (text: string, part: string): void => {
    assert.throws(() => parseIes(text), (e: Error) => e.message.includes(part), part);
  };
  refuses(file([0, 90], [0], [[1, 0]], { head: 'IES:LM-63-2019' }), 'is not read');
  refuses(file([0, 90], [0], [[1, 0]], { tilt: 'INCLUDE' }), 'only TILT=NONE');
  refuses(file([0, 90], [0], [[1, 0]], { tilt: 'lamp.tlt' }), 'only TILT=NONE');
  refuses(file([0, 90], [0], [[1, 0]], { type: 2 }), 'only type C');
  refuses(file([0, 45], [0], [[1, 0]]), 'vertical angles');
  refuses(file([0, 90], [90, 180], [[1, 0], [1, 0]]), 'horizontal angles 90 to 180');
  refuses(file([0, 90], [0], [[1]]), 'expected 18 numbers');
  refuses(file([0, 90], [0], [[-1, 0]]), 'below 0');
  refuses(file([0, 90], [0], [[0, 0]]), 'every candela value is 0');
  refuses(file([0, 90], [0], [[Number.NaN, 0]]), 'is not a number');
  refuses('hello', 'no TILT=');
});

test('a profile wider than a shadow view cannot cast', () => {
  const wide = parseIes(file([0, 90], [0], [[1, 1]])), narrow = parseIes(file([0, 45, 90], [0], [[1, 0, 0]]));
  const options = { position: [0, 2, 0], direction: [0, -1, 0], range: 5, castShadows: true };
  assert.throws(() => iesLight(wide, options), /shadows reach 80/);
  assert.doesNotThrow(() => iesLight(narrow, options));
});
