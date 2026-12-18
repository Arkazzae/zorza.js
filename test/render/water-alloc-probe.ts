// Run by water.test.ts in a process of its own: writing every field of a Water allocates nothing, on its own and bound
// to a scene, with the frame that uploads the changed block. The numbers are heap numbers already (arrays of generic
// elements), as a game's are; the vector values are kept arrays, since an array literal is the caller's allocation.
import { createEngine, createWater, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { installFakeWebGpu } from './fakes.ts';

const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};
const n = generic(Array.from({ length: 16 }, (_, i) => 0.05 + i * 0.0625));
const boxes = Array.from({ length: 16 }, (_, i) => [-4 - i * 0.25, -1, 4, 8 + i * 0.5] as const);
const triples = Array.from({ length: 16 }, (_, i) => [0.5 + i * 0.01, 0.25, i * 0.125] as const);
const strings = Array.from({ length: 16 }, (_, i) => `#${(i * 0x0f0f0f).toString(16).padStart(6, '0').slice(-6)}`);

function writeAll(lake: ReturnType<typeof createWater>, k: number): void {
  lake.height = n[k];
  lake.waves = n[(k + 1) & 15];
  lake.reach = n[(k + 2) & 15];
  lake.foam = n[(k + 3) & 15];
  lake.refraction = n[(k + 4) & 15];
  lake.reflectance = n[(k + 5) & 15];
  lake.bounds = boxes[k];
  lake.absorption = triples[k];
  if (k & 1) lake.sky = triples[(k + 7) & 15];
  else lake.sky = strings[k];
}

const loose = createWater({ bounds: [-4, -1, 4, 8] });
await checkExactHeap('fields of a water without a scene', (frames) => {
  for (let i = 0; i < frames; i++) writeAll(loose, i & 15);
});

const fake = installFakeWebGpu({ timestamps: false });
const engine = await createEngine(fake.canvas);
const mesh = buildMesh({ name: 'bank', positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 2, 1] });
const lake = createWater({ bounds: [-4, -1, 4, 8] });
const scene = await engine.createScene({ meshes: [mesh], textures: [], materials: [{ name: 'stone' }], statics: [{ mesh: 0 }], water: lake });
const camera = engine.createCamera();
lookAt(camera, 0, 3, 5, 0, 0, 0);
let time = 0;
engine.frame(scene, camera, time += 16);

// Reuse the fake driver's transient objects. Count the water block itself, since other
// uniform uploads would hide a missing write, and require a submission on every frame.
const device = fake.device() as unknown as Record<string, unknown> & { queue: Record<string, unknown> };
const noop = (): void => {};
const pass = { setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop, draw: noop, drawIndexed: noop, setViewport: noop,
  setScissorRect: noop, setBlendConstant: noop, executeBundles: noop, end: noop };
const commands = {};
const encoder = { beginRenderPass: () => pass, copyBufferToBuffer: noop, copyTextureToTexture: noop, copyTextureToBuffer: noop, resolveQuerySet: noop,
  finish: () => commands };
device.createCommandEncoder = () => encoder;
const waterData = (scene.internal as { screen: { values: { data: Float32Array } } }).screen.values.data;
let uploads = 0, submissions = 0;
device.queue.submit = () => { submissions++; };
device.queue.writeBuffer = (_buffer: unknown, _offset: number, data: unknown) => {
  if (data === waterData) uploads++;
};
device.queue.writeTexture = noop;
const view = {}, texture = { createView: () => view };
(fake.canvas.getContext('webgpu') as unknown as Record<string, unknown>).getCurrentTexture = () => texture;
performance.now = () => 0;

let tick = 0;
function draw(frames: number): void {
  for (let i = 0; i < frames; i++) {
    writeAll(lake, tick++ & 15);
    engine.frame(scene, camera, time += 16);
    if (uploads !== tick || submissions !== tick) throw new Error(`water frame ${tick}: ${uploads} uploads, ${submissions} submissions`);
  }
}
draw(8_000);
await checkExactHeap('fields of a water in a scene, and the frame that uploads them', draw);
engine.destroy();
fake.restore();
