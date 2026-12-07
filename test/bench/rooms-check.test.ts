// The rooms examples/rooms-check streams (bench/gen/rooms-check.ts): each room its own pack with a fine level (floor,
// walls, door frame) and a coarse one (floor and door frame), the door's image shared by key across every room.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roomPacks } from '../../bench/gen/rooms-check.ts';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';

test('the rooms-check rooms: two levels each, the door shared by key across rooms and levels', async () => {
  const packs = await Promise.all(roomPacks(2).map((bytes) => openPack(bytes)));
  const levels = await Promise.all(packs.flatMap((p, k) => [`room${k}`, `room${k}-far`].map((model) => packLevel(p, [{ model, position: [0, 0, 0] }], { compression: { bc: true } }))));
  const door = levels.map((l) => l.textureKeys[l.textures.findIndex((t) => t.name === 'door')]);
  assert.equal(new Set(door).size, 1, 'one key for the door in every room and level');
  assert.match(door[0], /bc7-rgba-unorm-srgb/);
  // The fine level has the walls' material besides the floor's and the door's.
  assert.deepEqual(levels.map((l) => l.materials.length), [3, 2, 3, 2]);
});
