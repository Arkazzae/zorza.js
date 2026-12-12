// node bench/gi/bake-room.ts [output.zgib]
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createDiffuseGi } from '../../src/gi/index.ts';
import { bakeGrid, readBake, sourceFingerprint } from './bake.ts';
import { states } from './rig.ts';
import { roomSource } from './room-source.ts';

const source = roomSource(states[1], 192);
const start = performance.now(), baked = await bakeGrid(source), solved = performance.now();
const file = process.argv[2];
if (file) await writeFile(file, baked.bytes, { flag: 'wx' });
const bytes = file ? await readFile(file) : baked.bytes;
const sourceHash = await sourceFingerprint(source);
const read = performance.now(), loaded = await readBake(bytes, sourceHash), end = performance.now();
assert.deepEqual(loaded, createDiffuseGi(source).bake());
console.log(JSON.stringify({ file: file ?? 'memory', version: 1, sourceHash, bytes: bytes.length, size: loaded.size,
  bakeMs: solved - start, loadMs: end - read, exact: true }));
