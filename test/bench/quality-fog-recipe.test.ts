// The fog colour recipe (bench/quality/fog-recipe.ts): three.js's tone mappers
// as ported, against the engine's (src/render/post-tonemap.ts); the inverses;
// and the two ways of mixing fog, which meet at no fog and at full fog only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FACTORS, FOG_HEX, HARD_HEX, LIT, engineFogged, engineToneMap, fogDifference, fogRecipe, hexToSrgb, invert3, neutralInverse, pairings,
  srgbToLinear, threeAcesFilmic, threeAgx, threeEncode, threeLinear, threeNeutral, threeNone, webglFogged, type Rgb,
} from '../../bench/quality/fog-recipe.ts';
import { linearToSrgb, toneMapNeutral } from '../../src/render/post-tonemap.ts';

/** A seeded generator, so a failure repeats. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const close = (a: readonly number[], b: readonly number[], tol: number): boolean => a.every((v, k) => Math.abs(v - b[k]) <= tol);

test('three.js\'s ACESFilmic at exposure e is the engine\'s ACES at exposure e / 0.6: the same matrices, fit and clamp', () => {
  const rnd = random(1);
  for (let i = 0; i < 500; i++) {
    const c: Rgb = [rnd() * 20, rnd() * 20, rnd() * 20], e = 0.2 + rnd() * 2;
    assert.ok(close(threeAcesFilmic(c, e), engineToneMap('aces', c, e / 0.6), 1e-12), `${c} at ${e}`);
  }
  // toneMappingExposure 0.96 is the engine's exposure 1.6.
  assert.ok(close(threeAcesFilmic([0.18, 0.18, 0.18], 0.96), engineToneMap('aces', [0.18, 0.18, 0.18], 1.6), 1e-15));
});

test('three.js\'s Neutral and Linear are the engine\'s at the same exposure; its AgX is another curve', () => {
  const rnd = random(2);
  let agx = 0;
  for (let i = 0; i < 500; i++) {
    const c: Rgb = [rnd() * 6, rnd() * 6, rnd() * 6], e = 0.2 + rnd() * 2;
    assert.ok(close(threeNeutral(c, e).map((v) => Math.min(Math.max(v, 0), 1)), engineToneMap('neutral', c, e), 1e-12), `neutral ${c}`);
    assert.ok(close(threeLinear(c, e), engineToneMap('linear', c, e), 1e-15), `linear ${c}`);
    agx = Math.max(agx, ...threeAgx(c, e).map((v, k) => Math.abs(v - engineToneMap('agx', c, e)[k])));
  }
  assert.ok(agx > 0.02, `three.js's AgX (Filament, through Rec. 2020) and Zorza's (minimal fit) differ by up to ${agx}`);
  assert.deepEqual(threeNone([2, 0.5, -0]), [2, 0.5, -0]);
});

test('the sRGB transfer functions invert each other; three.js\'s encode is the exact one within its 0.41666', () => {
  for (let v = 0; v <= 1; v += 1 / 64) {
    assert.ok(Math.abs(srgbToLinear(linearToSrgb(v)) - v) < 1e-12);
    assert.ok(Math.abs(threeEncode(v) - linearToSrgb(v)) < 2e-5);
  }
  assert.deepEqual(hexToSrgb(0xff8000), [1, 128 / 255, 0]);
  const m = [2, 1, 0, 0, 3, 1, 1, 0, 4], inv = invert3(m);
  const id = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => m[r * 3] * inv[c] + m[r * 3 + 1] * inv[3 + c] + m[r * 3 + 2] * inv[6 + c]));
  assert.ok(close(id, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-12));
});

test('neutralInverse undoes Khronos PBR Neutral, on the toe, the line and the shoulder', () => {
  const rnd = random(3);
  for (let i = 0; i < 2000; i++) {
    const x: Rgb = [rnd() ** 2 * 8, rnd() ** 2 * 8, rnd() ** 2 * 8];
    const y = [...toneMapNeutral(new Float64Array(3), x[0], x[1], x[2])] as Rgb;
    if (Math.max(...y) > 0.999) continue; // float precision of the shoulder near 1
    const back = neutralInverse(y);
    assert.ok(close([...toneMapNeutral(new Float64Array(3), back[0], back[1], back[2])], y, 1e-9), `${x} → ${y} → ${back}`);
  }
  assert.ok(neutralInverse([1, 0.5, 0.5]).every(Number.isNaN), 'a channel at 1 is out of reach');
  assert.ok(neutralInverse([0.95, 0, 0]).every(Number.isNaN), 'a bright saturated colour is below the desaturation floor');
});

test('fogRecipe: the engine shows the fog colour at full fog, exactly where an inverse exists, and says why not elsewhere', () => {
  for (const p of pairings(0.96)) {
    for (const h of FOG_HEX) {
      const r = fogRecipe(p.mapper, hexToSrgb(h), p.exposure);
      assert.ok(r.exact && r.error < 0.01, `${p.name} ${h.toString(16)}: ${r.why ?? ''} ${r.error}`);
      assert.ok(r.color.every((v) => v >= 0));
      // Full fog: WebGLRenderer shows C whatever its tone mapper; the engine with the recipe colour shows C too.
      for (const l of LIT) assert.ok(fogDifference(p.three, p.mapper, p.exposure, l.c, hexToSrgb(h), r.color, 1) < 0.01, `${p.name} ${l.name}`);
    }
  }
  const aces = (h: number): ReturnType<typeof fogRecipe> => fogRecipe('aces', hexToSrgb(h), 1.6);
  assert.ok(aces(0xffffff).exact, 'ACES reaches white at a finite input (its fit runs past 1 before the clamp)');
  assert.ok(Math.abs(aces(0x808080).color[0] - 0.1894) < 1e-4, 'ACES at 0.96 against 1.6: mid grey');
  for (const h of [0xff4000, 0x20ff20, 0x0040ff]) assert.match(aces(h).why ?? '', /negative/, h.toString(16));
  assert.match(fogRecipe('neutral', hexToSrgb(0xffffff), 1).why ?? '', /reach/);
  assert.ok(fogRecipe('linear', hexToSrgb(0x20ff20), 1).exact);
  for (const h of HARD_HEX) assert.ok(fogRecipe('linear', hexToSrgb(h), 0.96).exact, 'a linear mapper inverts every colour');
});

test('mixing in display space and in HDR meet at no fog and at full fog only', () => {
  const p = pairings(0.96)[0], srgb = hexToSrgb(0x9fb4c8), fog = fogRecipe(p.mapper, srgb, p.exposure).color;
  for (const l of LIT) {
    // Unfogged they differ only by three.js's encode exponent 0.41666 against 1 / 2.4.
    assert.ok(fogDifference(p.three, p.mapper, p.exposure, l.c, srgb, fog, 0) < 0.01, `${l.name} unfogged`);
    assert.ok(close(webglFogged(p.three, l.c, srgb, 1), srgb.map((v) => v * 255), 1e-9));
    assert.ok(close(engineFogged(p.mapper, p.exposure, l.c, fog, 1), srgb.map((v) => v * 255), 0.01));
  }
  // In between they differ by more than the quality suite's noise floor for some lit colour at every factor.
  for (const f of FACTORS) assert.ok(Math.max(...LIT.map((l) => fogDifference(p.three, p.mapper, p.exposure, l.c, srgb, fog, f))) > 18.46, `f ${f}`);
  // A dark surface half fogged: the display-space mix is C / 2; the HDR mix is brighter, as the encode is concave.
  const black: Rgb = [0, 0, 0];
  assert.ok(webglFogged(p.three, black, srgb, 0.5)[1] < engineFogged(p.mapper, p.exposure, black, fog, 0.5)[1]);
});
