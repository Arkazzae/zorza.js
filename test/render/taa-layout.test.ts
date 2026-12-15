// The bytes temporal antialiasing uploads into its uniform blocks, for a fixed scene and camera path, on both backends'
// fakes: VelocityParams (the camera velocity pass), TaaParams (the resolve) and the movers' view (VelocityView on
// WebGPU, MoversView on WebGL 2). Each block's bytes are pinned to what the writers with literal offsets wrote before
// the blocks moved onto tables, captured at the upload: WebGPU's queue.writeBuffer by buffer label, WebGL 2's
// bufferSubData by the buffer's size when it is bound at the TAA binding.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { GL_TAA_BINDING } from '../../src/render/gl/taa.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({
  meshes: [panel, panel], materials: [{ name: 'grey' }, { name: 'red', baseColorFactor: [1, 0, 0, 1] }],
  statics: [{ mesh: 0, position: [0, 0, -1] }],
});

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
/** A second upload of the same block in a frame is kept after the first. */
const keep = (uploads: Map<string, string>, key: string, bytes: string): void => {
  const was = uploads.get(key);
  uploads.set(key, was === undefined ? bytes : `${was}|${bytes}`);
};

/** Five frames of a moving camera and a moving instance; `uploads` keeps what each frame wrote, by block. */
async function run(engine: Engine, uploads: Map<string, string>, frameNo: { n: number }): Promise<void> {
  engine.post.taa = true;
  const scene: Scene = await engine.createScene(content());
  const h = scene.spawn(1);
  const camera = engine.createCamera();
  for (let f = 0; f < 5; f++) {
    frameNo.n = f;
    lookAt(camera, 0.1 * f, 0.5 - 0.05 * f, 5 + 0.2 * f, 0, 0, 0);
    scene.setPosition(h, 0.3 * f, -0.2 * f, 0.5);
    engine.frame(scene, camera, 16 * (f + 1));
  }
  assert.ok(uploads.size > 0);
  scene.destroy();
}

async function webgpuUploads(): Promise<Map<string, string>> {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const uploads = new Map<string, string>(), frameNo = { n: -1 };
    const queue = (fake.device() as unknown as { queue: { writeBuffer(b: { label?: string }, o: number, d: ArrayBuffer | ArrayBufferView, dOff?: number, size?: number): void } }).queue;
    const write = queue.writeBuffer.bind(queue);
    queue.writeBuffer = (b, o, d, dOff, size) => {
      if (b.label === 'taa velocity params' || b.label === 'taa params' || b.label === 'taa movers view') {
        const buffer = ArrayBuffer.isView(d) ? d.buffer : d, base = ArrayBuffer.isView(d) ? d.byteOffset : 0;
        keep(uploads, `frame ${frameNo.n} ${b.label} @${o}`, hex(new Uint8Array(buffer, base + (dOff ?? 0), size ?? buffer.byteLength - (dOff ?? 0))));
      }
      write(b, o, d, dOff, size);
    };
    await run(engine, uploads, frameNo);
    engine.destroy();
    return uploads;
  } finally {
    fake.restore();
  }
}

/** The blocks bound at the TAA binding, by the size of their buffer (the sizes the literal writers filled). */
const GL_BLOCKS = new Map([[144, 'VelocityParams'], [112, 'TaaParams'], [256, 'MoversView']]);

async function webgl2Uploads(): Promise<Map<string, string>> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const uploads = new Map<string, string>(), frameNo = { n: -1 };
  const gl = fake.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  const UNIFORM = fake.gl.UNIFORM_BUFFER;
  // Each uniform buffer's size (bufferData at creation), the one bound, and its last upload until it is bound at the
  // TAA binding: the movers' upload comes before any of their programs is in use.
  const size = new Map<unknown, number>(), pending = new Map<unknown, string>();
  let bound: unknown = null;
  const bind = gl.bindBuffer.bind(gl), data = gl.bufferData.bind(gl), sub = gl.bufferSubData.bind(gl), base = gl.bindBufferBase.bind(gl);
  gl.bindBuffer = (target, h) => { if (target === UNIFORM) bound = h; return bind(target, h); };
  gl.bufferData = (target, bytes, usage) => { if (target === UNIFORM && typeof bytes === 'number') size.set(bound, bytes); return data(target, bytes, usage); };
  gl.bufferSubData = (target, offset, d: unknown) => {
    if (target === UNIFORM) {
      const v = d as ArrayBufferView;
      pending.set(bound, `@${offset as number} ${hex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))}`);
    }
    return sub(target, offset, d);
  };
  gl.bindBufferBase = (target, index, h) => {
    const upload = pending.get(h);
    if (target === UNIFORM && index === GL_TAA_BINDING && upload !== undefined) {
      const block = GL_BLOCKS.get(size.get(h)!);
      assert.ok(block !== undefined, `a ${size.get(h)} B buffer at the TAA binding`);
      const [at, bytes] = upload.split(' ');
      keep(uploads, `frame ${frameNo.n} ${block} ${at}`, bytes!);
      pending.delete(h);
    }
    return base(target, index, h);
  };
  await run(engine, uploads, frameNo);
  engine.destroy();
  return uploads;
}

function check(actual: Map<string, string>, expected: Record<string, string>): void {
  assert.deepEqual(Object.fromEntries(actual), expected);
}

// Captured from the literal-offset writers (12ae0d53).
const WEBGPU: Record<string, string> = {
  'frame 0 taa velocity params @0':
    '000080420000404200000000398ee33b962a1f3f000000800000000000000080000000808d90ed3e3d0d3ebd00000000'
    + '00000080ffff1f41ffffc7420000a041000000809bc8cbbdc2ba7ebf0000000067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040',
  'frame 0 taa movers view @0':
    '67dfcd3f00000000000000000000000000000000e9850840000000009bc8cbbd00000000619561be00000000c2ba7ebf'
    + '000000007bee0e3dcdcc4c3d4acca04067dfcd3f000000000000000000000000000000003b910840000000009bc8cbbd'
    + '00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca04067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040'
    + '00008042000040420000000000000000020800000217000002170000000000008988883c000000400000000000000000',
  'frame 0 taa params @0':
    '000080420000404200008042000040420000000000000000cdcccc3d0000803f0000803f000000000000000000000000'
    + '000000000000803f000000004aa6d2b000000000f881dab40000803fc9d35c3600000000f8815a31000000000000803f00000000000000000000000000000000',
  'frame 1 taa velocity params @0':
    '0000804200004042000000bc398ee3bb0d231f3f20752dad60dc43bc0000008075994aba61dced3eae9c24bd00000000'
    + '01000040000010410000d0420000a0414fec9cbcd889b0bdfeff7ebf0000000067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040',
  'frame 1 taa movers view @0':
    '91dacd3f573760bb000000004eec9cbcd889303aa1c6084000000000d889b0bdbe95bdbcf72c36be00000000feff7ebf'
    + '750d27bdbd7d14bdcdcc4c3d750da740a9d5cd3f23ef68bb000000004eec9cbc00000000d2bc084000000000d889b0bd'
    + 'be55fdbc4c423dbe00000000feff7ebf000000009a3f09a5cdcc4c3d750da74067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040'
    + '00008042000040420000000000000000020800000217000002170000000000008988083d000000400000000000000000',
  'frame 1 taa params @0':
    '000080420000404200008042000040420000804200004042cdcccc3d00000000e2f37f3f192d273b000000008ae3423c'
    + 'b0eda2ba0cfa7f3f00000000cf64ccbb69df4d40b9313fc00000803f905c78c05864fcbc8a65ea3c0000000024ee7f3f00000000000000000000000000000000',
  'frame 2 taa velocity params @0':
    '00008042000040420000003ca1bd843caa0e1f3f027e7a2e2883bcbc00000080acfea6ba1c19ee3ee1e60cbd00000000'
    + '00008040000000410100d8420000a041a52f17bda52f97bd68207fbf00000000a9d5cd3f23ef68bb000000004eec9cbc'
    + '00000000d2bc084000000000d889b0bdbe55fdbc4c423dbe00000000feff7ebf000000009a3f09a5cdcc4c3d750da740',
  'frame 2 taa movers view @0':
    'd8b1cd3fc498d3bb00000000a52f17bda52f17ba23cc084000000000a52f97bd46dc89bde68832be0000000067207fbf'
    + '3f642d3d41d0b33dcdcc4c3d3f64ad404bbbcd3fa0ffbfbb00000000a52f17bd00000000bcdf084000000000a52f97bd'
    + '7ed473bdafff21be0000000067207fbf000000009a3f09a5cdcc4c3d3f64ad40a9d5cd3f23ef68bb000000004eec9cbc'
    + '00000000d2bc084000000000d889b0bdbe55fdbc4c423dbe00000000feff7ebf000000009a3f09a5cdcc4c3d750da740'
    + '0000804200004042000000000000000002080000021700000217000000000000cdcc4c3d000000400000000000000000',
  'frame 2 taa params @0':
    '000080420000404200008042000040420000804200004042cdcccc3d00000000a0f57f3f6f01063b00000000c48d343c'
    + '421b81bae1fa7f3f000000003aefbdbbf9ea4540e68138c00000803f7aef7bc0dcc4e9bcededd93c00000000a5f07f3f00000000000000000000000000000000',
  'frame 3 taa velocity params @0':
    '0000804200004042000040bc26b4173b3ef01e3f6cadeb2ea33b08bd000000801ba9cbba3049ee3e9f9aedbc00000000'
    + '0100c040feffdf400000e0420000a0415cb05abd13237fbd15237fbf000000004bbbcd3fa0ffbfbb00000000a52f17bd'
    + '00000000bcdf084000000000a52f97bd7ed473bdafff21be0000000067207fbf000000009a3f09a5cdcc4c3d3f64ad40',
  'frame 3 taa movers view @0':
    '70a8cd3f3734eebb000000005cb05abd505a3f3a03f908400000000015237fbd604a98bdcaf30abe0000000015237fbf'
    + 'c6da86bd821a553ccdcc4c3d5eceb340f093cd3f7827eabb000000005cb05abd0000000060fb08400000000015237fbd'
    + 'aa35b0bd059708be0000000015237fbf0000000000000000cdcc4c3d5eceb3404bbbcd3fa0ffbfbb00000000a52f17bd'
    + '00000000bcdf084000000000a52f97bd7ed473bdafff21be0000000067207fbf000000009a3f09a5cdcc4c3d3f64ad40'
    + '00008042000040420000000000000000020800000217000002170000000000008988883d000000400000000000000000',
  'frame 3 taa params @0':
    '000080420000404200008042000040420000804200004042cdcccc3d0000000015f77f3fc7dcd43a00000000729d273c'
    + 'af0f4aba94fb7f3f00000000abbeb0bb087e3e40ac1f32c00000803f4f207fc0bbf8d8bc3ce2ca3c00000000bef27f3f00000000000000000000000000000000',
  'frame 4 taa velocity params @0':
    '00008042000040420000803b30a13dbc07ca1e3f9b2f1d2e33372fbd000000808fb4d8baaa6eee3ea363c4bc00000000'
    + '000000410100c0400100e8420000a0412eb88cbd461453bdd50d7fbf00000000f093cd3f7827eabb000000005cb05abd'
    + '0000000060fb08400000000015237fbdaa35b0bd059708be0000000015237fbf0000000000000000cdcc4c3d5eceb340',
  'frame 4 taa movers view @0':
    'b859cd3fc917dfbb000000002eb88cbd461453b9b01a094000000000461453bd199aeabd8f2dcabd00000000d40d7fbf'
    + 'd449ba3ccdfd89bdcdcc4c3dd449ba408462cd3fee26f9bb000000002eb88cbd00000000eb10094000000000461453bd'
    + 'aba1e2bd48cbe1bd00000000d40d7fbf000000009a3f0925cdcc4c3dd449ba40f093cd3f7827eabb000000005cb05abd'
    + '0000000060fb08400000000015237fbdaa35b0bd059708be0000000015237fbf0000000000000000cdcc4c3d5eceb340'
    + '0000804200004042000000000000000002080000021700000217000000000000abaaaa3d000000400000000000000000',
  'frame 4 taa params @0':
    '000080420000404200008042000040420000804200004042cdcccc3d000000004af87f3febf0a63a0000000043ea1b3c'
    + '99601bba2cfc7f3f0000000080b6a4bb358d3740420b2cc00000803f13fe80c08dcac9bce123bd3c0000000085f47f3f00000000000000000000000000000000',
};
const WEBGL2: Record<string, string> = {
  'frame 0 VelocityParams @0':
    '000080420000404200000000398ee33b962a1f3f000000800000000000000080000000808d90ed3e3d0d3ebd00000000'
    + '00000080ffff1f41ffffc7420000a041000000809bc8cbbdc2ba7ebf0000000067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040',
  'frame 0 MoversView @0':
    '67dfcd3f00000000000000000000000000000000e9850840000000009bc8cbbd00000000619561be00000000c2ba7ebf'
    + '000000007bee0e3dcdcc4c3d4acca04067dfcd3f000000000000000000000000000000003b910840000000009bc8cbbd'
    + '00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca04067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040'
    + '00008042000040420000000000000000000040450000804500400045000080bf00000000000000000000000000000000'
    + '8988883c000000400000000000000000',
  'frame 0 TaaParams @0':
    '000080420000404200008042000040420000000000000000cdcccc3d0000803f0000803f000000000000000000000000'
    + '000000000000803f000000004aa6d2b000000000f881dab40000803fc9d35c3600000000f8815a31000000000000803f00000000000000000000000000000000',
  'frame 1 VelocityParams @0':
    '0000804200004042000000bc398ee3bb0d231f3f20752dad60dc43bc0000008075994aba61dced3eae9c24bd00000000'
    + '01000040000010410000d0420000a0414fec9cbcd889b0bdfeff7ebf0000000067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040',
  'frame 1 MoversView @0':
    '91dacd3f573760bb000000004eec9cbcd889303aa1c6084000000000d889b0bdbe95bdbcf72c36be00000000feff7ebf'
    + '750d27bdbd7d14bdcdcc4c3d750da740a9d5cd3f23ef68bb000000004eec9cbc00000000d2bc084000000000d889b0bd'
    + 'be55fdbc4c423dbe00000000feff7ebf000000009a3f09a5cdcc4c3d750da74067dfcd3f000000000000000000000000'
    + '000000003b910840000000009bc8cbbd00000000f8815abe00000000c2ba7ebf0000000000000000cdcc4c3d4acca040'
    + '000080420000404200000000000000000000404500008045004000450040004500000000000000000000000000000000'
    + '8988083d000000400000000000000000',
  'frame 1 TaaParams @0':
    '000080420000404200008042000040420000804200004042cdcccc3d00000000e2f37f3f192d273b000000008ae3423c'
    + 'b0eda2ba0cfa7f3f00000000cf64ccbb69df4d40b9313fc00000803f905c78c05864fcbc8a65ea3c0000000024ee7f3f00000000000000000000000000000000',
  'frame 2 VelocityParams @0':
    '00008042000040420000003ca1bd843caa0e1f3f027e7a2e2883bcbc00000080acfea6ba1c19ee3ee1e60cbd00000000'
    + '00008040000000410100d8420000a041a52f17bda52f97bd68207fbf00000000a9d5cd3f23ef68bb000000004eec9cbc'
    + '00000000d2bc084000000000d889b0bdbe55fdbc4c423dbe00000000feff7ebf000000009a3f09a5cdcc4c3d750da740',
  'frame 2 MoversView @0':
    'd8b1cd3fc498d3bb00000000a52f17bda52f17ba23cc084000000000a52f97bd46dc89bde68832be0000000067207fbf'
    + '3f642d3d41d0b33dcdcc4c3d3f64ad404bbbcd3fa0ffbfbb00000000a52f17bd00000000bcdf084000000000a52f97bd'
    + '7ed473bdafff21be0000000067207fbf000000009a3f09a5cdcc4c3d3f64ad40a9d5cd3f23ef68bb000000004eec9cbc'
    + '00000000d2bc084000000000d889b0bdbe55fdbc4c423dbe00000000feff7ebf000000009a3f09a5cdcc4c3d750da740'
    + '000080420000404200000000000000000000404500008045004000450040004500000000000000000000000000000000'
    + 'cdcc4c3d000000400000000000000000',
  'frame 2 TaaParams @0':
    '000080420000404200008042000040420000804200004042cdcccc3d00000000a0f57f3f6f01063b00000000c48d343c'
    + '421b81bae1fa7f3f000000003aefbdbbf9ea4540e68138c00000803f7aef7bc0dcc4e9bcededd93c00000000a5f07f3f00000000000000000000000000000000',
  'frame 3 VelocityParams @0':
    '0000804200004042000040bc26b4173b3ef01e3f6cadeb2ea33b08bd000000801ba9cbba3049ee3e9f9aedbc00000000'
    + '0100c040feffdf400000e0420000a0415cb05abd13237fbd15237fbf000000004bbbcd3fa0ffbfbb00000000a52f17bd'
    + '00000000bcdf084000000000a52f97bd7ed473bdafff21be0000000067207fbf000000009a3f09a5cdcc4c3d3f64ad40',
  'frame 3 MoversView @0':
    '70a8cd3f3734eebb000000005cb05abd505a3f3a03f908400000000015237fbd604a98bdcaf30abe0000000015237fbf'
    + 'c6da86bd821a553ccdcc4c3d5eceb340f093cd3f7827eabb000000005cb05abd0000000060fb08400000000015237fbd'
    + 'aa35b0bd059708be0000000015237fbf0000000000000000cdcc4c3d5eceb3404bbbcd3fa0ffbfbb00000000a52f17bd'
    + '00000000bcdf084000000000a52f97bd7ed473bdafff21be0000000067207fbf000000009a3f09a5cdcc4c3d3f64ad40'
    + '000080420000404200000000000000000000404500008045004000450040004500000000000000000000000000000000'
    + '8988883d000000400000000000000000',
  'frame 3 TaaParams @0':
    '000080420000404200008042000040420000804200004042cdcccc3d0000000015f77f3fc7dcd43a00000000729d273c'
    + 'af0f4aba94fb7f3f00000000abbeb0bb087e3e40ac1f32c00000803f4f207fc0bbf8d8bc3ce2ca3c00000000bef27f3f00000000000000000000000000000000',
  'frame 4 VelocityParams @0':
    '00008042000040420000803b30a13dbc07ca1e3f9b2f1d2e33372fbd000000808fb4d8baaa6eee3ea363c4bc00000000'
    + '000000410100c0400100e8420000a0412eb88cbd461453bdd50d7fbf00000000f093cd3f7827eabb000000005cb05abd'
    + '0000000060fb08400000000015237fbdaa35b0bd059708be0000000015237fbf0000000000000000cdcc4c3d5eceb340',
  'frame 4 MoversView @0':
    'b859cd3fc917dfbb000000002eb88cbd461453b9b01a094000000000461453bd199aeabd8f2dcabd00000000d40d7fbf'
    + 'd449ba3ccdfd89bdcdcc4c3dd449ba408462cd3fee26f9bb000000002eb88cbd00000000eb10094000000000461453bd'
    + 'aba1e2bd48cbe1bd00000000d40d7fbf000000009a3f0925cdcc4c3dd449ba40f093cd3f7827eabb000000005cb05abd'
    + '0000000060fb08400000000015237fbdaa35b0bd059708be0000000015237fbf0000000000000000cdcc4c3d5eceb340'
    + '000080420000404200000000000000000000404500008045004000450040004500000000000000000000000000000000'
    + 'abaaaa3d000000400000000000000000',
  'frame 4 TaaParams @0':
    '000080420000404200008042000040420000804200004042cdcccc3d000000004af87f3febf0a63a0000000043ea1b3c'
    + '99601bba2cfc7f3f0000000080b6a4bb358d3740420b2cc00000803f13fe80c08dcac9bce123bd3c0000000085f47f3f00000000000000000000000000000000',
};

test('WebGPU: the TAA blocks hold the bytes the literal writers wrote', async () => {
  check(await webgpuUploads(), WEBGPU);
});

test('WebGL 2: the TAA blocks hold the bytes the literal writers wrote', async () => {
  check(await webgl2Uploads(), WEBGL2);
});
