// RFC 22's off-proof on the recording fake WebGPU: an editable scene never edited makes the calls a scene without the
// option makes, with the same contents, but for its room for edits. That room is the material parameter buffer, sized
// for EDITABLE_MATERIALS, the frame uniform's count of material slots (counts.w), which is its stride, and COPY_DST on
// the arena's buffers. Before an
// edit slice changes how scenes are built, the same log of a scene without the option is compared between the two
// revisions (off-proof-scene.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordOffProof } from './off-proof-scene.ts';

test('the GPU call log of a scene is the same on every build', async () => {
  assert.deepEqual(await recordOffProof(false), await recordOffProof(false));
});

test('an editable scene never edited makes the same calls, with the same contents, but for its room for edits', async () => {
  const plain = await recordOffProof(false), editable = await recordOffProof(true);
  assert.equal(editable.length, plain.length);
  // The arena's buffers take COPY_DST (8), so that edits write meshes into them.
  const arenaBuffer = /^device\.createBuffer\(\{label:(vertices\.|indices\.)/;
  const room = (line: string): boolean => line.includes("label:material params,") || line.startsWith("queue.writeBuffer(buffer'material params'")
    || line.startsWith("queue.writeBuffer(buffer'frame'") || arenaBuffer.test(line);
  const differing = plain.flatMap((line, i) => (line === editable[i] ? [] : [i]));
  assert.ok(differing.length > 0, 'the material room shows in the log');
  for (const i of differing) {
    assert.ok(room(plain[i]) && room(editable[i]), `call ${i} differs outside the room for edits:\n  ${plain[i]}\n  ${editable[i]}`);
    // A frame uniform write differs in its contents only; an arena buffer in its usage only, by COPY_DST.
    if (plain[i].startsWith("queue.writeBuffer(buffer'frame'")) assert.equal(plain[i].replace(/bytes\(\d+,[0-9a-f]+\)/, ''), editable[i].replace(/bytes\(\d+,[0-9a-f]+\)/, ''));
    if (arenaBuffer.test(plain[i])) {
      const usage = (line: string): number => Number(/usage:(\d+)/.exec(line)![1]);
      assert.equal(usage(editable[i]), usage(plain[i]) | 8);
      assert.equal(plain[i].replace(/usage:\d+/, ''), editable[i].replace(/usage:\d+/, ''));
    }
  }
});
