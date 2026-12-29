// A view's own TAA at a silhouette: the jitter moves an edge over the pixel's centre and back, so the depth kept there is
// the other side's in half of the frames. The rule that keeps or drops the history is read out of both shader texts and
// run here; examples/view-mask-check, flight-check and flight-trail-check hold the pictures on a GPU.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import wgsl from '../../shaders/taa.wgsl.ts';
import { TAA_FRAGMENT_GLSL } from '../../shaders/gl/taa.glsl.ts';

/**
 * Depths, reversed: `dc` at the centre now, `old` under it the frame before, and those of the 3 × 3 round the centre in
 * each of the two frames.
 */
interface At { dc: number; old: number; now: number[]; before: number[]; still: boolean }

/** The depth rejection and the current frame's weight of one shader, as a function of what the pixel sees. */
function rule(source: string): (at: At) => { kept: boolean; alpha: number } {
  const take = (re: RegExp): string => {
    const found = re.exec(source);
    assert.ok(found, String(re));
    return found[1];
  };
  // Each neighbourhood's one texel load is `d` here.
  const neighbour = (name: string, less: string): string =>
    take(new RegExp(`\\b${name} = ${name} \\|\\| (.*);\\n`)).replace(new RegExp(`(textureLoad|texelFetch)\\(.*(?= - ${less}\\))`), 'd');
  const body = `const { abs, max, min } = Math; const { dc, old } = at; const slope = 0;
    const nearest = max(...at.now), farthest = min(...at.now);
    const clip = { z: dc, w: 1 }, vel = at.still ? { x: 0, y: 0 } : { x: 1, y: 0 };
    const was = ${take(/\bwas = (.*);/)};
    const room = ${take(/\broom = (.*);/)};
    const here = ${take(/\bhere = (.*);/)};
    let side = ${take(/\bside = (abs\(was - dc\).*);\n/)};
    if (!side) {
      let now = false, before = false;
      for (const d of at.now) now = now || ${neighbour('now', 'was')};
      for (const d of at.before) before = before || ${neighbour('before', 'here')};
      side = ${take(/\bside = (now .*);\n/)};
    }
    if (${take(/if \((clip\.w <= 0\.0 .*)\) \{/)}) return { kept: false, alpha: 1 };
    let alpha = 0.1;
    if (${take(/if \((nearest - farthest - 2\.0 \* slope > .*)\) \{/)}) alpha = ${take(/\balpha = (max\(alpha, .*)\);\n/)});
    return { kept: true, alpha };`;
  return new Function('at', body) as (at: At) => { kept: boolean; alpha: number };
}

for (const [backend, source] of [['WebGPU', wgsl], ['WebGL 2', TAA_FRAGMENT_GLSL]] as const) {
  test(`${backend}: a still silhouette keeps its history, and what appeared or went does not`, () => {
    const at = rule(source);
    const WALL = 0.1, CRATE = 0.2;
    // A wall at the centre, a crate beside it that covered the centre the frame before.
    const edge = { dc: WALL, old: CRATE, now: [WALL, CRATE], before: [WALL, CRATE], still: true };
    assert.deepEqual(at(edge), { kept: true, alpha: 0.1 });
    assert.deepEqual(at({ ...edge, still: false }), { kept: true, alpha: 0.35 });
    // The other way round.
    assert.deepEqual(at({ ...edge, dc: CRATE, old: WALL }), { kept: true, alpha: 0.1 });
    // Appeared: the crate at the centre was nowhere round it before. Gone: it is nowhere round the centre now.
    assert.equal(at({ ...edge, dc: CRATE, old: WALL, before: [WALL] }).kept, false);
    assert.equal(at({ ...edge, now: [WALL] }).kept, false);
    // A depth that none of the nine has, between the two sides as well.
    for (const old of [0.3, 0.05, 0.15]) assert.equal(at({ ...edge, old }).kept, false, String(old));
  });
}
