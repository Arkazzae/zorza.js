import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { toHalf } from '../../src/gpu/resources.ts';
import { cone, newLight, writeLight } from '../../src/gi/producer.ts';
import { bakeLightmaps } from '../../src/gi/index.ts';
import { checkLightmapSet } from '../../src/render/environment.ts';
import type { SceneContent } from '../../src/scene-contract/content-types.ts';

const plane = {
  name: 'plane', positions: [-1,-1,0, 1,-1,0, 1,1,0, -1,1,0],
  normals: [0,0,1, 0,0,1, 0,0,1, 0,0,1], indices: [0,1,2, 0,2,3], lightmapUvs: [0,0,1,0,1,1,0,1],
};
const mesh = buildMesh(plane);
const room = { meshes: [mesh], statics: [{ mesh: 0 }] };
const sky = [0.25, 1, 2];
const settings = { tileSize: 8, samples: 64, bounces: 5, sky };
const lid = { mesh: 0, position: [0,0,1], scale: 1000, materials: [1] };
const blocked = { ...room, statics: [...room.statics, lid], materials: [{}, { color: [0,0,0], doubleSided: true }] };

test('constant sky gives E/pi exactly through both UV triangles, their seam and the gutter at 768 spp', async () => {
  const bake = await bakeLightmaps(room, { ...settings, samples: 768, probes: {
    bounds: { min: [-0.5,-0.5,0.2], max: [0.5,0.5,0.6] }, size: [2,2,2], maxRayDistance: 4,
  } });
  const scene: SceneContent = { ...room, ...bake };
  checkLightmapSet(scene.lightmaps!, 8192, 256);
  assert.equal(bake.grid?.includesSky, true);
  assert.equal(bake.paths, 16 * 768);
  assert.equal(bake.coveredTexels, 16);
  assert.deepEqual(bake.statics[0].lightmap, { atlas: 0, scale: [0.5,0.5], offset: [0.25,0.25] });
  const { data } = bake.lightmaps;
  for (let i = 0; i < 64; i++) {
    for (let c = 0; c < 3; c++) {
      assert.equal(data[4 * i + c], toHalf(sky[c]));
      assert.equal(data[4 * (i + 64) + c], 0);
    }
  }
  assert.ok(!('lightmap' in room.statics[0]));
});

test('black lid intercepts every path, moving it behind restores sky, and direct sun stays out of both layers', async () => {
  const options = { ...settings, receivers: [0], lights: [{ kind: 'directional' as const, direction: [0,0,-1], intensity: 30 }] };
  const closed = await bakeLightmaps(blocked, options);
  assert.ok(closed.lightmaps.data.every((v, i) => i % 4 === 3 || v === 0));
  const open = await bakeLightmaps({ ...blocked, statics: [room.statics[0], { ...lid, position: [0,0,-1] }] }, options);
  assert.deepEqual(open.lightmaps.data, (await bakeLightmaps(room, settings)).lightmaps.data);
});

test('a red diffuse return is separate from sky and converges with twice as many samples', async () => {
  const content = { ...blocked, materials: [{ color: [0,0,0] }, { color: [1,0,0], doubleSided: true }] };
  const opts = { ...settings, receivers: [0], sky: [0,0,0], lights: [{ kind: 'point' as const, position: [0,0,0.5], intensity: 3 }] };
  const run = async (samples: number) => {
    const { lightmaps: { data } } = await bakeLightmaps(content, { ...opts, samples });
    let total = 0;
    for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) {
      const o = 4 * (64 + y * 8 + x), h = data[o];
      assert.ok(h > 0 && h < 0x7c00);
      assert.equal(data[o + 1] + data[o + 2], 0);
      total += (1 + (h & 1023) / 1024) * 2 ** ((h >>> 10) - 15);
    }
    return total;
  };
  const a = await run(768), b = await run(1536);
  assert.ok(Math.abs(a - b) < 0.02 * b, `${a} vs ${b}`);
});

test('atlas layers, cancellation, missing charts and overlapping UVs are explicit', async () => {
  const pair = { ...room, statics: [room.statics[0], { mesh: 0, position: [3,0,0], scale: [-1,1,1] }] };
  const result = await bakeLightmaps(pair, { ...settings, tilesPerSide: 1 });
  assert.equal(result.lightmaps.atlasCount, 2);
  assert.equal(result.statics[1].lightmap?.atlas, 1);
  const controller = new AbortController();
  await assert.rejects(bakeLightmaps(pair, { ...settings, signal: controller.signal, onProgress: () => controller.abort() }), /abort/i);
  await assert.rejects(bakeLightmaps({ ...room, meshes: [buildMesh({ ...plane, lightmapUvs: undefined })] }, settings), /UV2/);
  const duplicate = buildMesh({ ...plane, indices: [0,1,2,0,1,2] });
  await assert.rejects(bakeLightmaps({ ...room, meshes: [duplicate] }, settings), /Overlapping/);
});

test('the spotlight matches the squared direct-light ramp including the narrow-angle guard', () => {
  const spot = newLight();
  for (const [innerAngle, outerAngle] of [[0.35, 0.6], [0.5999, 0.6], [0, 0.002]]) {
    writeLight(spot, { kind: 'spot', direction: [0,0,-1], position: [0,0,2], intensity: 1, innerAngle, outerAngle });
    const outside = Math.cos(outerAngle), inside = Math.cos(Math.min(innerAngle, outerAngle - 0.001));
    const d = 0.5 * (inside + outside);
    const expected = ((d - outside) / Math.max(1e-4, inside - outside)) ** 2;
    assert.ok(Math.abs(cone(spot, Math.sqrt(1 - d * d), 0, d) - expected) < 1e-10);
  }
});

test('probe baking keeps absent sky distinct from explicit black and reads input radiance once', async () => {
  const probes = { bounds: { min: [-0.5,-0.5,0.2], max: [0.5,0.5,0.6] }, size: [2,2,2], maxRayDistance: 4 } as const;
  const options = { probes, tileSize: 8, samples: 8 };
  assert.ok(!(await bakeLightmaps(room, options)).grid?.includesSky);
  let reads = 0, red = 0;
  const black = await bakeLightmaps(room, { ...options, get sky() {
    reads++;
    return { length: 3, get 0() { red++; return 0; }, 1: 0, 2: 0 };
  } });
  assert.ok(black.grid?.includesSky);
  assert.equal(red, 1);
  assert.equal(reads, 1);
});

test('rebaking a subset clears obsolete atlas bindings and zero padding keeps taps inside the tile', async () => {
  const pair = { ...room, statics: [{ mesh: 0 }, { mesh: 0, position: [3,0,0] }] };
  const a = await bakeLightmaps(pair, { ...settings, padding: 0 });
  for (let k = 0; k < 2; k++) {
    const { offset, scale } = a.statics[k].lightmap!;
    assert.equal(offset[0] * a.lightmaps.width, k * 8 + 0.5);
    assert.equal((offset[0] + scale[0]) * a.lightmaps.width, k * 8 + 7.5);
  }
  const b = await bakeLightmaps({ meshes: [mesh], statics: a.statics }, { ...settings, receivers: [1] });
  assert.ok(a.statics[0].lightmap);
  assert.equal(b.statics[0].lightmap, undefined);
  assert.equal(b.statics[1].lightmap?.atlas, 0);
});

test('zero bounces exclude direct-light returns in both the atlas and probes, and progress cannot change the probe light', async () => {
  const content = { ...blocked, materials: [{ color: [0,0,0] }, { color: [1,1,1], doubleSided: true }] };
  const measure = async (bounces: number) => {
    const lamp = { kind: 'spot' as const, position: [0,0,0.3], direction: [0,0,1], intensity: 6,
      innerAngle: 0.6, outerAngle: 1.15, range: 8 };
    let reads = 0;
    const result = await bakeLightmaps(content, { ...settings, sky: [0,0,0], bounces, receivers: [0],
      get lights() { reads++; return [lamp]; },
      probes: { bounds: { min: [-0.3,-0.3,0.1], max: [0.3,0.3,0.7] }, size: [2,2,2], maxRayDistance: 4 },
      onProgress() { lamp.intensity = 0; lamp.direction[2] = -1; },
    });
    assert.equal(reads, 1);
    assert.equal(result.lightmaps.data.some((v, i) => i % 4 !== 3 && v > 0), bounces !== 0);
    assert.equal(result.grid!.irradiance.some(v => v > 0), bounces !== 0);
  };
  await measure(0);
  await measure(1);
});

test('zero gutter places authored UVs on the same texel centres as the atlas transform', async () => {
  const options = { ...settings, padding: 0, samples: 8 };
  for (const tileSize of [2, 8]) {
    const full = await bakeLightmaps(room, { ...options, tileSize });
    assert.equal(full.coveredTexels, tileSize ** 2);
    for (let i = 0; i < tileSize ** 2; i++) assert.equal(full.lightmaps.data[i * 4], toHalf(sky[0]));
  }
  // An inset of 6% falls strictly between the outer centres and their neighbours.
  const inset = buildMesh({ ...plane, lightmapUvs: [0.06,0.06, 0.94,0.06, 0.94,0.94, 0.06,0.94] });
  const result = await bakeLightmaps({ ...room, meshes: [inset] }, options);
  assert.equal(result.coveredTexels, 36);
});
