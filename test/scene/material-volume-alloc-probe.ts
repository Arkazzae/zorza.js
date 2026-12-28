import type { SceneCore } from '../../src/render/backend.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../../src/render/material-layout.ts';
import { ANIM_BASE } from '../../src/render/materials.ts';
import { VolumeField, type VolumeStorage } from '../../src/render/volume-fields.ts';
import { materialObjects } from '../../src/scene/material-object.ts';
import { volumeObjects } from '../../src/scene/volume-object.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import '../support/material-options.ts';

const core = {
  materials: {
    names: ['water'], count: 1, data: new Float32Array((REGION_HOOK + 1) * MATERIAL_FLOATS),
    animatedOf: new Uint8Array([ANIM_BASE]), unseenIdentity: new Uint8Array([1]),
    hookParamsOf: [[{ name: 'glow', type: 'f32', width: 1, offset: 0 }]],
    dirtyFirst: 0, dirtyEnd: 0,
  },
} as unknown as SceneCore;
const field = new VolumeField({
  name: 'mist', size: { width: 2, height: 2, depth: 2 },
  position: [0, 0, 0], halfSize: [1, 1, 1],
  medium: { extinction: 1, scattering: [1, 1, 1] },
}, { write: bytes => bytes.byteLength });
const storage: VolumeStorage = {
  fields: [field], uploadBytes: 0,
  caps: { hdr: false, receiveShadows: false, localLightShadows: false, glass: false, fade: false, beforeBlended: true },
};
const water = materialObjects(() => core).water, mist = volumeObjects(() => storage).mist;
// Give the caller preboxed fractions, including when V8 disables inlining.
const inputs: unknown[] = [null];
for (let i = 0; i < 8; i++) inputs.push(i / 8 + 0.125);
let n = 0;
await checkExactHeap('material parameters, texture placement and volume position', frames => {
  for (const end = n + frames; n < end; n++) {
    const value = inputs[1 + (n & 7)] as number;
    water.params.glow = value;
    water.setTextureTransform('color', value, 0, 0, 1, 1);
    mist.position.x = value;
  }
}, undefined, process.argv.includes('--sites') ? null : 0.01);
