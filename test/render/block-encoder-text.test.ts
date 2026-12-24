// The parts of the block encoder's shaders (shaders/block-astc.wgsl.ts, shaders/gl/block-astc.glsl.ts and the BC pair)
// that Node can run: the ASTC integer sequence packing and the constants, read out of both shader texts and held to the
// tables of the decoder (src/pack/astc-decode.ts). What the shaders write as a whole is decoded by real devices in
// examples/compress-check.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import astcWgsl from '../../shaders/block-astc.wgsl.ts';
import bcWgsl from '../../shaders/block-bc.wgsl.ts';
import astcGlsl from '../../shaders/gl/block-astc.glsl.ts';
import bcGlsl from '../../shaders/gl/block-bc.glsl.ts';
import { astcBlockMode, colourUnquant, iseBits, QUINT_TABLE, TRIT_TABLE } from '../../src/pack/astc-decode.ts';

/** The body of a function of a shader text: from its name to the brace that closes it at the start of a line. */
function bodyOf(text: string, name: string): string {
  const at = text.search(new RegExp(`(fn|uint) ${name}\\(`));
  assert.notEqual(at, -1, name);
  const open = text.indexOf('{\n', at);
  return text.slice(open + 1, text.indexOf('\n}', open));
}

/** An integer function of a shader text as JavaScript: its declarations, suffixes and one division turned. */
function run(text: string, name: string, params: string[]): (...args: unknown[]) => number {
  const js = bodyOf(text, name).replace(/\b(0x[0-9a-f]+|\d+)u\b/g, '$1').replace(/\buint (\w+ =)/g, 'let $1')
    .replace(/\((\w+) \/ 4\)/g, '($1 >> 2)').replace(/\bvar (\w+ =)/g, 'let $1');
  assert.doesNotMatch(js, /\buint\b|\bu32\b/);
  const make = new Function('select', `return (${params.join(', ')}) => {${js}};`) as (s: unknown) => (...args: unknown[]) => number;
  return make((no: number, yes: number, when: boolean) => (when ? yes : no));
}

test('five trits and three quints pack into bits the decoder unpacks to them, in both shader languages', () => {
  const trits: [string, (t: number[]) => number][] = [
    ['WGSL', run(astcWgsl, 'packTrits', ['t'])],
    ['GLSL', ((f) => (t: number[]) => f(...t))(run(astcGlsl, 'packTrits', ['t0', 't1', 't2', 't3', 't4']))],
  ];
  for (const [language, pack] of trits) {
    for (let n = 0; n < 243; n++) {
      const t = [0, 1, 2, 3, 4].map((i) => Math.floor(n / 3 ** i) % 3), T = pack(t);
      assert.ok(Number.isInteger(T) && T >= 0 && T < 256, `${language} ${t.join('')}: ${T}`);
      assert.deepEqual([...TRIT_TABLE.subarray(T * 5, T * 5 + 5)], t, `${language} trits ${t.join('')} as ${T}`);
    }
  }
  const quints: [string, (q: number[]) => number][] = [
    ['WGSL', run(astcWgsl, 'packQuints', ['q'])],
    ['GLSL', ((f) => (q: number[]) => f(...q))(run(astcGlsl, 'packQuints', ['q0', 'q1', 'q2']))],
  ];
  for (const [language, pack] of quints) {
    for (let n = 0; n < 125; n++) {
      const q = [0, 1, 2].map((i) => Math.floor(n / 5 ** i) % 5), Q = pack(q);
      assert.ok(Number.isInteger(Q) && Q >= 0 && Q < 128, `${language} ${q.join('')}: ${Q}`);
      assert.deepEqual([...QUINT_TABLE.subarray(Q * 3, Q * 3 + 3)], q, `${language} quints ${q.join('')} as ${Q}`);
    }
  }
});

/** The vector constants of a shader text, by name. */
const constants = (text: string): Record<string, number[]> =>
  Object.fromEntries([...text.matchAll(/^const (?:vec\d )?(\w+) = vec\df?\(([^)]*)\);/gm)].map((m) => [m[1], m[2].split(',').map(Number)]));

test('both languages hold the same constants, and the ASTC endpoint ranges unquantise as the decoder\'s', () => {
  const ranges = constants(astcWgsl);
  assert.deepEqual(Object.keys(ranges).sort(), ['RANGE160', 'RANGE192', 'RANGE48']);
  assert.deepEqual(constants(astcGlsl), ranges);
  assert.deepEqual(Object.keys(constants(bcWgsl)).sort(), ['CODE5', 'CODE6', 'CODE7', 'CODE8']);
  assert.deepEqual(constants(bcGlsl), constants(bcWgsl));
  for (const levels of [48, 160, 192]) {
    const [c, step, repeat, most] = ranges[`RANGE${levels}`], table = colourUnquant(levels), high = 1024 / step;
    assert.equal((most + 1) * high, levels, `${levels} values`);
    // As quantise() decodes: a trit or quint d, the bits u above the lowest, and the lowest, which mirrors the value.
    for (let d = 0; d <= most; d++) for (let u = 0; u < high / 2; u++) for (let low = 0; low < 2; low++) {
      const q = Math.floor((d * c + u * step + Math.floor(u / repeat)) * 0.25);
      assert.equal(low ? 255 - q : q, table[d * high + 2 * u + low], `range ${levels}: value ${d * high + 2 * u + low}`);
    }
  }
});

test('the ASTC block modes are 4 × 4 weight grids whose bits fit the block beside their endpoints', () => {
  for (const text of [astcWgsl, astcGlsl]) {
    for (const mode of ['0x242u', '0x53u', '0x442u']) assert.ok(text.includes(mode), mode);
  }
  // Mode, weight levels, planes, endpoint values and their range: 17 bits of header, and 2 more name the second plane.
  for (const [mode, weights, planes, values, levels] of [
    [0x242, 16, 1, 6, 192], [0x53, 8, 1, 8, 192], [0x442, 4, 2, 6, 160], [0x442, 4, 2, 8, 48],
  ]) {
    assert.deepEqual(astcBlockMode(mode), { gridWidth: 4, gridHeight: 4, weightLevels: weights, dualPlane: planes === 2 });
    const left = 128 - 17 - (planes === 2 ? 2 : 0) - iseBits(16 * planes, weights);
    assert.ok(iseBits(values, levels) <= left, `mode ${mode.toString(16)}: ${iseBits(values, levels)} endpoint bits in ${left}`);
    // The decoder takes the largest range that fits: the shader must have picked that one.
    const larger = [256, 192, 160, 128, 96, 80, 64, 48].filter((n) => n > levels);
    assert.ok(larger.every((n) => iseBits(values, n) > left), `mode ${mode.toString(16)}: no larger range than ${levels} fits`);
  }
});
