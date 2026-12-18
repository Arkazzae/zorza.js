// Run by stretch-loading.test.ts in a process of its own: the per-axis half of attachments fails to load (the module
// throws as it evaluates), and createScene of a scene with per-axis scale rejects with that error; a plain scene loads.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/scene/attachments-stretch.ts')) return { format: 'module', source: "throw new Error('the per-axis half did not load');", shortCircuit: true };
    return next(url, context);
  },
});

const { installFakeWebGpu } = await import('../render/fakes.ts');
const { createEngine } = await import('../../src/engine.ts');
const { buildMesh } = await import('../../src/asset/mesh-builder.ts');
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas);
const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = { meshes: [quad], materials: [{ name: 'paint' }], statics: [{ mesh: 0 }] };
const plain = await engine.createScene(content);
plain.destroy();
const before = fake.live.size;
let message = 'createScene resolved';
try {
  await engine.createScene(content, { stretch: true });
} catch (err) {
  message = (err as Error).message;
}
const after = fake.live.size;
engine.destroy();
fake.restore();
console.log(JSON.stringify({ message, before, after }));
