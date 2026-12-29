// The volume passes' uniform blocks (src/render/volume-layout.ts): Volume (the march), Composite (the bilateral
// upsample) and History (the temporal composite). The byte tests pin, for fixed inputs, every byte the writers put in
// each block (volume-parameters.ts writeVolumeParameters and writeVolumeComposite, volume-history.ts
// VolumeHistoryClock) to what the literal-offset writers of 0.7.0 wrote before the layouts moved onto the table. Each
// buffer is filled with a sentinel bit pattern before a write. These original variants leave ambient.xyz and
// cameraForward.w untouched. Only an explicit localLightSteps uses ambient.x (volume-parameters.test.ts). The declaration
// tests hold every shader variant to the tables: one generated declaration per block and no other, and in GLSL every
// field read through the block's instance.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { volumeCompositeWgsl, volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { volumeCompositeGlsl, volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import type { Fog } from '../../src/render/fog.ts';
import { F_CAMERA, F_PROJ, F_TIME, FRAME_FLOATS } from '../../src/render/material-layout.ts';
import { createLightRecords, L_COLOR, L_DIR, L_INFO, LIGHT_FLOATS } from '../../src/render/lights.ts';
import type { StructLayout } from '../../src/render/struct-layout.ts';
import { glslBlock } from '../../src/render/gl/struct-glsl.ts';
import { VolumeField, type VolumeDesc } from '../../src/render/volume-fields.ts';
import { HISTORY_FLOATS, VolumeHistoryClock } from '../../src/render/volume-history.ts';
import { C_TILT, CompositeStruct, HistoryStruct, V_CAMERA_FORWARD, V_MARCH, VolumeStruct } from '../../src/render/volume-layout.ts';
import {
  COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting,
} from '../../src/render/volume-parameters.ts';

/** A NaN payload no writer produces. */
const SENTINEL = 0x7fa5a5a5;

function fill(a: Float32Array): void {
  new Uint32Array(a.buffer, a.byteOffset, a.length).fill(SENTINEL);
}

function hex(a: Float32Array): string {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('hex');
}

function frameUniform(frameIndex: number, seed: number): Float32Array {
  const u = new Float32Array(FRAME_FLOATS);
  for (let i = 0; i < u.length; i++) u[i] = Math.sin(i * 1.7 + seed) * (1 + (i % 7));
  u[F_TIME + 2] = frameIndex;
  u[F_CAMERA + 3] = 0.05 + seed * 0.01;
  return u;
}

function volumeFrame(uniform: Float32Array, over: Partial<VolumeFrame>): VolumeFrame {
  return {
    uniform, fullWidth: 449, fullHeight: 253, marchWidth: 113, marchHeight: 64, ambient: true, ditherSeed: 0.375,
    steps: 40, lightSteps: 4, near: 0.07, ...over,
  };
}

const writer = { write: () => 0 };

function field(desc: Partial<VolumeDesc>): VolumeField<typeof writer> {
  const full: VolumeDesc = {
    size: { width: 52, height: 26, depth: 13 }, position: [1.5, -2.25, 3.125], halfSize: [5, 2, 3],
    medium: { scattering: [0.25, 0.5, 0.75], extinction: 0.625, anisotropy: -0.3, emission: [1.5, 0.125, 2] }, ...desc,
  };
  return new VolumeField(full, writer, full.detail === undefined ? null : writer);
}

/** Three lights, the second directional (layer 5, first shadow view 3). */
function lighting(fog: Fog | null, layerStrength: number, directional: number, directionalCount: number): VolumeLighting {
  const lights = createLightRecords<null>(4, null);
  lights.count = 3;
  for (let i = 0; i < 3; i++) {
    const o = i * LIGHT_FLOATS;
    lights.f32[o + L_DIR] = 0.3 + i; lights.f32[o + L_DIR + 1] = -0.8 - i; lights.f32[o + L_DIR + 2] = 0.52 + 0.1 * i;
    lights.f32[o + L_COLOR] = 2.5 + i; lights.f32[o + L_COLOR + 1] = 1.25; lights.f32[o + L_COLOR + 2] = 0.75 - 0.25 * i;
    lights.u32[o + L_INFO + 1] = 5 - i;
    lights.u32[o + L_INFO + 2] = 4 + i;
  }
  lights.directional[0] = directional;
  lights.directionalCount = directionalCount;
  const layers = new Float32Array(8).fill(0.9);
  layers[4] = layerStrength;
  return { lights, layers, fog };
}

const hdrFog: Fog = { space: 'hdr', color: Float64Array.of(0.2, 0.3, 0.4), density: 0.05 };
const srgbFog: Fog = { space: 'srgb', color: Float64Array.of(0.6, 0.5, 0.4), density: 0.08 };

/** Original tier cadence, with one block reused as the passes reuse theirs. */
function volumeCases(): [string, Float32Array][] {
  const out = new Float32Array(VOLUME_UNIFORM_FLOATS);
  const cases: [string, Float32Array][] = [];
  const run = (name: string, f: VolumeField<typeof writer>, frame: VolumeFrame, light: VolumeLighting): void => {
    fill(out);
    writeVolumeParameters(out, f, frame, light);
    cases.push([name, out.slice()]);
  };
  const rotated = field({
    rotation: [0.1, 0.7, -0.2, 0.6], receiveShadows: true,
    detail: { size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64), scale: 2.5, scroll: [-1.25, 0.4, 7.75] },
  });
  run('sun, shadows, hdr fog, ambient, detail', rotated, volumeFrame(frameUniform(10, 0.3), {}), lighting(hdrFog, 0.6, 1, 1));
  run('sun in an unlit layer, srgb fog, no ambient, no detail', field({}),
    volumeFrame(frameUniform(11, 0.9), { ambient: false, ditherSeed: 0, steps: 20, lightSteps: 2, near: 0.11 }),
    lighting(srgbFog, 0, 1, 1));
  run('no sun, no fog, detail scale out of float range', field({
    localLights: true, halfSize: [0.5, 4, 1.75],
    detail: { size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64), scale: 1e39, scroll: [-0, 2, 0.5] },
  }), volumeFrame(frameUniform(12, 1.7), { fullWidth: 1280, fullHeight: 720, marchWidth: 640, marchHeight: 360, steps: 64 }),
  lighting(null, 0.6, 1, 0));
  run('directional index past the count, fog without density, zero detail scale', field({
    receiveShadows: true, detail: { size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64), scale: 0, scroll: [0.25, 0.5, 0.75] },
  }), volumeFrame(frameUniform(13, 2.1), {}), lighting({ space: 'hdr', color: Float64Array.of(1, 2, 3), density: 0 }, 0.6, 3, 1));
  run('negative detail scale without scroll, shadows on a lit sun', field({
    receiveShadows: true, detail: { size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64), scale: -1 },
  }), volumeFrame(frameUniform(14, 2.6), { ditherSeed: 0.984375 }), lighting(hdrFog, 0.6, 0, 1));
  return cases;
}

function compositeCases(): [string, Float32Array][] {
  const out = new Float32Array(COMPOSITE_UNIFORM_FLOATS);
  const cases: [string, Float32Array][] = [];
  for (const [name, frame] of [
    ['medium tier', volumeFrame(frameUniform(20, 0.4), {})],
    ['low tier', volumeFrame(frameUniform(21, 1.3), { fullWidth: 1280, fullHeight: 720, marchWidth: 320, marchHeight: 180 })],
  ] as const) {
    fill(out);
    writeVolumeComposite(out, frame);
    cases.push([name, out.slice()]);
  }
  return cases;
}

/** VolumeHistoryClock across consecutive, broken, resized, cleared and wrapping frame indices. */
function historyCases(): [string, Float32Array][] {
  const clock = new VolumeHistoryClock(3);
  const cases: [string, Float32Array][] = [];
  fill(clock.data);
  const step = (frameIndex: number, seed: number, chronological: boolean, marks: readonly number[], over: Partial<VolumeFrame> = {}): void => {
    clock.begin(volumeFrame(frameUniform(frameIndex, seed), over), chronological);
    cases.push([`frame ${frameIndex} begin`, clock.data.slice()]);
    for (const m of marks) {
      clock.mark(m);
      cases.push([`frame ${frameIndex} mark ${m}`, clock.data.slice()]);
    }
  };
  step(10, 0.2, true, [0, 2]);
  step(11, 0.5, true, [0, 1]);
  step(12, 0.8, false, [0]);
  step(13, 1.1, true, [0, 2]);
  step(14, 1.4, true, [0], { marchWidth: 225, marchHeight: 127 });
  clock.clear();
  step(15, 1.7, true, [0]);
  step(4095, 2.0, true, [1]);
  step(0, 2.3, true, [1]);
  return cases;
}

// Captured from the literal-offset writers of 0.7.0 (12ae0d53).
const VOLUME_BYTES: Record<string, string> = {
  'sun, shadows, hdr fog, ambient, detail':
    '304dc23f23ac703f13116bbffec91dc052bf2b40f3a84f40e2eaa0c0e7f741c0631e733f9fc2c03e0ea73fc086458d3e'
    + 'ccdd9c408a01f7bf540cc9c05b8b0d3fb4a211bd832d583e26b4973e00000080610bb6bc398ee33e26b417be00000000'
    + 'b73f48be610bb6bd26b417bd000000003b4c1d3f610b763f427b29bf0000803f0000803e0000003f0000403f0000203f'
    + '0000c03f0000003e000000409a9999be6666a6bf6666e63f52b81ebf0000803f676606400000403f9a99993e0000a040'
    + 'a5a5a57fa5a5a57fa5a5a57f0000803fcdcc4c3e9a99993ecdcccc3ecdcc4c3d7fde1d4032d3e8ba35093ec0a5a5a57f'
    + '0080e04300007d430000e2420000804200002042000080400000c03e295c8f3d000080becdcccc3e0000403f00002040'
    + 'd2a88b41d2a80b41d2a88b4000000000',
  'sun in an unlit layer, srgb fog, no ambient, no detail':
    'aa8fa340a75e153f026be1bf49ec88bfbcf07840fda9073ffbf2bfc006dd873fe0ed753ff9614cbf5bb224c05ac71e40'
    + 'a0595f40f19d99c000535cc0fa436d3fcdcc4c3e000000800000000000000080000000800000003f0000008000000000'
    + '0000000000000080abaaaa3e000000809a9999be0000903f555585bf0000803f0000803e0000003f0000403f0000203f'
    + '0000c03f0000003e000000409a9999be6666a6bf6666e63f52b81ebf0000000000000000000000000000000000000000'
    + 'a5a5a57fa5a5a57fa5a5a57f000000000000000000000000000000000000000080f9d6be6fbc90bf6da0acc0a5a5a57f'
    + '0080e04300007d430000e242000080420000a0410000004000000000ae47e13d00000000000000000000000000000000'
    + 'd2a80b41d2a88b40d2a80b4000000041',
  'no sun, no fog, detail scale out of float range':
    '84bedf402b4d34be9d17f4bf7ef6a13fa9445840a8a14cc0f98f82c0727eb64044adf03e0b93efbfe6ce2fbff8ac7e40'
    + 'd47c0cbe30a6bdc0cea5fc3fa7436a3f00000040000000800000000000000080000000800000803e0000008000000000'
    + '00000000000000802549123f00000080000040c00000103f4992e4bf0000803f0000803e0000003f0000403f0000203f'
    + '0000c03f0000003e000000409a9999be0000000000000000000000000000000000000000000000000000000000000000'
    + 'a5a5a57fa5a5a57fa5a5a57f0000803f00000000000000000000000000000000057777c04d50fcbff78fb4c0a5a5a57f'
    + '0000a04400003444000020440000b44300008042000080400000c03e295c8f3d00000000000000000000003f00000000'
    + '8374df4183745f418374df4000000041',
  'directional index past the count, fog without density, zero detail scale':
    '1feac94097a60bbfe4c5c2bf96610e4059da114035248ec01adf02c0a1abda4074cab63d05ccffbf9d33013ff2b27440'
    + '80a704c09d03a3c0badd8d4086922f3fcdcc4c3e000000800000000000000080000000800000003f0000008000000000'
    + '0000000000000080abaaaa3e000000809a9999be0000903f555585bf0000803f0000803e0000003f0000403f0000203f'
    + '0000c03f0000003e000000409a9999be0000000000000000000000000000000000000000000000000000000000000000'
    + 'a5a5a57fa5a5a57fa5a5a57f0000803f0000803f000000400000404000000000d87799c0d440f9bf71e38cc0a5a5a57f'
    + '0080e04300007d430000e2420000804200002042000080400000c03e295c8f3d0000803e0000003f0000403f00000000'
    + 'd2a88b41d2a80b41d2a88b4000000041',
  'negative detail scale without scroll, shadows on a lit sun':
    'd2b28240026b61bf629036bf8db43a40fb0fd93e27f59fc09ce8683f2430d740f961ccbe7a98dbbf072bee3f1aae3240'
    + '9e0380c06dd93cc07b9bcf408684813ecdcc4c3e000000800000000000000080000000800000003f0000008000000000'
    + '0000000000000080abaaaa3e000000809a9999be0000903f555585bf0000803f0000803e0000003f0000403f0000203f'
    + '0000c03f0000003e000000409a9999be9a9999becdcc4c3fb81e05bf0000803f000010400000903fcccc2c3f00008040'
    + 'a5a5a57fa5a5a57fa5a5a57f0000803fcdcc4c3e9a99993ecdcccc3ecdcc4c3df35f9cc0bcbfbebfc76bf4bfa5a5a57f'
    + '0080e04300007d430000e24200008042000020420000804000007c3f295c8f3d00000000000000000000000000000000'
    + 'd2a88b41d2a80b41d2a88b4000000041',
};
const COMPOSITE_BYTES: Record<string, string> = {
  'medium tier':
    '0080e04300007d430000e2420000804228fa99be2691bcc029c1e13e4266f2bf',
  'low tier':
    '0000a044000034440000a04300003443671683c08dcd31c0f0a3dbbea82bd7bf',
};
const HISTORY_BYTES: Record<string, string> = {
  'frame 10 begin':
    '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
    + '000000000000000000000000000000006e04543f3f2e783fb47b3cbff6eb27c0e2ef1740cded664051a895c0b55069c0'
    + '31e6693f7b19123fe08a3dc0c29ffdbd823a9f40762cadbf84e7d1c06115ef3ea5a5a57fa5a5a57fa5a5a57fa5a5a57f',
  'frame 10 mark 0':
    '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
    + '000000000000000000000000000000006e04543f3f2e783fb47b3cbff6eb27c0e2ef1740cded664051a895c0b55069c0'
    + '31e6693f7b19123fe08a3dc0c29ffdbd823a9f40762cadbf84e7d1c06115ef3e00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 10 mark 2':
    '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
    + '000000000000000000000000000000006e04543f3f2e783fb47b3cbff6eb27c0e2ef1740cded664051a895c0b55069c0'
    + '31e6693f7b19123fe08a3dc0c29ffdbd823a9f40762cadbf84e7d1c06115ef3e00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 11 begin':
    'f96f4b3eb940f23f88eda9bf7b0f55c0583c524087947e40e26eb9c03138e6be0a96f13f29911e3fd8347fc00315813e'
    + 'fbe8bc40182d08c0fcd367bff28d893fa2193640748a5a3f6f5fa0bf31e904c0fd094e4093261b408484b2c0ebbedbbf'
    + 'd0337e3f211faebc41203ec01e17883fb17a9340dc4641c0fa6ab1c0e019353f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 11 mark 0':
    'f96f4b3eb940f23f88eda9bf7b0f55c0583c524087947e40e26eb9c03138e6be0a96f13f29911e3fd8347fc00315813e'
    + 'fbe8bc40182d08c0fcd367bff28d893fa2193640748a5a3f6f5fa0bf31e904c0fd094e4093261b408484b2c0ebbedbbf'
    + 'd0337e3f211faebc41203ec01e17883fb17a9340dc4641c0fa6ab1c0e019353f0000803fa5a5a57fa5a5a57fa5a5a57f',
  'frame 11 mark 1':
    'f96f4b3eb940f23f88eda9bf7b0f55c0583c524087947e40e26eb9c03138e6be0a96f13f29911e3fd8347fc00315813e'
    + 'fbe8bc40182d08c0fcd367bff28d893fa2193640748a5a3f6f5fa0bf31e904c0fd094e4093261b408484b2c0ebbedbbf'
    + 'd0337e3f211faebc41203ec01e17883fb17a9340dc4641c0fa6ab1c0e019353f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 12 begin':
    '4477f53e9ff9ce3f150d04c0b19a21c0e2118840e5401e404749d6c0249429bebdd2ff3f3e2b8dbea0c279c0b8b8db3f'
    + '9155aa40811c80c021623dbf0837c33ff97693402261293fa82dd4bf1b0eacbf74bc7140d206833f6d6ebfc0a512bb3e'
    + '68cc7b3fff7e1cbfe2b92dc012f00940b91c7540d9598dc04c1581c0b17b623f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 12 mark 0':
    '4477f53e9ff9ce3f150d04c0b19a21c0e2118840e5401e404749d6c0249429bebdd2ff3f3e2b8dbea0c279c0b8b8db3f'
    + '9155aa40811c80c021623dbf0837c33ff97693402261293fa82dd4bf1b0eacbf74bc7140d206833f6d6ebfc0a512bb3e'
    + '68cc7b3fff7e1cbfe2b92dc012f00940b91c7540d9598dc04c1581c0b17b623f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 13 begin':
    'a6a4373f7835993fb15727c0c36cbfbffddd9a4078293f3f70ffdfc0fb6d083e5935f73f26b792bff6005ec0d3c54140'
    + 'ff8a8840d9b0b0c0830502bffe6feb3ff3b4be40fa2cd23ed807f5bf47adfbbef6d67f402dcfefbebc3ebbc0618d1a40'
    + 'f2e6623f28c992bfcbce0dc043824340e85e2d40e36fadc08e6f0ac05ba27b3f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 13 mark 0':
    'a6a4373f7835993fb15727c0c36cbfbffddd9a4078293f3f70ffdfc0fb6d083e5935f73f26b792bff6005ec0d3c54140'
    + 'ff8a8840d9b0b0c0830502bffe6feb3ff3b4be40fa2cd23ed807f5bf47adfbbef6d67f402dcfefbebc3ebbc0618d1a40'
    + 'f2e6623f28c992bfcbce0dc043824340e85e2d40e36fadc08e6f0ac05ba27b3f0000803fa5a5a57fa5a5a57fa5a5a57f',
  'frame 13 mark 2':
    'a6a4373f7835993fb15727c0c36cbfbffddd9a4078293f3f70ffdfc0fb6d083e5935f73f26b792bff6005ec0d3c54140'
    + 'ff8a8840d9b0b0c0830502bffe6feb3ff3b4be40fa2cd23ed807f5bf47adfbbef6d67f402dcfefbebc3ebbc0618d1a40'
    + 'f2e6623f28c992bfcbce0dc043824340e85e2d40e36fadc08e6f0ac05ba27b3f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 14 begin':
    '2a26643f91832b3f8faf3bc0c72aaabea3d49f400ae285bf48b3d5c02220d73edd82d83f7008f5bf946a2ec014308240'
    + '001c3540ad7cd1c0632e6cbe0aa1fe3fe4e9d840cd45fb3dbdfeffbf2359cf3e011777406f93f5bf2e55a6c016f58740'
    + 'bfbc353f2836cabfc571c2bf9c9d6b40fc48ac3fd207bec0cfd9cabdb84e7e3f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 14 mark 0':
    '2a26643f91832b3f8faf3bc0c72aaabea3d49f400ae285bf48b3d5c02220d73edd82d83f7008f5bf946a2ec014308240'
    + '001c3540ad7cd1c0632e6cbe0aa1fe3fe4e9d840cd45fb3dbdfeffbf2359cf3e011777406f93f5bf2e55a6c016f58740'
    + 'bfbc353f2836cabfc571c2bf9c9d6b40fc48ac3fd207bec0cfd9cabdb84e7e3f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 15 begin':
    '6f467c3f7c50aa3d7c433fc06a485c3f538496409cb12fc04850b8c0ed682b3f4479a63f31bb20c0637fdebf24dc9740'
    + 'e6e8913f0492dfc063a4893d4d13fb3f84bedf402b4d34be9d17f4bf7ef6a13fa9445840a8a14cc0f98f82c0727eb640'
    + '44adf03e0b93efbfe6ce2fbff8ac7e40d47c0cbe30a6bdc0cea5fc3fa7436a3f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 15 mark 0':
    '6f467c3f7c50aa3d7c433fc06a485c3f538496409cb12fc04850b8c0ed682b3f4479a63f31bb20c0637fdebf24dc9740'
    + 'e6e8913f0492dfc063a4893d4d13fb3f84bedf402b4d34be9d17f4bf7ef6a13fa9445840a8a14cc0f98f82c0727eb640'
    + '44adf03e0b93efbfe6ce2fbff8ac7e40d47c0cbe30a6bdc0cea5fc3fa7436a3f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 4095 begin':
    'bfdd7d3f49d602bfa5c131c06dfcfc3f10847f403e6086c074768ac007f25b3f95214b3f9c9638c0339318bf84f79f40'
    + 'a6dd26bfcfaed9c07fd6b73e0a18e13f9f96d2401311ebbea762d2bf7dcf0040c2202640121986c0344226c097bad440'
    + '9fc2403e6889ffbf49e8533e7afc7a409dd6cdbfb653acc0dfb377407e4b413f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 4095 mark 1':
    'bfdd7d3f49d602bfa5c131c06dfcfc3f10847f403e6086c074768ac007f25b3f95214b3f9c9638c0339318bf84f79f40'
    + 'a6dd26bfcfaed9c07fd6b73e0a18e13f9f96d2401311ebbea762d2bf7dcf0040c2202640121986c0344226c097bad440'
    + '9fc2403e6889ffbf49e8533e7afc7a409dd6cdbfb653acc0dfb377407e4b413f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 0 begin':
    'b7c7683f57a387bfec5e14c0b79d3a406b2c3b40cee6a8c09a7c20c07cd5783ff2ad5c3eeaf43fc06979193fd1c89940'
    + '50a918c0b259c0c0f96b1e3f6501b33f0d9fb240117e33bfa9e29dbf22222540c84bca3fcde699c0082a62bf1bf6df40'
    + '901ae2bd3bacf8bfca838a3f80e0604049dd3bc0829c8bc03a7aad40200f073f00000000a5a5a57fa5a5a57fa5a5a57f',
  'frame 0 mark 1':
    'b7c7683f57a387bfec5e14c0b79d3a406b2c3b40cee6a8c09a7c20c07cd5783ff2ad5c3eeaf43fc06979193fd1c89940'
    + '50a918c0b259c0c0f96b1e3f6501b33f0d9fb240117e33bfa9e29dbf22222540c84bca3fcde699c0082a62bf1bf6df40'
    + '901ae2bd3bacf8bfca838a3f80e0604049dd3bc0829c8bc03a7aad40200f073f0000803fa5a5a57fa5a5a57fa5a5a57f',
};

function check(cases: [string, Float32Array][], expected: Record<string, string>, floats: number): void {
  const actual = Object.fromEntries(cases.map(([name, data]) => {
    assert.equal(data.length, floats, name);
    return [name, hex(data)];
  }));
  if (Object.keys(expected).length === 0) console.log(JSON.stringify(actual, null, 2));
  assert.deepEqual(actual, expected);
}

test('the march block preserves its byte layout and carries the minimum step count', () => {
  assert.equal(VolumeStruct.size, 304);
  check(volumeCases(), VOLUME_BYTES, VOLUME_UNIFORM_FLOATS);
});

test('the composite block holds the bytes the 0.7.0 writer wrote', () => {
  assert.equal(CompositeStruct.size, 48);
  // After them, the tilt of a clipped view's projection (CameraView.clip), zero in any other.
  const cases = compositeCases();
  for (const [name, data] of cases) assert.deepEqual([...data.subarray(8)], [0, 0, 0, 0], name);
  check(cases.map(([name, data]) => [name, data.slice(0, 8)]), COMPOSITE_BYTES, 8);
});

test('the history block holds the bytes the 0.7.0 writer wrote', () => {
  assert.equal(HistoryStruct.size, 144);
  check(historyCases(), HISTORY_BYTES, HISTORY_FLOATS);
});

/** Occurrences of `needle` in `text`. */
function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const b = [false, true];
const localModes = [[false, false], [true, false], [true, true]] as const;
const marchWgsl = b.flatMap(m => b.flatMap(s => localModes.flatMap(([l, a]) => b.map(c => volumeMarchWgsl(m, s, l, c, a)))));
const compositeWgsl = b.flatMap(m => b.map(t => volumeCompositeWgsl(m, t)));
const historyWgsl = b.map(m => volumeCompositeWgsl(m, true));
const marchGlsl = b.flatMap(d => b.flatMap(s => localModes.map(([l, a]) => volumeMarchGlsl(d, s, l, a))));
const compositeGlsl = b.flatMap(d => b.map(t => volumeCompositeGlsl(d, t)));
const historyGlsl = b.map(d => volumeCompositeGlsl(d, true));

/** Each table, its GLSL block instance, and every WGSL and GLSL variant that declares it. */
const declared: [StructLayout, string, string[], string[]][] = [
  [VolumeStruct, 'volume', marchWgsl, marchGlsl],
  [CompositeStruct, 'composite', compositeWgsl, compositeGlsl],
  [HistoryStruct, 'history', historyWgsl, historyGlsl],
];

test('every volume shader variant declares its blocks from the tables and in no other way', () => {
  for (const [layout, instance, wgsl, glsl] of declared) {
    for (const text of wgsl) {
      assert.equal(occurrences(text, layout.wgsl), 1, layout.name);
      assert.equal(occurrences(text, `struct ${layout.name} `), 1, layout.name);
    }
    const block = glslBlock(layout, instance);
    for (const text of glsl) {
      assert.equal(occurrences(text, block), 1, layout.name);
      assert.equal(occurrences(text, `uniform ${layout.name} `), 1, layout.name);
    }
  }
});

test('the GLSL reads every block field through the block instance', () => {
  // Node compiles no GLSL: a field read bare would fail only in the driver.
  for (const [layout, instance, , glsl] of declared) {
    for (const text of glsl) {
      const body = text.replace(glslBlock(layout, instance), '').replace(/\/\/.*$/gm, '');
      for (const [field] of layout.fields) {
        for (const m of body.matchAll(new RegExp(`\\b${field}\\b`, 'g'))) {
          const before = body.slice(m.index - instance.length - 1, m.index);
          assert.equal(before, `${instance}.`, `${layout.name}.${field}: ${body.slice(m.index - 40, m.index + 20)}`);
        }
      }
    }
  }
});

test('a clipped view\'s frame flags the march, carries the eye depth and the composite\'s tilt', () => {
  const u = frameUniform(30, 0.4);
  u[F_PROJ] = 2; u[F_PROJ + 2] = 0.5; u[F_PROJ + 5] = 4; u[F_PROJ + 6] = -1; u[F_PROJ + 8] = 0.25; u[F_PROJ + 9] = 0;
  u[F_PROJ + 10] = -0.5; u[F_PROJ + 11] = -1;
  const frame = volumeFrame(u, {});
  const march = new Float32Array(VOLUME_UNIFORM_FLOATS);
  writeVolumeParameters(march, field({}), frame, lighting(null, 0, 1, 0));
  assert.equal(march[V_MARCH + 3], -1);
  const f = V_CAMERA_FORWARD;
  assert.ok(Math.abs(march[f + 3] + march[f] * u[F_CAMERA] + march[f + 1] * u[F_CAMERA + 1] + march[f + 2] * u[F_CAMERA + 2]) < 1e-5);
  const composite = new Float32Array(COMPOSITE_UNIFORM_FLOATS);
  writeVolumeComposite(composite, frame);
  assert.deepEqual([...composite.slice(C_TILT, C_TILT + 4)], [0.25, -0.25, 0.25, 0]);
});
