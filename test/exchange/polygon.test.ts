// Large polygons: what ear clipping costs as they grow, where it stops, and that a parse full of them can be aborted.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importObj, importPly } from '../../src/exchange/index.ts';
import { earBudget, EAR_LIMIT, EAR_WORK, pointTests, triangulatePolygon } from '../../src/exchange/polygon.ts';

/** A thick spiral arm: simple, with half of its corners turning right. x, y, z per corner. */
function spiral(n: number): number[] {
  const p: number[] = [];
  const point = (i: number, inset: number): void => { p.push((1 + i * 0.05 - inset) * Math.cos(i * 0.1), (1 + i * 0.05 - inset) * Math.sin(i * 0.1), 0); };
  for (let i = 0; i < n / 2; i++) point(i, 0);
  for (let i = n / 2 - 1; i >= 0; i--) point(i, 0.04);
  return p;
}

const ringOf = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

/** Twice the signed area of the outline in XY. */
function outlineArea(p: number[]): number {
  let sum = 0;
  for (let i = 0, n = p.length / 3; i < n; i++) {
    const a = i * 3, b = ((i + 1) % n) * 3;
    sum += p[a] * p[b + 1] - p[b] * p[a + 1];
  }
  return sum;
}

/** Every corner used, no triangle folded over and the areas adding up to the outline's: no overlap, no gap. */
function assertCovers(p: number[], out: number[]): void {
  const n = p.length / 3;
  assert.equal(out.length, (n - 2) * 3);
  assert.equal(new Set(out).size, n);
  let sum = 0;
  for (let t = 0; t < out.length; t += 3) {
    const [a, b, c] = [out[t] * 3, out[t + 1] * 3, out[t + 2] * 3];
    const area = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
    assert.ok(area >= -1e-9, `triangle ${t / 3} is folded`);
    sum += area;
  }
  assert.ok(Math.abs(sum - outlineArea(p)) < 1e-6 * Math.abs(sum), `${sum} is not ${outlineArea(p)}`);
}

test('a concave polygon is cut inside its outline up to the limit, with work that grows as the square', () => {
  const tests: number[] = [];
  for (const n of [EAR_LIMIT / 4, EAR_LIMIT / 2, EAR_LIMIT]) {
    const p = spiral(n), out: number[] = [];
    const before = pointTests;
    assert.equal(triangulatePolygon(p, ringOf(n), out, earBudget()), null);
    tests.push(pointTests - before);
    assertCovers(p, out);
  }
  // Twice the corners: four times the work, not eight.
  assert.ok(tests[1] < 5 * tests[0] && tests[2] < 5 * tests[1], tests.join());
  assert.ok(tests[2] < 1.2 * EAR_LIMIT ** 2, tests.join());
});

test('a concave polygon above the limit is reported as cut as a fan, not as broken', async () => {
  const n = EAR_LIMIT + 2, p = spiral(n);
  const lost = triangulatePolygon(p, ringOf(n), [], earBudget());
  assert.match(lost!, new RegExp(`concave polygon of more than ${EAR_LIMIT} corners`));
  assert.doesNotMatch(lost!, /not simple/);
  const obj = `${ringOf(n).map((i) => `v ${p[i * 3]} ${p[i * 3 + 1]} 0`).join('\n')}\nf ${ringOf(n).map((i) => i + 1).join(' ')}\n`;
  assert.deepEqual((await importObj(obj)).losses, [{ element: 'f', detail: lost }]);
});

test('the ear clipping of one file is bounded, however many large concave polygons it holds', async () => {
  const n = 1024, faces = 800, p = spiral(n), ring = ringOf(n);
  const alone = pointTests;
  triangulatePolygon(p, ring, [], earBudget());
  // Without a bound on the file, its faces would cost this several times over.
  assert.ok(faces * (pointTests - alone) > 2 * EAR_WORK, `${pointTests - alone} tests a face`);
  const obj = `${ring.map((i) => `v ${p[i * 3]} ${p[i * 3 + 1]} 0`).join('\n')}\n${`f ${ring.map((i) => i + 1).join(' ')}\n`.repeat(faces)}`;
  const before = pointTests;
  const result = await importObj(obj);
  assert.ok(pointTests - before <= EAR_WORK + n, `${pointTests - before}`);
  assert.equal(result.losses.length, 1);
  assert.equal(result.losses[0].element, 'f');
  assert.match(result.losses[0].detail, /cut as a fan.*too much ear clipping/);
  // Every face still gives all of its triangles.
  assert.equal(result.meshes[0].submeshes[0].indexCount, faces * (n - 2) * 3);
  // The next file starts with the whole budget.
  const one = `${obj.slice(0, obj.indexOf('\nf '))}\nf ${ring.map((i) => i + 1).join(' ')}\n`;
  assert.deepEqual((await importObj(one)).losses, []);
});

test('a parse of a few large polygons can be stopped between them', async () => {
  const n = 1024, faces = 40, p = spiral(n), ring = ringOf(n);
  const obj = `${ring.map((i) => `v ${p[i * 3]} ${p[i * 3 + 1]} 0`).join('\n')}\n${`f ${ring.map((i) => i + 1).join(' ')}\n`.repeat(faces)}`;
  const ply = `ply\nformat ascii 1.0\nelement vertex ${n}\nproperty float x\nproperty float y\nproperty float z\nelement face ${faces}\nproperty list ushort ushort vertex_indices\nend_header\n`
    + `${ring.map((i) => `${p[i * 3]} ${p[i * 3 + 1]} 0`).join('\n')}\n${`${n} ${ring.join(' ')}\n`.repeat(faces)}`;
  for (const [run, text] of [[importObj, obj], [importPly, ply]] as const) {
    const abort = new AbortController();
    const before = pointTests;
    const parse = run(text, { signal: abort.signal });
    setTimeout(() => abort.abort(new Error('stop')), 0);
    await assert.rejects(parse, /stop/);
    // Far from all of the faces were cut when the parse stopped.
    assert.ok(pointTests - before < faces / 2 * n * n, `${pointTests - before}`);
  }
});
