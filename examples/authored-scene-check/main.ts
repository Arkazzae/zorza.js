import { addAuthoredModel, authoredCameras, createEngine, createMeshHit, openPack, type PackContent } from '../../src/index.ts';
import { buildPack, createPackWorkers, loadGlb } from '../../src/pack/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { doorGlb } from './fixture.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 400, height = 200;

async function packDoor(): Promise<PackContent> {
  const bytes = await doorGlb();
  const worker = new Worker(new URL('../../src/pack/worker.ts', import.meta.url), { type: 'module' });
  let replies = 0;
  worker.addEventListener('message', () => { replies++; });
  const pool = createPackWorkers([worker], { onWorkerError: () => worker.terminate() });
  let url: string | undefined, door: PackContent | undefined;
  try {
    // The origin sandbox allows same-origin module workers. Use plain mode to exercise fetch(blob:) too.
    if (params.get('loadGlb') === '1') url = URL.createObjectURL(new Blob([bytes.slice()], { type: 'model/gltf-binary' }));
    for (const scene of [0, 1]) {
      const options = { authored: true, scene, extras: ['tag'] };
      const input = { file: 'door.glb', bytes, ...options };
      const local = buildPack([input]);
      const before = replies;
      const remote = await pool.build([input]);
      const same = local.bytes.length === remote.bytes.length && local.bytes.every((v, i) => v === remote.bytes[i]);
      check(`scene ${scene} worker replies with identical bytes`, replies > before && same,
        { replies: replies - before, bytes: remote.bytes.length, same });
      let pack = await openPack(remote.bytes);
      if (url) {
        const start = replies;
        const loaded = await loadGlb(url, { ...options, worker: pool });
        const sameScene = JSON.stringify(pack.toc.models[0].authored) === JSON.stringify(loaded.pack.toc.models[0].authored);
        check(`scene ${scene} loadGlb uses the worker and keeps the selected scene`, replies > start && sameScene,
          { replies: replies - start, sameScene });
        pack = loaded.pack;
      }
      const content = await pack.content();
      const authored = content.models.get('door')!.authored!;
      const cameras = authoredCameras(authored);
      const camera = cameras[0], light = authored.lights[0];
      check(`scene ${scene} choice and tag`, authored.source === scene && authored.extras?.tag === (scene ? 'entrance' : 'stock'),
        { scene: authored.source, tag: String(authored.extras?.tag) });
      if (scene === 0) {
        check('orthographic store camera and spot cone', cameras.length === 1 && camera.node === 7 &&
          camera.projection === 'orthographic' && camera.height === 4 && light.type === 'spot' && light.spot?.outerConeAngle === 0.5,
          { node: camera.node, height: Number(camera.height), light: light.type, outerCone: Number(light.spot?.outerConeAngle) });
      } else {
        const hinge = authored.nodes.find(n => n.source === 3)!;
        check('only requested node properties survive', hinge.extras?.tag === 'entry-door' && !('internal' in hinge.extras),
          { extras: JSON.stringify(hinge.extras) });
        check('two camera instances share one perspective definition', cameras.length === 2 && authored.cameras.length === 1 &&
          camera.node === 4 && cameras[1].node === 8 && camera.projection === 'perspective' && camera.fovY === 0.45 &&
          camera.position?.join() === '5,0.5,8', { count: cameras.length, position: String(camera.position), node: camera.node });
        door = content;
      }
    }
    harness.stats.workerReplies = replies;
    if (!door) throw new Error('Missing door scene');
    return door;
  } finally {
    if (url) URL.revokeObjectURL(url);
    pool.dispose();
    worker.terminate();
  }
}

/** Count changed RGB pixels in each half, allowing two byte values for rounding. */
function changes(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let left = 0, right = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) <= 2) continue;
    if ((i / 4) % width < width / 2) left++;
    else right++;
  }
  return { left, right };
}

// Project the same world points used by the picking rays with the fixture's known perspective camera.
function sample(pixels: Uint8ClampedArray, x: number): number {
  const scale = height / (2 * Math.tan(0.45 / 2) * 8);
  const col = Math.floor(width / 2 + (x + 0.25 - 5) * scale);
  const row = Math.floor(height / 2 + (0.5 - 0.25) * scale);
  return pixels[4 * (row * width + col)];
}

async function run(): Promise<void> {
  harness.stats.checks = checks;
  const content = await packDoor();
  const { meshes, materials, textures } = content;
  for (const mesh of meshes) mesh.pick = true;
  const sheet = document.createElement('canvas');
  sheet.width = width * 2 + 12;
  sheet.height = (height + 32) * 2;
  document.body.append(sheet);
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#e6eaee';
  ctx.font = '14px system-ui';
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  try {
    harness.stats.backend = engine.backend;
    check('requested renderer is active', engine.backend === backend, { requested: backend, active: engine.backend });
    engine.post.directOutput = false;
    engine.post.toneMapper = 'none';
    engine.post.autoExposure = false;
    engine.post.renderScale = 1;
    engine.post.dither = 0;
    engine.post.taa = false;
    const camera = engine.createCamera(authoredCameras(content.models.get('door')!.authored!)[0]);
    const scene = await engine.createScene({ meshes, materials, textures }, { maxLights: 1 });
    try {
      scene.clearColor.set([0.012, 0.02, 0.035]);
      const model = addAuthoredModel(scene, content, 'door');
      const lamp = model.light(5)!;
      check('the point light inherits the parent transform', lamp.kind === 'point' && lamp.position.x === 3 && lamp.range === 6,
        { kind: lamp.kind, x: lamp.position.x, range: lamp.range });
      const hit = createMeshHit();
      const pick = (x: number) => scene.pick([x + 0.25, 0.25, 3, 0, 0, -1], hit) ? hit.object : null;
      function draw(frame: number, label: string, expected: number): Uint8ClampedArray {
        engine.frame(scene, camera, frame * 1000 / 60);
        const pixels = readCanvas(canvas);
        const { dynamicVisible, gpuErrors } = engine.stats;
        const left = pick(3), right = pick(6);
        check(label, dynamicVisible === expected && gpuErrors === 0 && lamp.visible === (expected === 2) &&
          left === (expected > 0 ? model.instances(0)[0] : null) && right === (expected === 2 ? model.instances(1)[0] : null),
          { dynamicVisible, gpuErrors, lamp: lamp.visible, left: !!left, right: !!right });
        const x = frame % 2 * (width + 12), y = Math.floor(frame / 2) * (height + 32);
        ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), x, y);
        ctx.fillText(label, x, y + height + 18);
        return pixels;
      }
      const first = draw(0, 'Initial visibility', 1);
      model.setVisible(2, true);
      const both = draw(1, 'Right panel visible', 2);
      model.setVisible(2, false);
      const restored = draw(2, 'Initial visibility restored', 1);
      model.setVisible(3, false);
      const blank = draw(3, 'Both panels hidden', 0);
      const initial = changes(blank, first), revealed = changes(first, both);
      const repeated = diffImages(first, restored, width, 2);
      const left = sample(first, 3) - sample(blank, 3), right = sample(both, 6) - sample(blank, 6);
      check('both pick rays land on the rendered orange surface', left > 40 && right > 40, { left, right });
      check('the first frame draws only the left triangle', initial.left > 100 && initial.right === 0, initial);
      check('revealing the sibling changes only the right half', revealed.left === 0 && revealed.right > 100, revealed);
      check('hiding it restores every pixel within two bytes', repeated.pixels === 0, repeated);
      model.remove();
    } finally { scene.destroy(); }
  } finally { engine.destroy(); }
  finishChecks();
}

run().then(() => {
  function tick(): void {
    harness.frame++;
    requestAnimationFrame(tick);
  }
  tick();
}).catch(error => fail(String(error?.stack ?? error)));
