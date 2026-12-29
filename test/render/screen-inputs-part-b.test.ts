// The main pass of a scene with screen-space effects (render/screen-inputs.ts) draws what comes after the opaque
// surfaces as the split frame does (render/forward-pass.ts executeSplit). The two are written twice: this draws one
// scene through both on the fake device and compares the calls they record, so a binding or a draw that one of them
// gets and the other lacks fails here.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent, type SceneOptions } from '../../src/index.ts';
import { ambientOcclusion, screenReflections } from '../../src/screen-effects/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material: number, z: number) => buildMesh({
  name, positions: [-1, 0, z, 1, 0, z, 1, 1, z, -1, 1, z], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
});

const content = (): SceneContent => ({
  meshes: [quad('stone', 0, -1), quad('pane', 1, 0), quad('glass', 2, 0.5), quad('soft', 3, 0.25)],
  textures: [],
  materials: [{ name: 'stone' }, { name: 'pane', alpha: 0.4, alphaMode: 'blend' }, { name: 'clear', glass: { transmission: 1, thickness: 0.3 } },
    { name: 'soft', hook: 'soft', alphaMode: 'blend' }],
  statics: [{ mesh: 0 }, { mesh: 1 }, { mesh: 2 }, { mesh: 3 }],
}) as unknown as SceneContent;

const OPTIONS: SceneOptions = {
  lines: true, keepMergedSources: true,
  // A hook that reads the scene depth, which both ways give it before part B.
  hooks: [{ name: 'soft', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.alpha = sceneDepthAt(s.uv); return o; }' }],
  particles: [{ name: 'motes', capacity: 100, life: 4, rate: 2000, size: 0.1, speed: 0.4, spread: 2, color: [1, 1, 1, 0.5], blend: 'premultiplied' }],
  volumes: [{ position: [0, 0.6, -0.6], halfSize: [0.5, 0.5, 0.5], size: { width: 4, height: 4, depth: 4 }, medium: { scattering: [1, 1, 1], extinction: 1 } }],
};

interface Call {
  /** The label of the pass, '' for a call on the command encoder. */
  readonly pass: string;
  readonly text: string;
}

// A frame set is part of a pipeline's name; the two scenes keep different ones.
const named = (x: unknown): string => Array.isArray(x) ? `[${x.map(named).join()}]`
  : typeof x === 'object' && x !== null
    ? 'label' in x ? String(x.label).replace(/\.f\d+/, '') : 'texture' in x ? named(x.texture) : JSON.stringify(x)
    : String(x);

/** Records the command encoders' calls, and those of their passes, from now on. */
function record(device: GPUDevice): Call[] {
  const calls: Call[] = [];
  const watch = <T extends object>(target: T, pass: string): T => new Proxy(target, {
    get(of, key) {
      const value = Reflect.get(of, key) as unknown;
      if (typeof value !== 'function' || typeof key !== 'string') return value;
      return (...args: unknown[]): unknown => {
        if (key === 'beginRenderPass' || key === 'beginComputePass') {
          const label = (args[0] as GPUObjectDescriptorBase | undefined)?.label ?? key;
          calls.push({ pass: '', text: `${key} ${label}` });
          return watch(value.apply(of, args) as object, label);
        }
        if (key !== 'finish') calls.push({ pass, text: `${key} ${args.map(named).join(' ')}` });
        return value.apply(of, args);
      };
    },
  });
  const make = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (d) => watch(make(d), '');
  return calls;
}

/** One frame of the scene in an engine of its own, so that both ways see the same clock and the same particles. */
async function frame(fake: ReturnType<typeof installFakeWebGpu>, msaa: 1 | undefined, options: SceneOptions): Promise<Call[]> {
  const engine = await createEngine(fake.canvas, { tier: 'high', msaa });
  const device = fake.device()!;
  (device.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
  const camera = engine.createCamera();
  lookAt(camera, 0, 1, 4, 0, 0.5, 0);
  const scene = await engine.createScene(content(), options);
  await createWaters(scene, [{ bounds: [-2, -2, 2, 2], height: 0.1 }]);
  scene.add('pane', { position: [0.5, 0, 1] });
  scene.add('glass', { position: [-0.5, 0, 1] });
  scene.add('stone', { position: [0, 0, -0.5] });
  scene.createLines({ kind: 'segments', color: [1, 1, 0, 1], size: 3, positions: [-1, 1, 0, 1, 1, 0] });
  scene.createLines({ kind: 'segments', color: [0, 1, 1, 0.5], size: 3, positions: [-1, 0.8, 0, 1, 0.8, 0] });
  scene.addEmitter('motes', { position: [0, 0.5, 0] });
  for (let i = 1; i < 3; i++) engine.frame(scene, camera, i * 16);
  const calls = record(device);
  engine.frame(scene, camera, 48);
  scene.destroy();
  engine.destroy();
  return calls;
}

/** From the end of pass `label` to the end of part B. What the frame does later belongs to the post chain. */
function after(calls: readonly Call[], label: string): string[] {
  const end = (pass: string): number => {
    const at = calls.findIndex((c) => c.pass === pass && c.text.startsWith('end'));
    assert.ok(at >= 0, `no pass '${pass}' in ${calls.map((c) => c.text).join(' | ')}`);
    return at;
  };
  return calls.slice(end(label) + 1, end('forward B') + 1).map((c) => `${c.pass}: ${c.text}`);
}

const draws = (calls: readonly Call[], passes: readonly string[]): string[] =>
  calls.filter((c) => passes.includes(c.pass) && /^(draw|executeBundles)/.test(c.text)).map((c) => c.text).sort();

for (const [msaa, samples] of [[1, 1], [undefined, 4]] as const) {
  test(`after the opaque part, a frame with screen-space effects records what the split frame records, ${samples}x`, async () => {
    const fake = installFakeWebGpu();
    try {
      const split = await frame(fake, msaa, OPTIONS);
      const effects = await frame(fake, msaa, { ...OPTIONS, screen: [...ambientOcclusion(), ...screenReflections()] });
      const rest = after(effects, 'forward after effects');
      // The case holds what it is for: glass, blended statics and instances, lines, a volume and particles.
      const b = rest.filter((c) => c.startsWith('forward B: '));
      for (const part of [/setPipeline .*glass/i, /executeBundles .*blend/, /setPipeline .*line/i, /setPipeline .*particle/i]) {
        assert.ok(b.some((c) => part.test(c)), `${part} in ${b.join(' | ')}`);
      }
      assert.ok(rest.some((c) => /volume/i.test(c)), rest.join(' | '));
      assert.ok(rest.some((c) => /^water: draw/.test(c)), rest.join(' | '));
      assert.deepEqual(rest, after(split, 'forward A'));
      // The sky and the opaque lines move from part A to the pass after the effects; nothing else changes place.
      assert.deepEqual(draws(effects, ['forward A', 'forward after effects']), draws(split, ['forward A']));
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  });
}
