// A 5 × 4 orthographic view with a red border, a blue band and a green centre behind a pane.
// Its four facets bend exits outwards by ~26 pixels at 240 × 192. A thin reference pane has the
// absorption of a full ray baked into its tint, so fading the thickness itself fails the edge check.
// Run node tools/gpu-pass.ts --only refraction-check after building.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 240, H = 192, FADE = 1 / 16;
const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const tint = [0.5, 0.75, 0.5];
type Kind = 'edges' | 'behind' | 'flow';
type Pixels = Uint8ClampedArray;

function quad(name: string, inset: number, material: number, normal = 1) {
  const x = (W / 2 - inset) / 48, y = (H / 2 - inset) / 48;
  return buildMesh({ name, material, positions: [-x, -y, 0, x, -y, 0, x, y, 0, -x, y, 0],
    normals: [0, 0, normal, 0, 0, normal, 0, 0, normal, 0, 0, normal], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
}

function facets() {
  const corners = [[-2.6, -2.1, 0], [2.6, -2.1, 0], [2.6, 2.1, 0], [-2.6, 2.1, 0]];
  const inward = [[0, 0.8, 0.6], [-0.8, 0, 0.6], [0, -0.8, 0.6], [0.8, 0, 0.6]];
  return buildMesh({ name: 'four exits', material: 3,
    positions: corners.flatMap((p, i) => [...p, ...corners[(i + 1) % 4], 0, 0, 0]),
    normals: inward.flatMap(n => [...n, ...n, ...n]), indices: Array.from({ length: 12 }, (_, i) => i) });
}

function content(kind: Kind, fade: number, roughness: number, thin: boolean): SceneContent {
  const flow = kind === 'flow', distance = kind === 'behind' ? 6 : 1.5;
  const wall = (rgb: number[]): MaterialDesc => ({ unlit: true, baseColorFactor: [...rgb, 1] });
  const pane: MaterialDesc = {
    name: 'water', ior: 1.5, roughnessFactor: roughness,
    ...(flow ? { normalTexture: 0, animatedUv: ['normal'] as const } : { specular: { factor: 0 } }),
    baseColorFactor: thin ? [...tint, 1] : [1, 1, 1, 1],
    glass: { transmissionFactor: 1, thicknessFactor: thin ? 0 : distance, refractionEdgeFade: fade,
      attenuationDistance: distance, attenuationColor: tint },
  };
  return {
    textures: flow ? [{ name: 'waves', usage: 'normal', colorSpace: 'linear',
      image: { width: 2, height: 1, data: Uint8Array.of(191, 128, 238, 255, 64, 128, 238, 255) } }] : [],
    meshes: [quad('border', -4, 0), quad('band', 16, 1), quad('centre', 52, 2),
      kind === 'edges' ? facets() : quad(kind, -4, 3, flow ? 1 : -1)],
    materials: [wall(flow ? [0, 0, 0] : [1, 0, 0]), wall([0, 0, 1]), wall([0, 1, 0]), pane],
    statics: [{ mesh: 0, position: [0, 0, -1.2] }, { mesh: 1, position: [0, 0, -1.1] },
      { mesh: 2, position: [0, 0, -1] }, { mesh: 3, position: [0, 0, 0] }],
    lights: flow ? [{ kind: 'directional', direction: [-Math.sqrt(0.75), 0, -0.5], color: [1, 0, 0], intensity: 1 }] : [],
  };
}

function edges(label: string, clamped: Pixels, faded: Pixels, thin: Pixels): void {
  for (const [side, at] of [
    ['left', (d: number) => W * (H / 2) + d], ['right', (d: number) => W * (H / 2) + W - 1 - d],
    ['top', (d: number) => W * d + W / 2], ['bottom', (d: number) => W * (H - 1 - d) + W / 2],
  ] as const) {
    // At 20 px the exit has missed the viewport. At 31 px it is in the red band partway through the fade.
    // At 67 px it is over blue while the unrefracted sample is green.
    const edge = 4 * at(20), transition = 4 * at(31), centre = 4 * at(67);
    const delta = (a: Pixels, b: Pixels, i: number): number =>
      Math.max(...[0, 1, 2].map(k => Math.abs(a[i + k] - b[i + k])));
    const off = delta(faded, thin, edge), mid = delta(clamped, faded, centre);
    const stripe = clamped[edge] - faded[edge], bend = clamped[centre + 2] - thin[centre + 2];
    const blend = faded[transition] - thin[transition], remaining = clamped[transition] - faded[transition];
    check(label + ' ' + side, off <= 2 && mid === 0 && stripe > 60 && bend > 60 && blend > 15 && remaining > 15,
      { off, mid, stripe, bend, blend, remaining });
  }
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  const knobs = engine.knobs as { opaqueColor: 'exact' | 'previous' }, saved = knobs.opaqueColor;
  try {
    harness.stats.backend = engine.backend;
    harness.stats.checks = checks;
    check('backend', engine.backend === backend, { backend: engine.backend });
    const cam = engine.createCamera({ projection: 'orthographic', height: 4, position: [0, 0, 3], target: [0, 0, 0] });
    let time = 0, late = 0, errors = 0;
    async function scene(kind: Kind, fade: number, rough = 0, thin = false): Promise<Scene> {
      const result = await engine.createScene(content(kind, fade, rough, thin), { mergeStatics: false });
      result.envIntensity = 0;
      return result;
    }
    function draw(s: Scene): Pixels {
      engine.cut();
      for (let i = 0; i < (engine.post.taa ? 4 : 2); i++) {
        engine.frame(s, cam, time += 17);
        late += engine.stats.lateCompiles; errors += engine.stats.gpuErrors;
      }
      return readCanvas(canvas);
    }
    engine.post.dither = 0;
    engine.post.toneMapper = 'none';
    engine.post.taa = true; // preload the jittered path during scene creation
    for (const rough of [0, 0.18]) {
      const old = await scene('edges', 0, rough), water = await scene('edges', FADE, rough), thin = await scene('edges', 0, rough, true);
      engine.post.taa = false;
      engine.post.renderScale = 1;
      edges('full ' + rough, draw(old), draw(water), draw(thin));
      engine.post.renderScale = 0.75;
      const a = draw(old), b = draw(water), c = draw(thin);
      edges('scaled ' + rough, a, b, c);
      const { renderWidth, renderHeight, opaqueColor } = engine.stats;
      check('active rectangle ' + rough, renderWidth === W * 0.75 && renderHeight === H * 0.75 && opaqueColor === 1,
        { renderWidth, renderHeight, opaqueColor });
      engine.resize(W + 28, H + 36, 1);
      const rect = { x: 13, y: 17, width: W, height: H };
      const views = await engine.prepareViews(water, [{ camera: cam, rect }]);
      engine.frameViews(water, views, time += 17);
      const image = readCanvas(canvas), part = new Uint8ClampedArray(b.length);
      for (let row = 0; row < H; row++) {
        const first = 4 * ((rect.y + row) * canvas.width + rect.x);
        part.set(image.subarray(first, first + W * 4), row * W * 4);
      }
      const sub = diffImages(b, part, W);
      check('offset view ' + rough, sub.pixels === 0, sub);
      views.release();
      engine.resize(W, H, 1);
      engine.post.renderScale = 1;
      engine.post.taa = true;
      edges('jitter ' + rough, draw(old), draw(water), draw(thin));
      const { historyFrames, jitterX, jitterY } = engine.stats.taa;
      check('jitter active ' + rough, historyFrames === 3 && (jitterX !== 0 || jitterY !== 0), { historyFrames, jitterX, jitterY });
      old.destroy(); water.destroy(); thin.destroy();
    }
    engine.post.taa = false;
    // A front-facing pane with an inverted normal refracts towards the eye for 6 units from 3 units away.
    cam.projection = 'perspective';
    const behind = await scene('behind', FADE), flat = await scene('behind', 0, 0, true);
    const neg = diffImages(draw(behind), draw(flat), W, 2);
    check('exit behind camera', neg.pixels === 0, neg);
    behind.destroy(); flat.destroy();
    // Only the directional highlight can contribute red. Blue comes only from the transmitted backdrop.
    cam.projection = 'orthographic';
    const waves = await scene('flow', FADE, 0.18);
    const still = draw(waves);
    waves.setTextureTransform(3, 'normal', 0.5, 0, 0, 1, 1);
    const moved = draw(waves);
    let highlight = 0, refraction = 0;
    for (let i = 0; i < moved.length; i += 4) {
      if (Math.abs(still[i] - moved[i]) > 50) highlight++;
      if (Math.abs(still[i + 2] - moved[i + 2]) > 50) refraction++;
    }
    waves.setTextureTransform(3, 'normal', 0, 0, 0, 1, 1);
    const reset = diffImages(draw(waves), still, W);
    check('normal flow', highlight > 100 && refraction > 100 && reset.pixels === 0, { highlight, refraction, reset: reset.pixels });
    waves.destroy();
    // Quality knobs are shared across engines. Exercise the blended fallback last, restoring it in finally.
    knobs.opaqueColor = 'previous';
    const old = await scene('edges', 0), water = await scene('edges', FADE);
    const fallback = diffImages(draw(old), draw(water), W);
    check('blended fallback', !engine.stats.opaqueColor && fallback.pixels === 0, { split: engine.stats.opaqueColor, ...fallback });
    old.destroy(); water.destroy();
    check('no late compiles or GPU errors', late === 0 && errors === 0, { late, errors });
  } finally {
    knobs.opaqueColor = saved;
    engine.destroy();
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String(e?.stack ?? e)));
