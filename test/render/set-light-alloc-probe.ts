// Run by teardown.test.ts in processes of its own, under each inlining flag set: Scene.setLight allocates nothing a
// call, for the directional light written each frame and for the same after lights of every shape went through it.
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

await checkExactHeap('setLight, directional', (n) => {
  for (let i = 0; i < n; i++) scene.setLight(0, sun);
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
    scene.setLight(d.kind === 'directional' ? 0 : d.kind === 'point' ? 1 : 2, d);
  }
}
scene.setLight(1, point);
scene.setLight(2, spot);
await checkExactHeap('setLight, directional after lights of every shape', (n) => {
  for (let i = 0; i < n; i++) scene.setLight(0, sun);
});

scene.destroy();
engine.destroy();
fake.restore();
