// The replay scenes of tools/replay/scenes.ts against the digests recorded in replay-hashes.json:
// any change of physics results shows as a failing scene here and as a diff of that file.
// tools/replay-browsers.ts compares the same scenes in Chrome, Firefox and Safari.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REPLAY_EVERY, REPLAY_SCENES, replayScene, replaySteps } from '../../tools/replay/scenes.ts';

const record = JSON.parse(readFileSync(new URL('./replay-hashes.json', import.meta.url), 'utf8')) as { every: number; scenes: { [scene: string]: string } };

test('the record holds every scene, digested at the same interval', () => {
  assert.equal(record.every, REPLAY_EVERY);
  assert.deepEqual(Object.keys(record.scenes), [...REPLAY_SCENES]);
});

for (const scene of REPLAY_SCENES) {
  test(`${scene} replays as recorded`, () => {
    const got = replayScene(scene), want = record.scenes[scene].split(' ');
    const i = got.findIndex((h, k) => h !== want[k]);
    const at = i < 0 ? -1 : Math.min(i * REPLAY_EVERY, replaySteps(scene));
    assert.ok(i < 0 && got.length === want.length,
      `${scene} first differs from test/physics/replay-hashes.json in the digest taken after step ${at}. If the new results are intended, `
      + `retake them with: node tools/replay-browsers.ts --write --scenes ${scene}`);
  });
}
