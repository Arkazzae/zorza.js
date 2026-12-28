// Pictures compressed into blocks while they load (TextureOptions.compress), on both backends' fakes: the format each
// takes, what the ledger, the memory inspector and an edit's report count, that nothing of the encoder is left behind,
// what is refused and what keeps its texels. The blocks themselves need a GPU: examples/compress-check.

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type TextureDesc } from '../../src/engine.ts';
import { inspectMemory } from '../../src/gpu/memory-inspector.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import { resolveTexture } from '../../src/render/content-defaults.ts';
import { blockChoice, blockLevels, chainBlocks, keepsTexels } from '../../src/render/texture-compress.ts';
import { decodeTextures } from '../../src/render/texture-decode.ts';
import type { TexturePixels } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

type Backend = 'webgpu' | 'webgl2';
type Family = 'bc' | 'astc' | 'etc2';
const FEATURES = { bc: ['texture-compression-bc'], astc: ['texture-compression-astc'], etc2: ['texture-compression-etc2'] };
const EXTENSIONS = {
  bc: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'], astc: ['WEBGL_compressed_texture_astc'], etc2: ['WEBGL_compressed_texture_etc'],
};

interface Rig {
  readonly engine: Engine;
  /** GPU objects alive that an encoder could leave: textures, buffers, framebuffers, vertex arrays and fences. */
  live(): number;
  /** Compute pipelines made so far on WebGPU, encoder programs on WebGL 2. */
  encoders(): number;
  readonly misuse: readonly string[];
  close(): void;
}

async function rig(backend: Backend, families: readonly Family[] = ['bc']): Promise<Rig> {
  if (backend === 'webgpu') {
    const fake = installFakeWebGpu({ features: families.flatMap((f) => FEATURES[f]), slowWork: true });
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60, onError: (m) => assert.fail(m) });
    return { engine, live: () => fake.live.size, encoders: () => fake.created.computePipeline ?? 0, misuse: fake.misuse, close: () => { engine.destroy(); fake.restore(); } };
  }
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float', ...families.flatMap((f) => EXTENSIONS[f])] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60, onError: (m) => assert.fail(m) });
  const kinds = new Set(['Texture', 'Buffer', 'Framebuffer', 'VertexArray', 'Sync']);
  return {
    engine, live: () => [...fake.live].filter((o) => kinds.has(o.kind)).length, misuse: fake.misuse, close: () => engine.destroy(),
    encoders: () => fake.named('shaderSource').filter((c) => String(c[2]).includes('void encodeBlock()')).length,
  };
}

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const picture = (width: number, height: number): TexturePixels => ({ width, height, data: new Uint8Array(width * height * 4).fill(90) });
const SET: readonly TextureDesc[] = [
  { name: 'bark', usage: 'color', image: picture(16, 8) },
  { name: 'bark normal', usage: 'normal', image: picture(16, 16) },
  { name: 'bark orm', usage: 'orm', image: picture(8, 8), mipmaps: false },
];
/** Blocks of 16 bytes: 16 × 8 with mips is 8 + 2 + 1 + 1 + 1, 16 × 16 is 16 + 4 + 1 + 1 + 1, 8 × 8 alone is 4. */
const SET_BYTES = 16 * (13 + 23 + 4);
const scene = (textures: readonly TextureDesc[]): SceneContent => ({
  meshes: [panel], statics: [{ mesh: 0 }], textures,
  materials: [{ name: 'm', colorTexture: 0, ...(textures[1]?.usage === 'normal' ? { normalTexture: 1, ormTexture: 2 } : {}) }],
});
const asking = (textures: readonly TextureDesc[]): TextureDesc[] => textures.map((t) => ({ ...t, compress: true }));

/** The console's warnings of the engine while a test runs. */
function warnings(t: TestContext): string[] {
  const out: string[] = [];
  t.mock.method(console, 'warn', (m: string) => { out.push(m); });
  return out;
}

test('BC first, ASTC 4 × 4 without it, and nothing for ETC2 alone; sides must be whole blocks', () => {
  const only = (...prefixes: string[]) => (format: string): string | null => (prefixes.some((p) => format.startsWith(p)) ? null : 'missing');
  const both = only('bc', 'astc'), astc = only('astc'), etc = only('etc2', 'eac');
  assert.deepEqual(blockChoice('rgba8unorm-srgb', both), ['bc7-rgba-unorm-srgb', 'bc7']);
  assert.deepEqual(blockChoice('rgba8unorm', both), ['bc7-rgba-unorm', 'bc7']);
  assert.deepEqual(blockChoice('rg8unorm', both), ['bc5-rg-unorm', 'bc5']);
  assert.deepEqual(blockChoice('rgba8unorm-srgb', astc), ['astc-4x4-unorm-srgb', 'astc']);
  assert.deepEqual(blockChoice('rgba8unorm', astc), ['astc-4x4-unorm', 'astc']);
  assert.deepEqual(blockChoice('rg8unorm', astc), ['astc-4x4-unorm', 'astcNormal']);
  const choice = blockChoice('rgba8unorm', both);
  assert.equal(blockChoice('rgba8unorm', etc), null);
  assert.equal(keepsTexels(8, 12, choice), null);
  assert.match(keepsTexels(8, 8, null)!, /neither BC nor ASTC/);
  for (const [w, h] of [[6, 8], [8, 2], [1, 1]]) assert.match(keepsTexels(w, h, choice)!, new RegExp(`${w} × ${h} is not whole`));
});

test('a chain\'s levels follow each other in whole blocks, their rows padded as a buffer copy needs', () => {
  const at = (l: ReturnType<typeof blockLevels>): number[][] => l.map((x) => [x.width, x.height, x.across, x.down, x.offset, x.stride]);
  assert.deepEqual(at(blockLevels(16, 8, true, 1)), [[16, 8, 4, 2, 0, 4], [8, 4, 2, 1, 8, 2], [4, 2, 1, 1, 10, 1], [2, 1, 1, 1, 11, 1], [1, 1, 1, 1, 12, 1]]);
  assert.deepEqual(at(blockLevels(72, 8, true, 16)).slice(0, 3), [[72, 8, 18, 2, 0, 32], [36, 4, 9, 1, 64, 16], [18, 2, 5, 1, 80, 16]]);
  assert.equal(chainBlocks(blockLevels(16, 8, true, 1)), 13);
  assert.equal(chainBlocks(blockLevels(16, 8, false, 16)), 32);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a set takes its blocks' bytes and leaves nothing of the encoder; without the option it takes its texels'`, async () => {
    const inspector = inspectMemory();
    try {
      for (const [family, formats] of [
        ['bc', ['bc7-rgba-unorm-srgb', 'bc5-rg-unorm', 'bc7-rgba-unorm']], ['astc', ['astc-4x4-unorm-srgb', 'astc-4x4-unorm', 'astc-4x4-unorm']],
      ] as const) {
        const r = await rig(backend, [family]);
        try {
          // What the engine makes for its first frame stays with it.
          const first = await r.engine.createScene(scene(SET));
          r.engine.frame(first, r.engine.createCamera(), 0);
          first.destroy();
          const bare = r.live();
          const plain = await r.engine.createScene(scene(SET));
          r.engine.frame(plain, r.engine.createCamera(), 16);
          const texels = (plain.internal as unknown as SceneCore).mem.textureBytes, objects = r.live() - bare;
          plain.destroy();
          const small = await r.engine.createScene(scene(asking(SET))), mem = (small.internal as unknown as SceneCore).mem;
          r.engine.frame(small, r.engine.createCamera(), 32);
          // RGBA8 with mips, R and G with mips, RGBA8 alone: the textures alone differ between the scenes.
          assert.equal(texels - mem.textureBytes, 4 * (128 + 32 + 8 + 2 + 1) + 2 * (256 + 64 + 16 + 4 + 1) + 4 * 64 - SET_BYTES, `${family}: saved`);
          assert.equal(r.live() - bare, objects, `${family}: objects`);
          const held = inspector.snapshot().resources.filter((x) => SET.some((t) => x.label.startsWith(t.name!)));
          assert.deepEqual(held.map((x) => [x.label, x.format, x.bytes]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)), [
            ['bark', formats[0], 16 * 13], ['bark normal', formats[1], 16 * 23], ['bark orm', formats[2], 16 * 4],
          ], `${family}: the inspector`);
          small.destroy();
          assert.equal(r.live(), bare, `${family}: after the release`);
          assert.deepEqual(r.misuse, []);
        } finally {
          r.close();
        }
      }
    } finally {
      inspector.stop();
    }
  });

  test(`${backend}: an engine compiles its encoder with the first load that compresses, and every later scene finds it`, async () => {
    const r = await rig(backend);
    try {
      const none = r.encoders();
      (await r.engine.createScene(scene(asking(SET)))).destroy();
      assert.equal(r.encoders() - none, 2, 'BC7 and BC5');
      // The scene that compiled them is gone: they are the engine's.
      (await r.engine.createScene(scene(asking(SET)))).destroy();
      assert.equal(r.encoders() - none, 2);
      assert.deepEqual(r.misuse, []);
    } finally {
      r.close();
    }
  });

  test(`${backend}: pictures that cannot be compressed keep their texels, and one warning a reason names them`, async (t) => {
    const said = warnings(t);
    const r = await rig(backend);
    try {
      const six = Array.from({ length: 6 }, (_, k): TextureDesc => ({ name: `p${k}`, usage: 'color', image: picture(6, 8) }));
      const s = await r.engine.createScene(scene(asking([SET[0], ...six])));
      const text = said.join('\n');
      assert.equal(said.length, 1, text);
      assert.equal(text, '[zorza] TextureOptions.compress: p0, p1, p2, p3, p4 and 1 more stay uncompressed: 6 × 8 is not whole 4 × 4 blocks');
      s.destroy();
    } finally {
      r.close();
    }
    said.length = 0;
    const bare = await rig(backend, ['etc2']);
    try {
      const s = await bare.engine.createScene(scene(asking(SET.slice(0, 1))));
      assert.equal(said.join('\n'), '[zorza] TextureOptions.compress: bark stays uncompressed: this device samples neither BC nor ASTC textures');
      s.destroy();
    } finally {
      bare.close();
    }
  });

  test(`${backend}: an editable texture, a view target and a value that is no boolean are refused; compressed levels ignore the option`, async () => {
    const r = await rig(backend);
    try {
      const live = r.live(), rejects = (desc: unknown, message: RegExp): Promise<void> =>
        assert.rejects(r.engine.createScene(scene([desc as TextureDesc]), { editable: true }), message);
      await rejects({ ...SET[0], compress: true, editable: true }, /texture bark: an editable texture is written as RGBA8, so it cannot be compressed \(TextureOptions\.compress\)/);
      await rejects({ name: 'mirror', usage: 'color', target: { width: 8, height: 8 }, compress: true }, /texture mirror: a view target is drawn into, so it cannot be compressed/);
      await rejects({ ...SET[0], compress: 'bc7' }, /texture bark: compress must be true or false/);
      assert.equal(r.live(), live);
      const levels = [32 * 4, 32, 16, 16, 16].map((n) => new Uint8Array(n));
      const s = await r.engine.createScene(scene([{ name: 'given', usage: 'color', compress: true, compressed: { format: 'bc7-rgba-unorm-srgb', width: 16, height: 8, levels } }]));
      s.destroy();
    } finally {
      r.close();
    }
  });

  test(`${backend}: an edit adds and releases compressed pictures; its report counts the texels it uploaded`, async () => {
    const r = await rig(backend);
    try {
      const s: Scene = await r.engine.createScene(scene(SET.slice(0, 1)), { editable: true }), mem = (s.internal as unknown as SceneCore).mem;
      const camera = r.engine.createCamera();
      let now = 0;
      const publish = async (stage: (e: ReturnType<Scene['edit']>) => void) => {
        const edit = s.edit();
        stage(edit);
        const done = edit.commit();
        done.catch(() => {});
        for (let k = 0; k < 200 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          r.engine.frame(s, camera, now += 16);
        }
        return done;
      };
      r.engine.frame(s, camera, 0);
      const before = mem.textureBytes, objects = r.live();
      let first = -1;
      const report = await publish((e) => { first = e.addTextures(asking(SET)); });
      assert.equal(mem.textureBytes - before, SET_BYTES);
      assert.equal(r.live() - objects, SET.length);
      assert.equal(report.uploadBytes, 4 * 16 * 8 + 2 * 16 * 16 + 4 * 8 * 8);
      await publish((e) => e.release({ textures: [first, first + 1, first + 2] }));
      assert.equal(mem.textureBytes, before);
      assert.equal(r.live(), objects);
      assert.deepEqual(r.misuse, []);
      s.destroy();
    } finally {
      r.close();
    }
  });

  test(`${backend}: the KHR lobes take compressed pictures in every slot, the sheen colour as sRGB and the rest as data`, async () => {
    const inspector = inspectMemory(), r = await rig(backend);
    try {
      const names = ['sheen', 'sheen roughness', 'diffuse roughness', 'iridescence', 'iridescence thickness', 'anisotropy'];
      const textures = names.map((name, k): TextureDesc => ({ name, usage: k === 0 ? 'color' : 'orm', image: picture(8, 8), compress: true }));
      const s = await r.engine.createScene({
        ...scene(textures),
        materials: [{
          name: 'lobes', sheen: { color: [1, 1, 1], roughness: 1, colorTexture: 0, roughnessTexture: 1 }, diffuseRoughness: { roughness: 0.5, texture: 2 },
          iridescence: { strength: 1, strengthTexture: 3, thicknessTexture: 4 }, anisotropy: { strength: 1, texture: 5 },
        }],
      });
      r.engine.frame(s, r.engine.createCamera(), 0);
      const held = inspector.snapshot().resources.filter((x) => names.includes(x.label));
      assert.deepEqual(names.map((n) => held.find((x) => x.label === n)?.format), ['bc7-rgba-unorm-srgb', ...names.slice(1).map(() => 'bc7-rgba-unorm')]);
      s.destroy();
      assert.deepEqual(r.misuse, []);
    } finally {
      r.close();
      inspector.stop();
    }
  });

  test(`${backend}: an engine destroyed while pictures are encoded ends the load with its error and frees everything`, async () => {
    const r = await rig(backend);
    const live = r.live();
    // Larger than one slice of blocks, so the encoder waits in the middle.
    const load = r.engine.createScene(scene(asking([{ name: 'large', usage: 'color', image: picture(2048, 1024) }])));
    load.catch(() => {});
    for (let k = 0; k < 400 && r.live() < live + 3; k++) await new Promise((resolve) => setImmediate(resolve));
    r.close();
    await assert.rejects(load);
    assert.equal(r.live(), 0);
    assert.deepEqual(r.misuse, []);
  });
}

test('webgpu: a queue that rejects the wait for its work, as a lost device may, leaves no unhandled rejection', async () => {
  // The queue's answer comes a task later, when the encoder has long gone on recording or returned: a rejection that
  // nothing awaits reaches the page (and fails this test).
  const fake = installFakeWebGpu({ features: FEATURES.bc, lostDeviceNoOps: true });
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  let waits = 0;
  fake.device()!.queue.onSubmittedWorkDone = () => {
    waits++;
    return new Promise((_, reject) => setTimeout(() => reject(new Error('the queue lost its device')), 0));
  };
  try {
    const s = await engine.createScene(scene(asking([{ name: 'large', usage: 'color', image: picture(2048, 1024) }])));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(waits >= 2, `${waits} waits: more than one slice`);
    s.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('a picture shrunk to the tier\'s size takes sides of whole blocks when it is to be compressed, and only then', async () => {
  const g = globalThis as Record<string, unknown>, saved = [g.ImageData, g.createImageBitmap];
  g.ImageData = class { width: number; height: number; constructor(_: unknown, w: number, h: number) { this.width = w; this.height = h; } };
  g.createImageBitmap = (source: { width: number; height: number }, o: ImageBitmapOptions = {}) =>
    Promise.resolve({ width: o.resizeWidth ?? source.width, height: o.resizeHeight ?? source.height, close() {} });
  try {
    const size = async (width: number, height: number, max: number, compress: boolean): Promise<number[]> => {
      const { sources } = await decodeTextures([resolveTexture({ usage: 'color', image: picture(width, height), compress }, 0)], max, 16384, null);
      const { width: w, height: h } = sources[0] as { width: number; height: number };
      return [w, h];
    };
    assert.deepEqual(await size(250, 128, 100, false), [100, 51]);
    assert.deepEqual(await size(250, 128, 100, true), [100, 52]);
    assert.deepEqual(await size(300, 4, 64, true), [64, 4]);
    assert.deepEqual(await size(64, 64, 128, true), [64, 64]);
  } finally {
    [g.ImageData, g.createImageBitmap] = saved;
  }
});
