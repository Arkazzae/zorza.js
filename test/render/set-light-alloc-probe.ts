import { writeLight } from '../../src/render/lights.ts';
// Run by teardown.test.ts in processes of its own, under each inlining flag set: writeLight allocates nothing a
// call, for the directional light written each frame and for the same after lights of every shape went through it;
// and the light objects of scene.lights allocate nothing for the moving point and spot of commit 0ac49782, whose
// every changing field the loop writes each frame. Their values are heap numbers made before the measured frames, as
// a caller's own are (test/2d/pose-sync-alloc-probe.ts); `--computed` writes them computed in the loop instead
// (`2 + t`), which shows what a caller's own arithmetic passed to a setter V8 did not inline costs.
import { installFakeWebGpu } from './fakes.ts';
import { createEngine, type LightDesc } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const geometry: MeshDesc = {
  name: 'box', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
  indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
  aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1],
  submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
};

const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { tier: 'high', onError: (m) => { throw new Error(m); } });
const sun = { kind: 'directional', direction: [0, -1, 0] } as const;
const point: LightDesc = { kind: 'point', position: [1, 2, 3], range: 8, color: [1, 0.8, 0.6], intensity: 2 };
const spot: LightDesc = {
  kind: 'spot', position: [0, 4, 0], direction: [0, -1, 0.2], range: 12, color: [1, 1, 1], intensity: 5,
  innerAngle: 0.5, outerAngle: 0.7,
};
const scene = await engine.createScene({ meshes: [geometry], statics: [{ mesh: 0 }], lights: [sun, point, spot] }, { mergeStatics: false });

await checkExactHeap('writeLight, directional', (n) => {
  for (let i = 0; i < n; i++) writeLight(scene.internal.lights, 0, sun);
});

// Lights of every shape through writeLight first: with and without color, intensity, layer, channels and castShadows,
// whole and fractional numbers, so the directional write is measured where the call sites have seen them all.
const shapes: LightDesc[] = [
  { kind: 'point', position: [1, 2, 3], range: 8 },
  { kind: 'point', position: [1.5, 2.25, -3.75], range: 8.5, color: [0.5, 0.25, 1], intensity: 0.75, layer: 1, channels: 3 },
  { kind: 'point', position: [0, 1, 0], range: 4, intensity: 3, castShadows: true },
  { kind: 'spot', position: [0, 4, 0], direction: [0, -1, 0], range: 10, innerAngle: 0.5, outerAngle: 0.75 },
  { kind: 'spot', position: [0.5, 4.5, 0.25], direction: [0.1, -1, 0.2], range: 12.5, innerAngle: 0.4, outerAngle: 0.6, color: [1, 0.9, 0.8], intensity: 7.5, layer: 2, channels: 0xffff, castShadows: false },
  { kind: 'spot', position: [2, 3, 1], direction: [0, -1, 0], range: 6, innerAngle: 1, outerAngle: 1, intensity: 4, castShadows: true },
  { kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, layer: 0 },
  { kind: 'directional', direction: [0, -1, 0], intensity: 1, channels: 1, castShadows: false },
];
for (let round = 0; round < 2000; round++) {
  for (let s = 0; s < shapes.length; s++) {
    const d = shapes[s];
    writeLight(scene.internal.lights, d.kind === 'directional' ? 0 : d.kind === 'point' ? 1 : 2, d);
  }
}
writeLight(scene.internal.lights, 1, point);
writeLight(scene.internal.lights, 2, spot);
await checkExactHeap('writeLight, directional after lights of every shape', (n) => {
  for (let i = 0; i < n; i++) writeLight(scene.internal.lights, 0, sun);
});

// The moving point and spot through scene.lights: position, colour, intensity, range, direction and the cone.
const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const steps = generic(Array.from({ length: 16 }, (_, i) => 0.25 + (i % 7) * 0.125 + (i % 3) * 1e-3));
const plus = (k: number, a: number): number[] => generic(steps.map((t) => k + a * t));
const minus = plus(0, -1), intensities = plus(2, 1), ranges = plus(8, 1), heights = plus(4, 1), axes = plus(0, 0.5);
const spotIntensities = plus(0, 5), outers = plus(0.6, 0.1), inners = plus(0.4, 0.05);
const lamp = scene.lights[1], cone = scene.lights[2];
const lampAt = lamp.position, lampColor = lamp.color, coneAt = cone.position, coneAxis = cone.direction;
const computed = process.argv.includes('--computed');
let n = 0;
await checkExactHeap('light objects, moving point and spot', computed ? (frames) => {
  for (const end = n + frames; n < end; n++) {
    const t = steps[n & 15];
    lampAt.x = t; lampAt.z = -t; lampColor.y = t;
    lamp.intensity = 2 + t; lamp.range = 8 + t;
    coneAt.y = 4 + t; coneAxis.x = t * 0.5;
    cone.intensity = 5 * t; cone.outerAngle = 0.6 + t * 0.1; cone.innerAngle = 0.4 + t * 0.05;
  }
} : (frames) => {
  for (const end = n + frames; n < end; n++) {
    const k = n & 15, t = steps[k];
    lampAt.x = t; lampAt.z = minus[k]; lampColor.y = t;
    lamp.intensity = intensities[k]; lamp.range = ranges[k];
    coneAt.y = heights[k]; coneAxis.x = axes[k];
    cone.intensity = spotIntensities[k]; cone.outerAngle = outers[k]; cone.innerAngle = inners[k];
  }
});

scene.destroy();
engine.destroy();
fake.restore();
