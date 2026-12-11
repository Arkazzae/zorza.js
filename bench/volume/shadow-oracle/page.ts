import { createEngine } from '../../../src/engine.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { extend } from '../extensions.ts';
import { backdrop, makeField } from '../field.ts';
import { SHADOW_FOV } from '../shadow-quality.ts';
import { prepareShadowOracle } from './oracle.ts';

function linear(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

async function main(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const canvas = document.querySelector('canvas')!;
  const { width, height } = canvas;
  const engine = await createEngine(canvas, { tier: 'ultra', backend, fixedDt: 1 / 60, transparent: true, timestamps: false });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 9], target: [0, 0, 0], projection: 'perspective',
    fovY: SHADOW_FOV, near: 0.1, far: 30 });
  const field = makeField('cloud'), stage = backdrop('cloud');
  const { content, volume } = extend(stage, field, 'shadows', 'volume');
  const oracle = prepareShadowOracle(content, volume!);

  async function render(shadows: boolean): Promise<Uint8ClampedArray> {
    const scene = await engine.createScene(content, { volumes: [{ ...volume!, receiveShadows: shadows }], lightCulling: 'flat' });
    scene.clearColor.fill(0);
    scene.envIntensity = 0;
    engine.frame(scene, camera, 0);
    const pixels = readCanvas(canvas);
    scene.destroy();
    return pixels;
  }
  const shadowed = await render(true), unshadowed = await render(false);
  let count = 0, squared = 0, convergence = 0, strong = 0, detected = 0, outside = 0, outsidePeak = 0;
  let expectedSum = 0, measuredSum = 0;
  for (let y = 8; y < height; y += 12) for (let x = 8; x < width; x += 12) {
    const fine = oracle(x, y, width, height, 192, 48);
    const i = (y * width + x) * 4;
    if (fine.support !== 'mist') {
      outside++;
      for (let c = 0; c < 3; c++) outsidePeak = Math.max(outsidePeak, Math.abs(unshadowed[i + c] - shadowed[i + c]));
      continue;
    }
    const coarse = oracle(x, y, width, height, 96, 24);
    const actual = linear(unshadowed[i]) - linear(shadowed[i]);
    count++;
    convergence += (fine.deficit - coarse.deficit) ** 2;
    squared += (actual - fine.deficit) ** 2;
    if (fine.deficit >= 0.02) {
      strong++;
      if (actual >= 0.007) detected++;
      expectedSum += fine.deficit;
      measuredSum += actual;
    }
  }
  const convergenceRms = Math.sqrt(convergence / count), deficitRms = Math.sqrt(squared / count);
  check('requested backend runs on hardware', engine.backend === backend && !engine.caps.isFallbackAdapter,
    { backend, fallback: engine.caps.isFallbackAdapter, renderer: engine.caps.architecture });
  check('independent midpoint integral converges', count >= 200 && convergenceRms <= 0.003, { count, convergenceRms });
  check('shadow transports lose light where the geometric oracle predicts it',
    strong >= 20 && detected / strong >= 0.8 && deficitRms <= 0.035,
    { strong, detected, deficitRms, expectedMean: expectedSum / strong, measuredMean: measuredSum / strong });
  check('rays outside or fully in front of mist show no shadow effect',
    outside >= 100 && outsidePeak <= 2, { outside, outsidePeak });
  check('no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void main().catch(problem => fail(problem instanceof Error ? problem.message : String(problem)));
