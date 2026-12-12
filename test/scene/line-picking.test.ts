// Picking a scene's line sets (src/scene/line-picking.ts) over the renderer's live sets: only visible pickable sets
// take part; an update is seen through the set's version, a new world matrix in place; a destroyed set's entry goes;
// and a steady pick allocates nothing.

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { createLinePicker, pickLineSets, type PickableLineSet, type PickableLineSets } from '../../src/scene/line-picking.ts';
import type { LineRenderer } from '../../src/render/line-pass.ts';
import { createPrimitiveHit, type PickLinesSource } from '../../src/scene/primitive-picking.ts';

const VIEW = { x: 0, y: 0, width: 800, height: 600 };

// The renderer's line sets are what the picker reads, as they are (a type error here means the two parted).
export const rendererSetsArePickable = (r: LineRenderer): PickableLineSets => r;

function camera() {
  const cam = createCamera({ near: 0.5, fovY: Math.PI / 2 });
  lookAt(cam, 0, 0, 0, 0, 0, -1);
  updateCamera(cam, 800 / 600);
  return cam;
}

/** A line set as the renderer keeps one: a description, a live world matrix, a version bumped by update(). */
function lineSet(handle: number, desc: PickLinesSource, over: Partial<PickableLineSet> = {}): PickableLineSet & { update(d: PickLinesSource): void } {
  const s = {
    handle, desc, world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), version: 0, pickable: true, visible: true, ...over,
    update(d: PickLinesSource) { s.desc = d; s.version++; },
  };
  return s;
}

const through = { kind: 'segments' as const, positions: [-1, 0, -10, 1, 0, -10], size: 4 };

test('only visible, pickable sets are hit; the hit names the set by its handle', () => {
  const cam = camera(), hit = createPrimitiveHit(), picker = createLinePicker();
  const near = lineSet(3, { kind: 'points', positions: [0, 0, -5], size: 8 }, { pickable: false });
  const far = lineSet(4, through);
  const hidden = lineSet(5, { kind: 'points', positions: [0, 0, -2], size: 8 }, { visible: false });
  const lines = { sets: [near, far, hidden] };
  assert.ok(pickLineSets(picker, lines, cam, VIEW, 400, 300, hit));
  assert.deepEqual([hit.handle, hit.kind, hit.ordinal], [4, 'segment', 0]);
  (hidden as { visible: boolean }).visible = true;
  assert.ok(pickLineSets(picker, lines, cam, VIEW, 400, 300, hit));
  assert.equal(hit.handle, 5, 'shown again: the nearest');
});

test('an update is seen through the version; a new world matrix in place; a destroyed set\'s entry goes', () => {
  const cam = camera(), hit = createPrimitiveHit(), picker = createLinePicker();
  const s = lineSet(1, through), lines = { sets: [s] as PickableLineSet[] };
  assert.ok(pickLineSets(picker, lines, cam, VIEW, 400, 300, hit));
  // Moved up 3 m by an update: the cursor at the centre misses, until the world matrix brings it back.
  s.update({ ...through, positions: [-1, 3, -10, 1, 3, -10] });
  assert.equal(pickLineSets(picker, lines, cam, VIEW, 400, 300, hit), false);
  s.world[13] = -3;
  assert.ok(pickLineSets(picker, lines, cam, VIEW, 400, 300, hit));
  assert.ok(Math.abs(hit.point[1]) < 1e-6 && Math.abs(hit.point[2] + 10) < 1e-6);
  // Destroyed (gone from the renderer's sets): its entry is dropped at the next pick.
  const t = lineSet(2, through);
  lines.sets = [t];
  pickLineSets(picker, lines, cam, VIEW, 400, 300, hit);
  assert.deepEqual([...picker.entries.keys()], [2]);
});

test('a steady pick allocates nothing', () => {
  const script = fileURLToPath(new URL('./line-picking-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  const run = spawnSync(process.execPath, [...flags, script], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal || 'line picking allocation probe failed');
});
