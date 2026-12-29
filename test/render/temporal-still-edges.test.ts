// A view's own TAA at a silhouette: the jitter moves an edge over the pixel's centre and back, so the depth kept there is
// the other side's in half of the frames. The rule that keeps or drops the history is read out of both shader texts and
// run here; examples/flight-check and flight-trail-check hold the pictures on a GPU.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import wgsl from '../../shaders/taa.wgsl.ts';
import { TAA_FRAGMENT_GLSL } from '../../shaders/gl/taa.glsl.ts';

interface At { old: number; dc: number; nearest: number; farthest: number; slope: number; still: boolean }

/** The depth rejection and the current frame's weight of one shader, as a function of what the pixel sees. */
function rule(source: string): (at: At) => { kept: boolean; alpha: number } {
  const take = (re: RegExp): string => {
    const found = re.exec(source);
    assert.ok(found, String(re));
    return found[1];
  };
  const body = `const { abs, max, min } = Math; const { old, dc, nearest, farthest, slope } = at;
    const clip = { z: at.dc, w: 1 }, vel = at.still ? { x: 0, y: 0 } : { x: 1, y: 0 };
    const was = ${take(/\bwas = (.*);/)};
    const room = ${take(/\broom = (.*);/)};
    if (${take(/if \((clip\.w <= 0\.0 .*)\) \{/)}) return { kept: false, alpha: 1 };
    let alpha = 0.1;
    if (${take(/if \((nearest - farthest - 2\.0 \* slope > .*)\) \{/)}) alpha = ${take(/\balpha = (max\(alpha, .*)\);\n/)});
    return { kept: true, alpha };`;
  return new Function('at', body) as (at: At) => { kept: boolean; alpha: number };
}

for (const [backend, source] of [['WebGPU', wgsl], ['WebGL 2', TAA_FRAGMENT_GLSL]] as const) {
  test(`${backend}: a still silhouette keeps its history and is averaged, a moving one trails less`, () => {
    const at = rule(source);
    // A wall at 0.1 with a crate at 0.2 beside the pixel (reversed depth), which covered its centre the frame before.
    const edge = { old: 0.2, dc: 0.1, nearest: 0.2, farthest: 0.1, slope: 0, still: true };
    assert.deepEqual(at(edge), { kept: true, alpha: 0.1 });
    assert.deepEqual(at({ ...edge, still: false }), { kept: true, alpha: 0.35 });
    // The other way round: the crate at the centre now, the wall there before.
    assert.deepEqual(at({ ...edge, old: 0.1, dc: 0.2 }), { kept: true, alpha: 0.1 });
    // A surface nearer or farther than all nine pixels was something else.
    assert.equal(at({ ...edge, old: 0.3 }).kept, false);
    assert.equal(at({ ...edge, old: 0.05 }).kept, false);
  });
}
