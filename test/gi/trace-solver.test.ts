// The tracing core side by side with today's GI tracer on every solver ray of the other GI tests. Each
// DiffuseRayQuery call is mirrored into a ProbeRayQuery on the same meshes, poses and ray; the solver keeps today's
// result, so the tests run unchanged. A closest hit must agree on hit or miss, mesh, side and the rounded-origin flag,
// with distances equal at zero and within 1e-4 relative elsewhere; a shadow ray must agree on hit or miss; a replay
// of a current hit must give the same distance within 1e-4 relative.
//
// Two differences follow from the records holding every mesh in f32 and are counted, not failed: a probe on a face of
// a double mesh that f32 moves starts from the face's record (`moved`, as today for float32 meshes), and a ray from a
// probe on the edge where two such faces meet may see a face at 0 that the other tracer passes (`edges`). On fixtures
// whose double meshes f32 represents exactly, both counts are zero and the probe data are equal bit for bit.
// frame-allocations.test.ts is left out: the mirror allocates.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, beforeEach, test } from 'node:test';
import { DiffuseRayQuery, type DiffuseMesh } from '../../src/gi/geometry.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';

interface Tally {
  closest: number; shadow: number; replay: number; stale: number; triangle: number; moved: number; edges: string[]; disagreements: string[];
}

const tallies = new Map<string, Tally>();
/** Largest shading-point shift of a `moved` hit, relative to the probe's largest coordinate (or 1). */
let shift = 0;
let current = 'outside a test';
const tally = (): Tally => {
  let entry = tallies.get(current);
  if (entry === undefined) tallies.set(current, entry = { closest: 0, shadow: 0, replay: 0, stale: 0, triangle: 0, moved: 0, edges: [], disagreements: [] });
  return entry;
};

const scenes = new WeakMap<readonly DiffuseMesh[], { scene: ProbeScene; meshes: DiffuseMesh[] }>();
const mirrors = new WeakMap<DiffuseRayQuery, { query: ProbeRayQuery; scene: ProbeScene; prepared: boolean }>();

/** The core's scene for this mesh array, rebuilt if the array's meshes changed, with today's poses. */
function sceneFor(meshes: readonly DiffuseMesh[]): ProbeScene {
  let entry = scenes.get(meshes);
  if (entry === undefined || entry.meshes.length !== meshes.length || entry.meshes.some((mesh, i) => mesh !== meshes[i])) {
    entry = { scene: new ProbeScene(meshes), meshes: [...meshes] };
    scenes.set(meshes, entry);
  }
  entry.scene.sync();
  return entry.scene;
}

function mirrorFor(query: DiffuseRayQuery, meshes: readonly DiffuseMesh[], prepared: boolean): ProbeRayQuery {
  const scene = sceneFor(meshes);
  let entry = mirrors.get(query);
  if (entry === undefined || entry.scene !== scene || (prepared && !entry.prepared)) {
    entry = { query: new ProbeRayQuery(scene, prepared ? meshes.length : 0), scene, prepared: prepared || entry?.prepared === true };
    mirrors.set(query, entry);
  }
  return entry.query;
}

const close = (a: number, b: number): boolean => a === b || Math.abs(a - b) <= 1e-4 * Math.max(Math.abs(a), Math.abs(b));
const describe = (q: { mesh: number; triangle: number; front: boolean; distance: number; rounded: boolean }, hit: boolean): string =>
  hit ? `mesh ${q.mesh} triangle ${q.triangle} ${q.front ? 'front' : 'back'} at ${q.distance}${q.rounded ? ' rounded' : ''}` : 'miss';

const proto = DiffuseRayQuery.prototype;
const original = { prepare: proto.preparePrimary, trace: proto.trace, replay: proto.replay };
proto.preparePrimary = function (this: DiffuseRayQuery, meshes: readonly DiffuseMesh[], ray: Float64Array): void {
  original.prepare.call(this, meshes, ray);
  mirrorFor(this, meshes, true).preparePrimary(meshes, ray);
};
proto.trace = function (this: DiffuseRayQuery, meshes: readonly DiffuseMesh[], ray: Float64Array, any: boolean): boolean {
  const before = Float64Array.from(ray);
  const hit = original.trace.call(this, meshes, ray, any);
  const entry = mirrors.get(this), mirror = entry !== undefined && entry.scene === sceneFor(meshes) ? entry.query : mirrorFor(this, meshes, false);
  const found = mirror.trace(meshes, before, any);
  const counts = tally();
  if (any) {
    counts.shadow++;
    if (found !== hit) counts.disagreements.push(`shadow ray [${[...before]}]: today ${hit ? 'hit' : 'miss'}, core ${found ? 'hit' : 'miss'}`);
    return hit;
  }
  counts.closest++;
  // The core keeps every mesh in f32 and moves a probe that lies on a face of a double mesh onto the face's f32
  // record, as today's tracer does for float32 meshes only: today reports a plain hit at 0 there, the core a rounded
  // one, whose shading point moves by the f32 rounding of the probe's position. Measured below as `moved`.
  const moved = hit && found && !this.rounded && mirror.rounded && !meshes[this.mesh].float32Positions && this.distance === 0;
  const same = found === hit && (!hit || (mirror.mesh === this.mesh && mirror.front === this.front && (mirror.rounded === this.rounded || moved)
    && (this.distance === 0 || mirror.distance === 0 ? this.distance === mirror.distance : close(this.distance, mirror.distance))
    && (!this.rounded || [0, 1, 2].every(k => close(this.originOffset[k], mirror.originOffset[k])))));
  if (!same) {
    // A probe on the edge where faces of two meshes meet decides a ray leaving along the edge by the sign of a
    // barycentric that is zero up to rounding. When f32 records move a double mesh's edge, that decision can go
    // either way: one tracer sees a face at 0, the other passes it.
    const atZero = (h: boolean, q: { distance: number }): boolean => !h || q.distance === 0;
    const inexact = (h: boolean, q: { mesh: number }): boolean => !h || (!meshes[q.mesh].float32Positions && sceneFor(meshes).exact[q.mesh] === 0);
    const edge = atZero(hit, this) && atZero(found, mirror) && inexact(hit, this) && inexact(found, mirror) && (hit || found);
    (edge ? counts.edges : counts.disagreements).push(`closest ray [${[...before]}]: today ${describe(this, hit)}, core ${describe(mirror, found)}`);
  } else {
    if (hit && mirror.triangle !== this.triangle) counts.triangle++;
    if (moved) {
      counts.moved++;
      const o = mirror.originOffset, scale = Math.max(Math.abs(before[0]), Math.abs(before[1]), Math.abs(before[2]), 1);
      shift = Math.max(shift, Math.hypot(o[0], o[1], o[2]) / scale);
    }
  }
  return hit;
};
proto.replay = function (this: DiffuseRayQuery, meshes: readonly DiffuseMesh[], ray: Float64Array, mesh: number, triangle: number, front: boolean, rounded: boolean): void {
  // The solver replays a cached hit before it knows whether a moved mesh made it stale, and traces again if so. Only
  // a replay of the hit that today's tracer finds now is compared; tracing here and replaying again leaves the query
  // as the solver expects it.
  const counts = tally(), mirror = mirrorFor(this, meshes, true);
  const current = original.trace.call(this, meshes, ray, false) && this.mesh === mesh && this.triangle === triangle
    && this.front === front && this.rounded === rounded;
  original.replay.call(this, meshes, ray, mesh, triangle, front, rounded);
  if (!current) { counts.stale++; return; }
  mirror.replay(meshes, ray, mesh, triangle, front, rounded);
  counts.replay++;
  if (!close(this.distance, mirror.distance)) counts.disagreements.push(`replay of mesh ${mesh} triangle ${triangle}: today ${this.distance}, core ${mirror.distance}`);
};

beforeEach(context => { current = context.fullName; });
after(() => {
  proto.preparePrimary = original.prepare;
  proto.trace = original.trace;
  proto.replay = original.replay;
});

const files = readdirSync(import.meta.dirname).filter(name => name.endsWith('.test.ts') && !name.startsWith('trace-') && name !== 'frame-allocations.test.ts').sort();
for (const name of files) await import(`./${name}`);

test('the tracing core agrees with today\'s tracer on every solver ray of the GI tests', () => {
  current = 'summary';
  let closest = 0, shadow = 0, replay = 0, stale = 0, triangle = 0, moved = 0;
  const disagreements: string[] = [], edges = new Set<string>();
  for (const [name, counts] of tallies) {
    if (name === 'summary') continue;
    closest += counts.closest; shadow += counts.shadow; replay += counts.replay; stale += counts.stale; triangle += counts.triangle; moved += counts.moved;
    for (const line of counts.disagreements) disagreements.push(`${name}: ${line}`);
    for (const line of counts.edges) edges.add(`${name}: ${line}`);
  }
  console.log(`${files.length} files, ${tallies.size - 1} tests: ${closest} closest rays, ${shadow} shadow rays, ${replay} replays of a current hit (${stale} of a stale one skipped); `
    + `${triangle} closest hits on another triangle of the same mesh at the same distance; ${moved} hits at 0 on a double mesh `
    + `moved onto its f32 face by at most ${shift} of the probe's coordinates; ${edges.size} distinct rays along an edge of a double `
    + `mesh that f32 moves; ${disagreements.length} other disagreements`);
  for (const line of edges) console.log(`EDGE ${line}`);
  for (const line of disagreements) console.log(`DISAGREE ${line}`);
  assert.ok(closest > 10_000 && shadow > 1000 && replay > 100, 'the mirror saw the solver rays');
  assert.deepEqual(disagreements, []);
  assert.ok(edges.size <= 1e-4 * closest, `${edges.size} rays along an edge of a double mesh that f32 moves`);
});
