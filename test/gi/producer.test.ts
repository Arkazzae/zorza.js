import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  createDiffuseGi, createWorkerDiffuseGi, type DiffuseGiMesh, type DiffuseGiOptions, type DiffuseGiVec3, type DiffuseGiWorkerPort,
} from '../../src/gi/index.ts';
import { DiffuseMesh, FLOAT32_LIMIT, hypotInto } from '../../src/gi/geometry.ts';
import { createDiffuseGiCore } from '../../src/gi/producer.ts';
import { workerOptions } from '../../src/gi/protocol.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';
import { DIELECTRIC_F0, IRRADIANCE_GRID_MAX_PROBES } from '../../src/core/shading-constants.ts';
import { torusProxy } from '../../bench/gi/trace/fixtures.ts';

const floor: DiffuseGiMesh = {
  positions: [-80, 0, -80, -80, 0, 80, 80, 0, -80, 80, 0, 80],
  indices: [0, 1, 2, 2, 1, 3], albedo: [0.8, 0.2, 0.1],
};
const options: DiffuseGiOptions = {
  bounds: { min: [-0.08, 0.9, -0.08], max: [0.08, 1.1, 0.08] },
  size: [2, 2, 2], raysPerProbe: 256, maxRayDistance: 100,
  meshes: [floor], lights: [{ kind: 'directional', direction: [0, -1, 0], intensity: Math.PI }],
};

function channel(data: Float32Array, probe: number, lobe: number, color: number): number {
  return data[probe * 18 + lobe * 3 + color];
}

test('GI ray traversal preserves parallel bounds and strict ray distances across rigid transforms', () => {
  const input: DiffuseGiMesh = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], albedo: [1, 1, 1] };
  const mesh = new DiffuseMesh(input), meshes = [mesh], scene = new ProbeScene(meshes, [input]), ray = new ProbeRayQuery(scene);
  const trace = (values: number[], any: boolean) => ray.trace(meshes, Float64Array.from(values), any);
  assert.ok(trace([0, 0.5, 1, -0, 0, -1, 2, 0], false));
  assert.equal(ray.distance, 1);
  assert.ok(!trace([-Number.EPSILON, 0.5, 1, 0, 0, -1, 2, 0], false));
  assert.ok(!trace([0, 0.5, 1, 0, 0, -1, 1, 0], true));
  assert.ok(!trace([0, 0.5, 1, 0, 0, -1, 2, 1], true));

  mesh.setTransform([1, 0, 0], [0, 0, 1, 1]);
  scene.sync();
  assert.ok(trace([0.75, 0.25, 1, 0, 0, -1, 2, 0], true));
  mesh.setTransform([2, 0, 0]);
  scene.sync();
  assert.ok(trace([1.75, 0.25, 1, 0, 0, -1, 2, 0], true));
  mesh.setTransform([2, 0, 0], [0, 0, 0, -1]);
  scene.sync();
  assert.ok(!trace([1.75, 0.25, 1, 0, 0, -1, 2, 0], true));
  assert.ok(trace([2.25, 0.25, 1, 0, 0, -1, 2, 0], true));
});

test('a rounded local origin stays on the face even for a grazing ray', () => {
  const localY = 12345.68;
  const input: DiffuseGiMesh = {
    positions: Float32Array.from([-2, localY, -2, -2, localY, 2, 2, localY, -2]),
    indices: [0, 1, 2], position: [0, -localY, 0], albedo: [1, 1, 1],
  };
  const meshes = [new DiffuseMesh(input)], primary = new ProbeRayQuery(new ProbeScene(meshes, [input]), 1);
  const ray = new Float64Array([-1, 0, -1, 1, -1e-12, 0, 20, 0]);
  primary.preparePrimary(meshes, ray);
  assert.ok(primary.trace(meshes, ray, false));
  assert.equal(primary.distance, 0);
  assert.equal(primary.originOffset[1], Math.fround(localY) - localY);
  ray[4] = -ray[4];
  assert.ok(!primary.trace(meshes, ray, false));

  // The actual origin is now outside the triangle's float32 rounding interval.
  ray[1] = -0.003;
  ray[3] = 0;
  ray[4] = 1;
  primary.preparePrimary(meshes, ray);
  assert.ok(primary.trace(meshes, ray, false));
  assert.ok(!primary.front && primary.distance > 0);
});

test('the allocation-free length and float32 range checks agree with Math.hypot and Math.fround bit for bit', () => {
  // A fixed linear congruential sequence over signs, magnitudes from 1e-300 to 1e300, zeros and repeats.
  let seed = 12345;
  const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const value = (): number => {
    const pick = next();
    if (pick < 0.1) return 0;
    if (pick < 0.15) return -0;
    return (next() < 0.5 ? -1 : 1) * next() * 10 ** Math.floor(next() * 600 - 300);
  };
  const v = new Float64Array(5);
  for (let i = 0; i < 20_000; i++) {
    const count = 3 + (i & 1);
    for (let k = 0; k < count; k++) v[k] = i % 7 === 0 && k > 0 ? v[0] : value();
    hypotInto(v, count);
    const expected = count === 3 ? Math.hypot(v[0], v[1], v[2]) : Math.hypot(v[0], v[1], v[2], v[3]);
    assert.ok(Object.is(v[count], expected), `${[...v.subarray(0, count)]}: ${v[count]} against ${expected}`);
  }
  v[0] = NaN; hypotInto(v, 4); assert.ok(Number.isNaN(v[4]));
  v[0] = Infinity; hypotInto(v, 4); assert.ok(Number.isNaN(v[4]));
  for (const x of [FLOAT32_LIMIT, 3.4028234663852886e38, 3.4028235e38, 1e39, Infinity, NaN, 0, 1e-45]) {
    for (const signed of [x, -x]) {
      assert.equal(signed > -FLOAT32_LIMIT && signed < FLOAT32_LIMIT, Number.isFinite(Math.fround(signed)), `${signed}`);
    }
  }
});

test('standalone diffuse GI integrates the illuminated floor in linear normalized units', () => {
  const producer = createDiffuseGi(options);
  assert.equal(producer.pendingProbes, 8);
  assert.ok(producer.grid.visibility.every(value => value === 1));
  assert.equal(producer.bake(), producer.grid);
  assert.equal(producer.pendingProbes, 0);
  for (let probe = 0; probe < 8; probe++) {
    for (let c = 0; c < 3; c++) {
      // Directional irradiance π and a large plane give the engine's dielectric diffuse, (1 − F0) × albedo, less a
      // Schlick share of at most 0.22% for light from overhead.
      const lobe = channel(producer.grid.irradiance, probe, 3, c), expected = (1 - DIELECTRIC_F0) * floor.albedo[c];
      assert.ok(lobe < expected && lobe > expected * 0.997, `${lobe} against ${expected}`);
      assert.equal(channel(producer.grid.irradiance, probe, 2, c), 0);
    }
    const first = producer.grid.visibility[probe * 12 + 6];
    const second = producer.grid.visibility[probe * 12 + 7];
    assert.ok(first > 0 && first < 0.1);
    assert.ok(second >= first * first && second <= first);
  }
  assert.ok(producer.grid.irradiance.every(Number.isFinite));
});

test('shadow rays respect the point-light range and skipped lights in a mixed rig', () => {
  const point = { kind: 'point', position: [0, 1, 0], intensity: 12, color: [1, 0, 0] } as const;
  const sun = { kind: 'directional', direction: [0, -1, 0], intensity: 2, color: [0, 1, 0] } as const;
  const disabled = { ...sun, intensity: 0 };
  const delta = 2 ** -20;
  const solve = (lights: DiffuseGiOptions['lights']) => {
    // At probe 0 every floor hit is at the origin, exactly one unit from the point light.
    const gi = createDiffuseGi({
      ...options, bounds: { min: [0, 0, 0], max: [0.125, 0.25, 0.125] }, lights, sky: [0, 0, 0.25],
    });
    const { rays } = gi.update(1);
    return { rays, irradiance: gi.grid.irradiance.subarray(0, 18) };
  };
  const dark = solve([]);
  assert.equal(channel(dark.irradiance, 0, 2, 2), 0.25, 'rays leaving the floor return the sky');
  for (const range of [1 - delta, 1]) {
    // At the cutoff the light would produce zero even if a shadow ray were incorrectly traced.
    assert.deepEqual(solve([{ ...point, range }]), dark);
  }
  const inside = { ...point, range: 1 + delta };
  const red = solve([inside]), green = solve([sun]);
  assert.ok(channel(red.irradiance, 0, 3, 0) > 0);
  assert.ok(channel(green.irradiance, 0, 3, 1) > 0);
  const combined = solve([disabled, inside, disabled, sun]);
  assert.equal(combined.rays, red.rays + green.rays - dark.rays);
  for (let lobe = 0; lobe < 6; lobe++) {
    assert.equal(channel(combined.irradiance, 0, lobe, 0), channel(red.irradiance, 0, lobe, 0));
    assert.equal(channel(combined.irradiance, 0, lobe, 1), channel(green.irradiance, 0, lobe, 1));
    assert.equal(channel(combined.irradiance, 0, lobe, 2), channel(dark.irradiance, 0, lobe, 2));
  }
});

test('grazing light loses the Schlick share of the dielectric diffuse that the engine applies', () => {
  // Elevation 0.2 rad with the same irradiance π: V·H falls for rays seen against the light, so the bounce drops
  // below the overhead case (0.9597-0.9599 of albedo) to about 0.945.
  const elevation = 0.2;
  const producer = createDiffuseGi({
    ...options, lights: [{ kind: 'directional', direction: [-Math.cos(elevation), -Math.sin(elevation), 0], intensity: Math.PI / Math.sin(elevation) }],
  });
  producer.bake();
  for (let probe = 0; probe < 8; probe++) {
    const ratio = channel(producer.grid.irradiance, probe, 3, 0) / floor.albedo[0];
    assert.ok(ratio > 0.94 && ratio < 0.95, `${ratio}`);
  }
});

test('direct visibility blocks bounce lighting without obscuring the probe-facing relay', () => {
  const aboveProbe: DiffuseGiMesh = { ...floor, position: [0, 2, 0], albedo: [0, 0, 0] };
  const without = createDiffuseGi({ ...options, raysPerProbe: 1024 });
  without.bake();
  const withBlocker = createDiffuseGi({ ...options, meshes: [floor, aboveProbe], raysPerProbe: 1024 });
  withBlocker.bake();
  assert.ok(channel(without.grid.irradiance, 0, 3, 0) > 0.76);
  assert.equal(channel(withBlocker.grid.irradiance, 0, 3, 0), 0);
  const moment = 6;
  assert.equal(withBlocker.grid.visibility[moment], without.grid.visibility[moment]);
  withBlocker.setMeshTransform(1, [180, 0, 0]);
  assert.equal(withBlocker.pendingProbes, 8);
  assert.equal(channel(withBlocker.grid.irradiance, 0, 3, 0), 0);
  const update = withBlocker.update(3);
  assert.deepEqual({ start: update.start, count: update.count, complete: update.complete }, { start: 0, count: 3, complete: false });
  // The cache retraces only the rays the moved blocker had stopped (about half) and lights every floor hit with one
  // shadow ray: about 3 × 1024 queries, where an uncached solve of the same probes makes about 4.6k.
  assert.ok(update.rays >= 3 * 1024 * 0.9 && update.rays <= 3 * 1024 * 1.1, `${update.rays}`);
  assert.ok(channel(withBlocker.grid.irradiance, 0, 3, 0) > 0.76);
  assert.equal(channel(withBlocker.grid.irradiance, 3, 3, 0), 0);
  withBlocker.update(4);
  assert.equal(withBlocker.update(4).complete, true);
  assert.deepEqual(withBlocker.grid.irradiance, without.grid.irradiance);
});

test('caller-owned update output is reused without mutating retained snapshots', () => {
  const producer = createDiffuseGi(options);
  const first = producer.update(3);
  const saved = { ...first };
  const out = { start: 0, count: 0, complete: false, rays: 0 };
  assert.equal(producer.update(3, out), out);
  assert.equal(out.start, 3);
  assert.equal(out.count, 3);
  assert.equal(producer.update(3, out), out);
  assert.equal(out.start, 6);
  assert.equal(out.count, 2);
  assert.equal(out.complete, true);
  assert.deepEqual(first, saved);
  assert.notEqual(producer.update(0), producer.update(0));
});

test('a replaced light copies caller inputs and keeps its state when replacement is rejected', () => {
  const producer = createDiffuseGi(options);
  const position = [0, 2, 0], color = [0.8, 0.6, 0.9];
  producer.setLight(0, { kind: 'point', position, intensity: 30, color });
  const expected = producer.bake().irradiance.slice();
  assert.ok(expected.some(value => value > 0));
  position[1] = -2; color.fill(0);
  assert.throws(() => producer.setLight(0, { kind: 'directional', direction: [0, 0, 0], intensity: 1 }), /nonzero/);
  assert.throws(() => producer.setLight(0, { kind: 'point', position, color: [1, -1, 1], intensity: 1 }), /invalid component/);
  assert.equal(producer.pendingProbes, 0);
  assert.deepEqual(producer.bake().irradiance, expected);
});

test('rigid rotations, mutable lights and repeated invalidation keep budget progress', () => {
  const producer = createDiffuseGi(options);
  producer.update(2);
  producer.setMeshTransform(0, [0, 0, 0], [1, 0, 0, 0]);
  assert.equal(producer.update(1).start, 2);
  producer.setLight(0, { kind: 'point', position: [0, 2, 0], intensity: 30, range: 8 });
  assert.equal(producer.update(1).start, 3);
  assert.ok(producer.bake().irradiance.every(value => value === 0));
  producer.setMeshTransform(0, [0, -0.15, 0], [0, 0, 0, 1]);
  producer.bake();
  assert.ok(channel(producer.grid.irradiance, 0, 3, 0) > 0);
  const before = producer.grid.irradiance.slice();
  assert.throws(() => producer.setMeshTransform(0, [4, 0, 0], [0, 0, 0, 0]), /quaternion/);
  assert.deepEqual(producer.bake().irradiance, before);
});

test('emissive diffuse hits can contribute without directly lit surfaces', () => {
  const pureEmission: DiffuseGiVec3 = [0.2, 0.4, 0.7];
  const producer = createDiffuseGi({ ...options, meshes: [{ ...floor, albedo: [0, 0, 0], emission: pureEmission }], lights: [] });
  producer.bake();
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(channel(producer.grid.irradiance, 0, 3, c) - pureEmission[c]) < 0.001);
});

test('a probe lying on a zero-thickness face sees its front side and not through it', () => {
  // Bottom probes lie on a floor quad, with an emitter below the floor and a dimmer one above facing down.
  const quad = { positions: [-10, 0, -10, -10, 0, 10, 10, 0, -10, 10, 0, 10], indices: [0, 1, 2, 2, 1, 3] };
  const ceiling = { positions: [-10, 0, -10, 10, 0, -10, -10, 0, 10, 10, 0, 10], indices: [0, 1, 2, 2, 1, 3] };
  // 0.7 rounds down in float32, so those bounds put the bottom probes about 1.2e-8 below a float64 floor at 0.7.
  for (const floorY of [0, 0.7]) {
    const scene = (floor: boolean) => createDiffuseGi({
      bounds: { min: [-1, floorY, -1], max: [1, floorY + 1, 1] }, size: [2, 2, 2], raysPerProbe: 256, maxRayDistance: 20,
      meshes: [
        { ...quad, position: [0, floor ? floorY : floorY - 1, 0], albedo: [0.5, 0.5, 0.5] },
        { ...quad, position: [0, floorY - 2, 0], albedo: [0, 0, 0], emission: [3, 3, 3] },
        { ...ceiling, position: [0, floorY + 3, 0], albedo: [0, 0, 0], emission: [1, 1, 1] },
      ],
      lights: [],
    }).bake();
    const grid = scene(true), lowered = scene(false);
    // X changes fastest, so the bottom layer is probes 0, 1, 4 and 5.
    for (const probe of [0, 1, 4, 5]) {
      for (let c = 0; c < 3; c++) {
        // Before the skin, rays leaving downward skipped the floor and this lobe read about 2.9.
        assert.equal(channel(grid.irradiance, probe, 3, c), 0, `floor ${floorY}, probe ${probe}: -Y lobe`);
        // Rays leaving upward pass the floor's back face as if it lay below the probe.
        assert.equal(channel(grid.irradiance, probe, 2, c), channel(lowered.irradiance, probe, 2, c), `floor ${floorY}, probe ${probe}: +Y lobe`);
        assert.ok(channel(grid.irradiance, probe, 2, c) > 0.9);
      }
      assert.deepEqual([grid.visibility[probe * 12 + 6], grid.visibility[probe * 12 + 7]], [0, 0]);
    }
  }
});

test('an opaque backside occludes even when the probe is just behind it', () => {
  for (const [face, gap] of [[0, 1e-5], [100.7, 1e-6], [-2500.3, 5e-5], [12345.67, 1e-4]]) {
    for (const doubleSided of [false, true]) {
      const probeY = face - gap;
      const { irradiance, visibility } = createDiffuseGi({
        ...options,
        bounds: { min: [-1, probeY - 1, -1], max: [1, probeY, 1] }, maxRayDistance: 20,
        meshes: [
          { ...floor, position: [0, face, 0], doubleSided },
          { ...floor, position: [0, face + 2, 0], rotation: [1, 0, 0, 0], emission: [3, 3, 3] },
        ],
        lights: [],
      }).bake();
      for (const probe of [2, 3, 6, 7]) {
        assert.equal(channel(irradiance, probe, 2, 0), 0, `face ${face}, gap ${gap}, double-sided ${doubleSided}`);
        assert.ok(visibility[probe * 12 + 4] > 0, 'a real backside hit has positive distance');
      }
    }
  }
});

test('directional light shades the coplanar probe layer at float32 rounding boundaries', () => {
  // Includes both directions of float32 rounding, and a rounding displacement larger than the old skin.
  for (const floorY of [0, 0.7, 100.7, 100.8, -2500.3, 12345.67, 3000 + 0.45 * 2 ** -12]) {
    const { irradiance, visibility } = createDiffuseGi({
      ...options,
      bounds: { min: [-1, floorY, -1], max: [1, floorY + 1, 1] }, maxRayDistance: 20,
      meshes: [
        { ...floor, position: [0, floorY, 0] },
        { ...floor, position: [0, floorY - 2, 0], emission: [3, 3, 3] },
      ],
    }).bake();
    for (const probe of [0, 1, 4, 5]) {
      const expected = (1 - DIELECTRIC_F0) * floor.albedo[0];
      const radiance = channel(irradiance, probe, 3, 0);
      assert.ok(radiance > expected * 0.997 && radiance < expected, `floor ${floorY}: ${radiance}`);
      assert.deepEqual([visibility[probe * 12 + 6], visibility[probe * 12 + 7]], [0, 0]);
    }
  }
});

test('a rounded local face shades at its surface and keeps cached and fresh solves equal', () => {
  for (const localY of [0.07, 0.1, 12345.68]) {
    const positions = Float32Array.from(floor.positions);
    for (let i = 1; i < positions.length; i += 3) positions[i] = localY;
    const mesh = { ...floor, positions, position: [0, -localY, 0] };
    const settings = { ...options, bounds: { min: [-1, 0, -1], max: [1, 1, 1] } as const, meshes: [mesh] };
    const gi = createDiffuseGi(settings);
    const baked = gi.bake();
    for (const probe of [0, 1, 4, 5]) {
      assert.ok(channel(baked.irradiance, probe, 3, 0) > 0.76, `local height ${localY}`);
      assert.equal(baked.visibility[probe * 12 + 6], 0);
      assert.equal(baked.visibility[probe * 12 + 4], 1);
    }
    const original = baked.irradiance.slice(), originalVisibility = baked.visibility.slice();
    const light = { kind: 'directional', direction: [0, -1, 0], intensity: 1 } as const;
    gi.setLight(0, light);
    const fresh = createDiffuseGi({ ...settings, lights: [light] }).bake();
    assert.deepEqual(gi.bake().irradiance, fresh.irradiance);
    assert.deepEqual(gi.grid.visibility, fresh.visibility);

    gi.setLight(0, options.lights[0]);
    const displacement = Math.abs(localY - Math.fround(localY)) + Math.abs(localY) * 2 ** -22;
    gi.setMeshTransform(0, [0, -localY + displacement, 0]);
    const moved = createDiffuseGi({ ...settings, meshes: [{ ...mesh, position: [0, -localY + displacement, 0] }] }).bake();
    assert.deepEqual(gi.bake().irradiance, moved.irradiance);
    assert.deepEqual(gi.grid.visibility, moved.visibility);
    assert.ok(gi.grid.visibility[4] > 0 && gi.grid.visibility[4] < 1, 'a real gap behind the face stays occluded');
    gi.setMeshTransform(0, mesh.position);
    assert.deepEqual(gi.bake().irradiance, original);
    assert.deepEqual(gi.grid.visibility, originalVisibility);
  }
});

test('geometry, budgets and grids are bounded and validated', () => {
  assert.throws(() => createDiffuseGi({ ...options, size: [16, 16, 17] }), /up to 4096 probes/);
  assert.equal(createDiffuseGi({ ...options, size: [16, 16, 16] }).grid.irradiance.length, IRRADIANCE_GRID_MAX_PROBES * 18);
  assert.throws(() => createDiffuseGi({ ...options, maxRayDistance: Infinity }), /ray distance/);
  assert.throws(() => createDiffuseGi({ ...options, raysPerProbe: 4 }), /rays per probe/);
  assert.throws(() => createDiffuseGi({ ...options, meshes: [{ ...floor, indices: [0, 0, 0] }] }), /degenerate/);
  assert.throws(() => createDiffuseGi({ ...options, meshes: [{ ...floor, indices: [0, 1.5, 2] }] }), /mesh index/);
  // The tracing core keeps f32 edges between vertices, finite below 2^126; a mesh that f32 collapses to no area at all
  // has nothing to trace.
  const reaching = (x: number): DiffuseGiMesh => ({ ...floor, positions: [x, ...Array.from(floor.positions).slice(1)] });
  assert.throws(() => createDiffuseGi({ ...options, meshes: [reaching(2 ** 126)] }), /GI mesh positions must be finite and below 2\^126 in magnitude/);
  assert.throws(() => createDiffuseGi({ ...options, meshes: [reaching(Number.NaN)] }), /GI mesh positions must be finite/);
  assert.deepEqual(createDiffuseGi({ ...options, meshes: [reaching(-(2 ** 125))] }).grid.size, options.size);
  const speck: DiffuseGiMesh = { positions: [1e7, 1e7, 1e7, 1e7 + 1e-4, 1e7, 1e7, 1e7, 1e7 + 1e-4, 1e7], indices: [0, 1, 2], albedo: [1, 1, 1] };
  assert.throws(() => createDiffuseGi({ ...options, meshes: [speck] }), /Trace mesh has no triangle with area/);
  const producer = createDiffuseGi(options);
  assert.throws(() => producer.setLight(5, options.lights[0]), /light index/);
  assert.throws(() => producer.update(-1), /nonnegative/);
  const result = producer.update(0);
  assert.deepEqual(result, { start: 0, count: 0, complete: false, rays: 0 });
});

test('a producer keeps under 128 bytes per triangle of a 32,768-triangle mesh', t => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const torus = torusProxy().meshes[0], triangles = torus.indices.length / 3, kept: unknown[] = [];
  const retained = (mesh: DiffuseGiMesh): number => {
    gc(); gc();
    const before = process.memoryUsage();
    kept.push(createDiffuseGi({ ...options, size: [2, 2, 2], raysPerProbe: 16, meshes: [mesh] }));
    gc(); gc();
    const after = process.memoryUsage();
    return after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers;
  };
  const small = retained(floor), large = retained({ positions: torus.positions, indices: torus.indices, albedo: [0.5, 0.5, 0.5] });
  const perTriangle = (large - small) / triangles;
  t.diagnostic(`${perTriangle.toFixed(1)} bytes per triangle`);
  // The double tracer the core replaced kept 127.7: its double v0, e1 and e2, the normals and its tree.
  assert.ok(perTriangle < 128, `${perTriangle.toFixed(1)} bytes per triangle`);
  assert.equal(kept.length, 2);
});

test('the producer takes 262,144 triangles and refuses one more', t => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  // 256 × 512 quads: exactly the bound.
  const torus = torusProxy(256, 512).meshes[0], triangles = torus.indices.length / 3;
  assert.equal(triangles, 262_144);
  const mesh: DiffuseGiMesh = { positions: torus.positions, indices: torus.indices, albedo: [0.5, 0.5, 0.5] };
  const small = { ...options, size: [2, 2, 2] as const, raysPerProbe: 16 };
  const kept: unknown[] = [];
  const retained = (make: () => unknown): { bytes: number; ms: number } => {
    gc(); gc();
    const before = process.memoryUsage(), start = performance.now();
    kept.push(make());
    const ms = performance.now() - start;
    gc(); gc();
    const after = process.memoryUsage();
    return { bytes: after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers, ms };
  };
  const base = retained(() => createDiffuseGi({ ...small, meshes: [floor] }));
  const producer = retained(() => createDiffuseGi({ ...small, meshes: [mesh] }));
  // What one worker of a pool builds (worker.ts).
  const worker = retained(() => createDiffuseGiCore(workerOptions({ ...small, meshes: [mesh] }), false, { workers: 1 }));
  const perTriangle = (r: { bytes: number }) => (r.bytes - base.bytes) / triangles;
  t.diagnostic(`producer: ${perTriangle(producer).toFixed(1)} bytes per triangle, ${((producer.bytes - base.bytes) / 2 ** 20).toFixed(1)} MiB, created in ${producer.ms.toFixed(0)} ms`);
  t.diagnostic(`worker: ${perTriangle(worker).toFixed(1)} bytes per triangle, ${((worker.bytes - base.bytes) / 2 ** 20).toFixed(1)} MiB, created in ${worker.ms.toFixed(0)} ms`);
  assert.ok(perTriangle(producer) < 128, `${perTriangle(producer).toFixed(1)} bytes per triangle`);
  assert.ok(perTriangle(worker) < 128, `${perTriangle(worker).toFixed(1)} bytes per triangle`);
  assert.equal(kept.length, 3);

  const extra: DiffuseGiMesh = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], albedo: [0.5, 0.5, 0.5] };
  assert.throws(() => createDiffuseGi({ ...small, meshes: [mesh, extra] }), /GI scene exceeds the bounded triangle or vertex count/);
});

test('a scene over the triangle bound is refused before any vertex is read, on the worker path too', () => {
  let reads = 0;
  // Only the lengths may be read: any element read means a copy has started.
  const untouched = (length: number): ArrayLike<number> => new Proxy({ length }, {
    get: (target, key) => key === 'length' ? target.length : (reads++, 0),
  }) as ArrayLike<number>;
  const half = 131_073 * 3;
  const meshes: DiffuseGiMesh[] = [0, 1].map(() => ({ positions: untouched(half * 3), indices: untouched(half), albedo: [0.5, 0.5, 0.5] }));
  const small = { ...options, size: [2, 2, 2] as const, raysPerProbe: 16, meshes };
  assert.throws(() => createDiffuseGi(small), /GI scene exceeds the bounded triangle or vertex count/);
  let posted = 0, listened = 0;
  const port: DiffuseGiWorkerPort = {
    postMessage: () => { posted++; },
    addEventListener: () => { listened++; },
    removeEventListener: () => {},
  };
  assert.throws(() => createWorkerDiffuseGi(small, [port]), /GI scene exceeds the bounded triangle or vertex count/);
  assert.equal(reads, 0);
  assert.equal(posted, 0);
  assert.equal(listened, 0);
});
