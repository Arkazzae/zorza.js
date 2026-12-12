// A shared material, no camera writes. A flat height of one has a known shift in the two opposing views.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { parallax } from './parallax.ts';

const W = 480, H = 180, split = 200;
const panel = buildMesh({
  name: 'slate', positions: [-2, -2, 0, 2, -2, 0, 2, 2, 0, -2, 2, 0],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3],
});
const ramp = { width: 128, height: 2, data: Uint8Array.from({ length: 128 * 2 * 4 }, (_, i) =>
  i % 4 === 3 ? 255 : i % 4 === 0 ? 2 * ((i >> 2) % 128) : 0) };
const high = { width: 4, height: 4, data: new Uint8Array(64).fill(255) };
const hook = {
  name: 'slate', surfaceFrame: true, wgsl: parallax + `
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var h = s;
  if (s.eye.x * s.view.x <= 0.0 || s.geometricNormal.z < 0.99 || abs(s.tangent.x) < 0.99) {
    h.base = vec3f(0.0, 1.0, 0.0);
  }
  return h;
}`,
  textures: ['reliefHeight'], params: { relief: 'vec4f', tile: 'vec4f' } as const,
};

async function main(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  try {
    const queue = await engine.prepareFrameQueue!();
    const a = engine.createCamera(), b = engine.createCamera();
    lookAt(a, -2, 0, 3, 0, 0, 0);
    b.projection = 'orthographic'; b.height = 3; b.near = 0.1; b.far = 20;
    lookAt(b, 2, 0, 3, 0, 0, 0);
    let time = 0;
    async function draw(amount: number | null, missing = false): Promise<Uint8ClampedArray> {
      const content: SceneContent = {
        textures: [
          { name: 'red ramp', usage: 'baseColor', image: ramp, mipmaps: false },
          { name: 'plateau', usage: 'orm', image: high, mipmaps: false },
        ],
        meshes: [panel],
        materials: [{ name: 'slate', baseColorTexture: 0, unlit: true, ...(amount === null ? {} : {
          hook: hook.name, hookParams: { relief: [amount, amount, 0.5, 40], tile: [0.01, 0.01, 0.99, 0.99] },
          hookTextures: missing ? {} : { reliefHeight: 1 },
        }) }],
        statics: [{ mesh: 0, position: [0, 0, 0] }],
      };
      const scene = await engine.createScene(content, { hooks: amount === null ? [] : [hook], mergeStatics: false });
      const views = await engine.prepareViews(scene, [
        { camera: a, rect: { x: 0, y: 0, width: split, height: H } },
        { camera: b, rect: { x: split, y: 0, width: W - split, height: H } },
      ]);
      const frame = (): void => engine.frameViews(scene, views, time += 16);
      const first = queue.trySubmit(frame);
      const second = queue.trySubmit(frame);
      const blocked = queue.trySubmit(frame) === null;
      const pixels = readCanvas(canvas);
      const [one, two] = await Promise.all([first, second]);
      check(`fences ${time}`, blocked && one === 'complete' && two === 'complete' && queue.pending === 0,
        { blocked, one: String(one), two: String(two), pending: queue.pending });
      views.release(); scene.destroy();
      return pixels;
    }
    const base = await draw(null);
    for (const missing of [false, true]) {
      const d = diffImages(base, await draw(missing ? 0.45 : 0, missing), W);
      check(missing ? 'missing height' : 'zero relief', d.pixels === 0, d);
    }
    const shifted = await draw(0.45);
    const red = (p: Uint8ClampedArray, x: number): number => p[(H / 2 * W + x) * 4];
    const left = red(shifted, split / 2) - red(base, split / 2);
    const right = red(shifted, (W + split) / 2) - red(base, (W + split) / 2);
    check('active view, opposite offsets', left < -10 && right > 10, { left, right });
    const { gpuErrors, lateCompiles, targetBytes, bufferBytes } = engine.stats;
    check('clean frames', gpuErrors === 0 && lateCompiles === 0, { gpuErrors, lateCompiles, targetBytes, bufferBytes });
  } finally { engine.destroy(); }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
main().catch((e: unknown) => fail(e instanceof Error ? e.message + '\n' + e.stack : String(e)));
