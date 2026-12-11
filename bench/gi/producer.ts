import assert from 'node:assert/strict';
import { arch, cpus, platform, release } from 'node:os';
import { box } from '../../src/asset/primitives.ts';
import { createDiffuseGi, type DiffuseGiOptions, type DiffuseGiUpdate } from 'zorzajs/gi';
import { boxesFor, gridBounds, gridSize, maxRayDistance, states, type RoomState } from './rig.ts';

const runtimeRays = 128, referenceRays = 1024, budget = 72;
function config(state: RoomState, raysPerProbe: number): DiffuseGiOptions {
  return {
    bounds: gridBounds, size: gridSize, raysPerProbe, maxRayDistance,
    meshes: boxesFor(state).map(item => ({ ...box(...item.size), albedo: item.albedo, position: item.position })),
    lights: [{ kind: 'point', ...state.light }],
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function rms(actual: Float32Array, expected: Float32Array): number {
  let total = 0;
  for (let i = 0; i < actual.length; i++) total += (actual[i] - expected[i]) ** 2;
  return Math.sqrt(total / actual.length);
}

const runtimeConfig = config(states[0], runtimeRays);
const initial = performance.now(), producer = createDiffuseGi(runtimeConfig), built = performance.now();
producer.bake();
const initialBakeMs = performance.now() - built;
const scenes = [];
for (const [i, state] of states.entries()) {
  const referenceStart = performance.now(), oracle = createDiffuseGi(config(state, referenceRays));
  oracle.bake();
  const referenceBuildAndSolveMs = performance.now() - referenceStart;
  const samples: (DiffuseGiUpdate & { ms: number })[] = [];
  if (i > 0) {
    producer.setLight(0, { kind: 'point', ...state.light });
    producer.setMeshTransform(5, state.partitionPosition);
    producer.setMeshTransform(6, state.shutterPosition);
    while (producer.pendingProbes > 0) {
      const t = performance.now(), solved = producer.update(budget);
      samples.push({ ...solved, ms: performance.now() - t });
    }
  }
  const irrRmse = rms(producer.grid.irradiance, oracle.grid.irradiance);
  const momentRmse = rms(producer.grid.visibility, oracle.grid.visibility);
  // A fresh solve at the same ray budget establishes the final incremental state and its exact bytes.
  const instant = createDiffuseGi(config(state, runtimeRays)).bake();
  assert.deepEqual(producer.grid.irradiance, instant.irradiance);
  assert.deepEqual(producer.grid.visibility, instant.visibility);
  scenes.push({ name: state.name, referenceBuildAndSolveMs, irrRmse, momentRmse, samples });
}
const times = scenes.flatMap(scene => scene.samples.map(probe => probe.ms));
console.log(JSON.stringify({
  host: { platform: platform(), architecture: arch(), systemRelease: release(), cpu: cpus()[0]?.model, node: process.version },
  releaseQualified: false, gridSize, runtimeRays, referenceRays, budget,
  initialBuildMs: built - initial, initialBakeMs, updateMedianMs: median(times), updateMaxMs: Math.max(...times),
  probePayloadBytes: producer.grid.irradiance.byteLength + producer.grid.visibility.byteLength, scenes,
}, null, 2));
