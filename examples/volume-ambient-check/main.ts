// VolumeDesc.ambient on both backends: a box of haze seen side on, first lit by the environment's ambient light and then
// by a colour of its own. The pixel is compared with the closed form of a homogeneous ray, the colour is changed and
// given back between frames, and another box in the same scene keeps the environment's light.
//   node tools/build.ts && node tools/shot.ts --page examples/volume-ambient-check/index.html [--url-params backend=webgl2]
import { createEngine, type VolumeDesc } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { toSrgbByte } from '../volume-check/reference.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 200, H = 100, EXTINCTION = 0.2, DEPTH = 4, ALBEDO = [0.9, 0.6, 0.3] as const;

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, toneMapper: 'none', autoExposure: false, taa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 30, position: [0, 0, 9], target: [0, 0, 0] });
  const box = (x: number, ambient?: ArrayLike<number>): VolumeDesc => ({
    size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(255), position: [x, 0, 0], halfSize: [1.5, 1.5, DEPTH / 2],
    medium: { scattering: ALBEDO, extinction: EXTINCTION }, ...(ambient === undefined ? {} : { ambient }),
  });
  let now = 0, errors = 0;
  const open = async (left: ArrayLike<number> | undefined) => {
    const scene = await engine.createScene({ meshes: [] }, { volumes: { left: box(-2, left), right: box(2) } });
    scene.clearColor.fill(0);
    const draw = (): Uint8ClampedArray => {
      engine.frame(scene, camera, now += 1000 / 60);
      errors += engine.stats.gpuErrors;
      return readCanvas(canvas);
    };
    draw();
    return { scene, draw };
  };
  /** The centre pixel of the left and of the right box. */
  const at = (pixels: Uint8ClampedArray, x: number): number[] => Array.from(pixels.subarray((H / 2 * W + x) * 4, (H / 2 * W + x) * 4 + 3));
  const left = 50, right = 150;
  /** What a ray through the box gathers from light of colour c from all around: c × albedo × (1 − transmittance). */
  const expected = (c: readonly number[]): number[] => c.map((v, i) => toSrgbByte(v * ALBEDO[i] * (1 - Math.exp(-EXTINCTION * DEPTH))));
  const near = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]) <= 2);
  const seen = (p: number[]): string => p.join(' ');

  const plain = await open(undefined);
  const sky = plain.draw(), lit = at(sky, left);
  check('without ambient both boxes take the environment', lit.some(v => v > 30) && near(lit, at(sky, right)), { left: seen(lit), right: seen(at(sky, right)) });

  const own = [0.5, 0.4, 0.8], dark = [0.05, 0.05, 0.05];
  plain.scene.volumes.left.ambient = own;
  let pixels = plain.draw();
  check('a colour replaces the environment in its box, by the closed form', near(at(pixels, left), expected(own)),
    { measured: seen(at(pixels, left)), expected: seen(expected(own)) });
  check('the other box keeps the environment', near(at(pixels, right), at(sky, right)), { right: seen(at(pixels, right)) });
  plain.scene.volumes.left.ambient = dark;
  pixels = plain.draw();
  check('the colour changes between frames', near(at(pixels, left), expected(dark)), { measured: seen(at(pixels, left)), expected: seen(expected(dark)) });
  plain.scene.volumes.left.ambient = null;
  const back = diffImages(plain.draw(), sky, W);
  check('null gives back the picture without ambient, byte for byte', back.pixels === 0, back);
  plain.scene.destroy();

  const declared = await open(own);
  pixels = declared.draw();
  check('a colour declared on the descriptor is there from the first frame', near(at(pixels, left), expected(own)), { measured: seen(at(pixels, left)) });
  let refused = '';
  try { declared.scene.volumes.left.ambient = [1, -1, 0]; } catch (error) { refused = (error as Error).message; }
  check('a negative colour is refused', /volume ambient/.test(refused), { refused });
  check('no GPU errors', errors === 0, { errors });
  declared.scene.destroy();
  engine.destroy();

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
