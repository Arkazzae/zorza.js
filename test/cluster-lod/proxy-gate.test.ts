import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClusterLodDag } from '../../bench/cluster-lod/dag/build.ts';
import { fixtures } from '../../bench/cluster-lod/gpu/fixtures.ts';
import { bakeField, type ProbeField } from '../../bench/cluster-lod/proxy/field.ts';
import { gate, passes } from '../../bench/cluster-lod/proxy/gate.ts';
import { DEFAULT_PROXY_FRACTION, GI_MAX_TRIANGLES, proxyCut, type ProxyMesh } from '../../bench/cluster-lod/proxy/proxy.ts';
import { placeMesh, SCENES, sceneOptions, sourceSphere, type SceneSpec } from '../../bench/cluster-lod/proxy/scenes.ts';
import { createDiffuseGi, type DiffuseGiGrid } from '../../src/gi/index.ts';

// The 20,000-triangle fixtures fit under the solver's limit, so here the full mesh and its proxy both go through
// createDiffuseGi, and the reference path that run.ts uses for denser meshes is checked against it.
const RAYS = 64;
const scene = (name: string) => SCENES.find(s => s.name === name)!;
const mesh = { sphere: fixtures.sphere(), torus: fixtures.torus() };
const placed = (spec: SceneSpec, positions: Float32Array, indices: Uint32Array, rays = RAYS) => {
  const source = mesh[spec.mesh as 'sphere' | 'torus'];
  return sceneOptions(spec, placeMesh(positions, indices, sourceSphere(source.positions, source.indices), spec), rays);
};
const same = (a: Float32Array, b: Float32Array) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
/** A solver grid as a field: the producer always publishes offsets. */
const fieldOf = (grid: DiffuseGiGrid): ProbeField => ({ size: grid.size, irradiance: grid.irradiance, visibility: grid.visibility, offsets: grid.offsets! });
const sameGrid = (grid: DiffuseGiGrid, field: ProbeField) => same(grid.irradiance, field.irradiance) && same(grid.visibility, field.visibility)
  && same(grid.offsets!, field.offsets);

test('Cluster LOD proxy gate: bakeField with the solver\'s rays is createDiffuseGi\'s grid bit for bit, another ray set is not', () => {
  // A probe outside everything, probes moved out of the 4-cell sphere, and a turned ring pressed into the wall.
  for (const name of ['sphere 1.5 cells', 'sphere 4 cells', 'torus on the wall']) {
    const spec = scene(name), source = mesh[spec.mesh as 'sphere' | 'torus'];
    const options = placed(spec, source.positions, source.indices), grid = createDiffuseGi(options).bake();
    assert.ok(sameGrid(grid, bakeField(options)), name);
    assert.ok(!sameGrid(grid, bakeField(options, 1)), `${name}: turn 1 gives the same grid`);
    if (name === 'sphere 4 cells') assert.ok(grid.offsets!.some(v => v !== 0), 'some probe moved out of the sphere');
  }
});

test('Cluster LOD proxy gate: the default proxy passes on the 1.5-cell sphere; a flipped proxy and the root cut fail', () => {
  const spec = scene('sphere 1.5 cells'), source = mesh.sphere, dag = buildClusterLodDag(source);
  const full = fieldOf(createDiffuseGi(placed(spec, source.positions, source.indices)).bake());
  const turns = [1, 2, 3].map(t => bakeField(placed(spec, source.positions, source.indices), t));
  const empty = bakeField(sceneOptions(spec, null, RAYS));
  const check = (positions: Float32Array, indices: Uint32Array) => {
    const proxy = fieldOf(createDiffuseGi(placed(spec, positions, indices)).bake());
    return gate({ full, proxy, turns, empty });
  };
  // With no fraction given, the cut is taken at the default, which must pass with the margin it was chosen by.
  const proxy = proxyCut(dag), result = check(proxy.positions, proxy.indices);
  assert.equal(proxy.fraction, DEFAULT_PROXY_FRACTION);
  console.log(`default proxy ${proxy.triangles} triangles: X/S ${result.ratios.map(r => r.toFixed(3)).join(' ')}, paired ${result.paired.worst.toFixed(2)}`);
  assert.ok(passes(result, 0.5), JSON.stringify(result));
  // The margin holds for the paired figure as well: 0.8 of a probe's own sampling error passes the gate, not the default.
  const close = { ...result, paired: { worst: 0.8, over: 0 } };
  assert.ok(passes(close) && !passes(close, 0.5), 'the margin is not applied to the paired figure');

  // Faults: the proxy's winding reversed, so probes see its back faces, and the root clusters of 160 triangles.
  const flipped = Uint32Array.from(proxy.indices);
  for (let t = 0; t < flipped.length; t += 3) [flipped[t + 1], flipped[t + 2]] = [flipped[t + 2], flipped[t + 1]];
  const roots = proxyCut(dag, { fraction: 1 });
  for (const [name, fault] of [['flipped', check(proxy.positions, flipped)], [`root cut of ${roots.triangles}`, check(roots.positions, roots.indices)]] as const) {
    console.log(`${name}: X/S ${fault.ratios.map(r => r.toFixed(3)).join(' ')}, paired ${fault.paired.worst.toFixed(2)} over ${fault.paired.over}`);
    assert.ok(!passes(fault), `${name} passes the gate`);
  }
});

test('Cluster LOD proxy gate: the 256-ray wall torus loses its margin when the scene forces a coarser cut', () => {
  // The smaller fixture lets the public producer bake both the source and the two proxies.
  const spec = scene('torus on the wall'), rays = 256, fraction = 2 ** -9.5;
  const source = mesh.torus, dag = buildClusterLodDag(source);
  const options = placed(spec, source.positions, source.indices, rays);
  const room = sceneOptions(spec, null, rays);
  const available = GI_MAX_TRIANGLES - room.meshes.reduce((sum, m) => sum + m.indices.length / 3, 0);
  const full = fieldOf(createDiffuseGi(options).bake()), empty = bakeField(room);
  const turns = [1, 2, 3].map(t => bakeField(options, t));
  const check = (cut: ProxyMesh) => {
    const proxy = fieldOf(createDiffuseGi(placed(spec, cut.positions, cut.indices, rays)).bake());
    return gate({ full, proxy, turns, empty });
  };
  const fine = proxyCut(dag, { fraction, maxTriangles: available });
  assert.ok(!fine.coarsened && fine.error <= fine.requestedError);
  assert.ok(passes(check(fine), 0.5));

  // Reserve the rest for other objects, leaving only enough for the 64-ray cut.
  const limited = proxyCut(dag, { fraction, maxTriangles: proxyCut(dag).triangles });
  assert.ok(limited.coarsened && limited.error > limited.requestedError);
  assert.ok(!passes(check(limited), 0.5));
});
