// Steady frames of what a first-person layer's shadows decide on the CPU, on both backends: the choice of the lamps, with
// two that trade places so that the maps fade, and the fit of the views to casters that move.
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import { LayerShadowState, LayerShadowViews, LayerShapes, shadowSettings } from '../../src/render/first-person-shadow-core.ts';
import { TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { createLightRecords, LIGHT_FLOATS, L_COLOR, writeLight } from '../../src/render/lights.ts';
import { FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const lights = createLightRecords(16, null);
writeLight(lights, 0, { kind: 'directional', direction: [0.3, -1, -0.2], castShadows: true });
for (let i = 1; i < 5; i++) writeLight(lights, i, { kind: i % 2 ? 'point' : 'spot', position: [i - 2, 2, 0], direction: [0, -1, 0], range: 8, innerAngle: 0.5, outerAngle: 0.9, intensity: 1, castShadows: true } as never);
const count = 8;
const transforms = new Float32Array(count * TRANSFORM_FLOATS);
const itemInstance = new Int32Array(count), cullRadius = new Float32Array(count).fill(0.1);
const set = { transforms, itemInstance, cullRadius, mesh: new Int32Array(count), st: null } as unknown as DynamicSet;
const arena = { aabbs: Float32Array.of(-0.05, -0.05, -0.05, 0.05, 0.05, 0.05), bounds: Float32Array.of(0, 0, 0, Math.hypot(0.05, 0.05, 0.05)), cullRadius: new Float32Array(1).fill(0.1) } as unknown as MeshArena<unknown>;
const shapes = new LayerShapes();
const order = Uint32Array.from({ length: count }, (_, i) => i);
for (let i = 0; i < count; i++) {
  itemInstance[i] = i;
  transforms.set([i / 20, -0.2, -0.6, 0.1, 0, 0, 0, 1], i * TRANSFORM_FLOATS);
}
const settings = shadowSettings({ lights: 2, fade: 15 }), state = new LayerShadowState(settings), views = new LayerShadowViews();
const layers = new Float32Array(32).fill(1), eye = new Float32Array(3), all = new Float32Array([-1, -1, -1, 1, 1, 0]);
const frame = new Float32Array(FRAME_FLOATS), records = new Uint32Array(lights.f32.length);
let at = 0;
const run = (frames: number): void => {
  for (let f = 0; f < frames; f++, at++) {
    // Every 60 frames a lamp comes to be the brightest in another's place. The clock counts frames, so that the probe
    // itself hands no fraction to a call, which V8 would box.
    const strong = 1 + ((at / 60 | 0) % 4);
    for (let i = 1; i < 5; i++) lights.f32[i * LIGHT_FLOATS + L_COLOR] = i === strong ? 8 : 1;
    transforms[0] = Math.sin(at / 9) * 0.1;
    shapes.collect(set, arena, order, count, eye, settings);
    state.choose(lights, layers, eye, at, 0, shapes);
    views.build(state, shapes, lights, all, 512, frame, records);
  }
};
run(20_000);
await checkExactHeap('first-person shadow choice and views', run, 2_000, null);
