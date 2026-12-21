// The measuring tracks of bench/tracks: what the fixtures hold, that they repeat, and that the committed manifests are
// what the paths give.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createManifest, parseManifest, serializeManifest, type TrackManifest } from '../../bench/tracks/manifest.ts';
import { buildTrackScene, terrainHeight, TRACKS, TRACK_INSTANCES, type TrackName, type TrackScene } from '../../bench/tracks/scenes.ts';
import type { FrameArrays } from '../../bench/shared/types.ts';

const text = (name: TrackName): string => readFileSync(new URL(`../../bench/tracks/manifests/${name}.json`, import.meta.url), 'utf8');
const manifest = (name: TrackName): TrackManifest => parseManifest(text(name));
const placements = (s: TrackScene): number => s.statics.count + (s.instances?.count ?? 0);
const arraysOf = (s: TrackScene): FrameArrays =>
  ({ instanceTrs: new Float32Array((s.instances?.count ?? 0) * 8), jointRotations: new Float32Array(0), lightPositions: s.lightPositions });

test('each fixture holds the instance count its name says, and the size knob thins it', () => {
  // The names give city100k and forest1m; the others are documented in docs/development/measurement-tracks.md.
  const counts = { city100k: 100_000, interior: 5_000, openfield: 20_000, forest1m: 1_000_000, mountains: 20_000 };
  assert.deepEqual(TRACK_INSTANCES, counts);
  for (const name of TRACKS) assert.equal(placements(buildTrackScene(name)), counts[name], name);
  assert.equal(placements(buildTrackScene('city100k', 0.1)), 10_000);
  // Structure stays however small the run: 32 × 32 towers and the ground.
  assert.equal(placements(buildTrackScene('city100k', 0.001)), 1025);
});

test('the same name and size give the same scene data', () => {
  for (const name of TRACKS) {
    const a = buildTrackScene(name, 0.05), b = buildTrackScene(name, 0.05);
    assert.deepEqual(a.statics, b.statics, name);
    assert.deepEqual(a.meshes, b.meshes, name);
    assert.deepEqual(a.textures, b.textures, name);
  }
});

test('the committed manifests are what the paths give', () => {
  for (const name of TRACKS) assert.equal(text(name), serializeManifest(createManifest(name)), name);
});

test('every track names a cut and a rapid turn that the poses carry out', () => {
  const heading = (m: TrackManifest, f: number): number => {
    const { eye, target } = m.frames[f];
    return Math.atan2(target[0] - eye[0], target[2] - eye[2]);
  };
  for (const name of TRACKS) {
    const m = manifest(name);
    const cuts = m.events.filter(e => e.name.startsWith('cut:')), turns = m.events.filter(e => e.name.startsWith('turn:'));
    assert.ok(cuts.length >= 1 && turns.length >= 1, name);
    for (const c of cuts) {
      const a = m.frames[c.from - 1].eye, b = m.frames[c.from].eye;
      assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 10, `${name} ${c.name} jumps`);
    }
    for (const t of turns) {
      let angle = Math.abs(heading(m, t.to) - heading(m, t.from));
      if (angle > Math.PI) angle = 2 * Math.PI - angle;
      assert.ok(angle > 1.4 && t.to - t.from <= 12, `${name} ${t.name}: ${angle} rad in ${t.to - t.from} frames`);
    }
    assert.equal(m.frames.filter(f => f.cut).length, cuts.length, `${name}: no unnamed cut`);
  }
  assert.ok(manifest('interior').events.some(e => e.name === 'turn:doorway'));
});

test('jitter is Halton (2, 3) about the pixel centre and restarts at a cut', () => {
  const m = manifest('interior');
  // Halton base 2: 1/2, 1/4, 3/4; base 3: 1/3, 2/3, 1/9. Offsets are those minus one half.
  const first = [[0, 1 / 3 - 0.5], [-0.25, 2 / 3 - 0.5], [0.25, 1 / 9 - 0.5]];
  const cut = m.events.find(e => e.name === 'cut:far-room')!.from;
  for (const start of [0, 8, cut]) first.forEach(([x, y], i) => {
    const [jx, jy] = m.frames[start + i].jitter;
    assert.ok(Math.abs(jx - x) < 1e-5 && Math.abs(jy - y) < 1e-5, `frame ${start + i}: ${jx}, ${jy}`);
  });
});

test('a manifest with missing data is refused', () => {
  const good = JSON.parse(text('openfield')) as Record<string, any>;
  const broken = (change: (m: Record<string, any>) => void, message: RegExp): void => {
    const m = structuredClone(good);
    change(m);
    assert.throws(() => parseManifest(JSON.stringify(m)), message);
  };
  broken(m => { m.version = 2; }, /version/);
  broken(m => { m.scene = 'moon'; }, /unknown scene/);
  broken(m => { m.frames = []; }, /no frames/);
  broken(m => { delete m.frames[3].jitter; }, /frame 3/);
  broken(m => { m.capture = [500]; }, /capture frame/);
  broken(m => { delete m.frames[80].cut; }, /no cut frame/);
  assert.throws(() => buildTrackScene('city100k', 0), /size/);
  assert.throws(() => buildTrackScene('city100k', 2), /size/);
});

/** Whether the point is inside an upright box placement of `mesh`-named structure (yaw only). */
function inside(s: TrackScene, names: RegExp, p: readonly number[]): string | null {
  const { statics, meshes } = s;
  for (let i = 0; i < statics.count; i++) {
    const m = meshes[statics.mesh[i]];
    if (!names.test(m.name)) continue;
    const o = i * 8, t = statics.trs, yaw = 2 * Math.atan2(t[o + 5], t[o + 7]);
    const dx = p[0] - t[o], dz = p[2] - t[o + 2], c = Math.cos(yaw), sn = Math.sin(yaw);
    const x = c * dx - sn * dz, y = p[1] - t[o + 1], z = sn * dx + c * dz;
    if (x > m.min[0] && x < m.max[0] && y > m.min[1] && y < m.max[1] && z > m.min[2] && z < m.max[2]) return `${m.name} ${i}`;
  }
  return null;
}

test('the camera never stands inside a tower, a wall or a trunk', () => {
  const structure = { city100k: /^tower/, interior: /^(wall|lintel)/, forest1m: /^trunk/ } as const;
  for (const [name, names] of Object.entries(structure)) {
    const s = buildTrackScene(name as TrackName, 0.01);
    for (const [i, f] of manifest(name as TrackName).frames.entries()) assert.equal(inside(s, names, f.eye), null, `${name} frame ${i}`);
  }
});

test('the mountain camera flies above the ground and inside the terrain bounds', () => {
  const s = buildTrackScene('mountains', 0.01);
  let top = 0;
  for (const m of s.meshes) if (m.name.startsWith('tile')) top = Math.max(top, m.max[1]);
  for (const [i, { eye }] of manifest('mountains').frames.entries()) {
    assert.ok(Math.abs(eye[0]) < 512 && Math.abs(eye[2]) < 512 && eye[1] < top, `frame ${i} is outside the terrain`);
    assert.ok(eye[1] > terrainHeight(eye[0], eye[2]) + 1, `frame ${i} is under the ground`);
  }
});

test('the interior door is shut until the turn to it and open before the camera reaches the doorway', () => {
  const s = buildTrackScene('interior', 0.1), a = arraysOf(s), m = manifest('interior');
  const free = (): [number, number] => {
    // The free edge of the door: its hinge plus 1.2 m along the leaf's local +X.
    const t = a.instanceTrs, yaw = 2 * Math.atan2(t[5], t[7]);
    return [t[0] + 1.2 * Math.cos(yaw), t[2] - 1.2 * Math.sin(yaw)];
  };
  const open = m.events.find(e => e.name === 'door:opens')!;
  s.update(open.from, a);
  const shut = free();
  assert.ok(Math.abs(shut[0] - 6) < 1e-5 && Math.abs(shut[1] + 3.6) < 1e-5, `shut across the doorway at x = 6: ${shut}`);
  s.update(open.to, a);
  const swung = free();
  assert.ok(Math.abs(swung[0] - 4.8) < 1e-5 && Math.abs(swung[1] + 2.4) < 1e-5, `swung into the first room: ${swung}`);
  assert.ok(m.frames[open.to].eye[0] < 4, 'the camera has not reached the doorway while the door swings');
});
