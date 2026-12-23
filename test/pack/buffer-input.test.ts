// A Node Buffer is a Uint8Array whose slice() is a view, and it or any subarray may start at an odd offset. Every
// reading of one gives what a plain copy of the same bytes gives.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodeReducedClipSection, encodeReducedClipSection } from '../../src/asset/pack-format.ts';
import { openPack, openPackStream } from '../../src/asset/pack-reader.ts';
import { analyzeAsset } from '../../src/pack/analyze.ts';

const fixtures = ['legacy-0.5.0.bin', 'materials-0.7.2.bin'];
const read = (name: string): Buffer => readFileSync(new URL(`../asset/fixtures/${name}`, import.meta.url));

/** The bytes as a Buffer and as a plain subarray, each starting `at` bytes into a larger allocation. */
function placed(bytes: Uint8Array, at: number): Uint8Array[] {
  const buffer = Buffer.alloc(bytes.length + at + 3, 0xab);
  buffer.set(bytes, at);
  return [buffer.subarray(at, at + bytes.length), new Uint8Array(buffer.buffer, buffer.byteOffset + at, bytes.length)];
}

test('analyzeAsset reads a Buffer and a subarray as it reads a copy', async () => {
  for (const name of fixtures) {
    const whole = read(name), expected = await analyzeAsset(new Uint8Array(whole));
    assert.deepEqual(await analyzeAsset(whole), expected, name);
    for (const at of [0, 1, 4, 5]) {
      for (const bytes of placed(new Uint8Array(whole), at)) assert.deepEqual(await analyzeAsset(bytes), expected, `${name} at ${at}`);
    }
  }
  // Worked out from legacy-0.5.0.source.ts: without the fix, 17 vertices and 544 stream bytes.
  const [mesh] = (await analyzeAsset(read(fixtures[0]))).meshes;
  assert.deepEqual([mesh.vertices, mesh.streamBytes], [28, 896]);
});

test('openPack and openPackStream give a Buffer the content they give a copy', async () => {
  for (const name of fixtures) {
    const whole = new Uint8Array(read(name)), expected = await (await openPack(whole.slice())).content();
    const pack = await openPack(whole.slice());
    const clips = await Promise.all(pack.toc.clips.map((_, i) => pack.clip(i)));
    const skeletons = await Promise.all(pack.toc.skeletons.map((_, i) => pack.skeleton(i)));
    for (const at of [0, 1, 4, 5]) {
      for (const bytes of placed(whole, at)) {
        const streamed = await openPackStream(new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 1001) controller.enqueue(bytes.subarray(i, i + 1001));
            controller.close();
          },
        }));
        for (const opened of [await openPack(bytes), streamed]) {
          const content = await opened.content();
          assert.equal(content.meshes.length, expected.meshes.length);
          content.meshes.forEach((m, i) => {
            for (const key of ['vertices', 'indices'] as const) assert.deepEqual(new Uint8Array(m[key]), new Uint8Array(expected.meshes[i][key]), `${name} at ${at}`);
          });
          assert.deepEqual(content.materials, expected.materials);
          assert.deepEqual(await Promise.all(pack.toc.clips.map((_, i) => opened.clip(i))), clips);
          assert.deepEqual(await Promise.all(pack.toc.skeletons.map((_, i) => opened.skeleton(i))), skeletons);
        }
      }
    }
  }
});

test('a reduced clip section in a Buffer at any offset decodes to the same tables', () => {
  const fields = {
    frameRate: 30, frameCount: 10, channelJoint: Uint16Array.of(0, 1), channelPath: Uint8Array.of(0, 1), channelKind: Uint8Array.of(0, 1),
    channelKeyCount: Uint32Array.of(2, 2), channelFirstKey: Uint32Array.of(0, 2), channelRange: new Float32Array(12).fill(0.5),
    keyFrames: Uint16Array.of(0, 9, 0, 9), keyValues: Uint16Array.from({ length: 12 }, (_, i) => i * 1000),
  };
  const section = encodeReducedClipSection(fields);
  for (const at of [0, 1, 2, 3]) {
    for (const bytes of placed(section, at)) assert.deepEqual(decodeReducedClipSection(bytes, 2, 'clip'), fields, `at ${at}`);
  }
});
