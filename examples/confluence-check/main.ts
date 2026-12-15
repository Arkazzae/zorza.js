// A small integrated renderer check. Camera A sees two colour-coded skies through a cut.
// Camera B sees its texture on the wall over a displaced riverbed.
import { createAtmosphere, createEngine, createWaterScreen, lookAt, updateCamera } from '../../src/index.ts';
import type { AtmosphereOptions } from '../../src/render/atmosphere.ts';
import { buildMesh, createTessellationController } from '../../src/asset/geometry.ts';
import { createDynamicDiffuseGi } from '../../src/gi/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { bytes, plane } from '../flight-check/shared.ts';
import { GpuObjects } from './gpu-objects.ts';
import { record, reflectionColour } from './sequence.ts';

const params = new URLSearchParams(location.search);
const sequence = params.get('sequence');
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 320, height = 180, portal = 1, main = 2, hidden = 4;

// The capture tool records the first canvas. Keep both sides of the cut after releasing the renderer.
const sheet = document.createElement('canvas'), gap = 12, caption = 28;
sheet.width = 3 * width + 2 * gap;
sheet.height = 2 * (height + caption) + gap;
document.body.append(sheet);
const context = sheet.getContext('2d')!;
context.fillStyle = '#14171b';
context.fillRect(0, 0, sheet.width, sheet.height);
context.fillStyle = '#e6eaee';
context.font = '14px system-ui';
let index = 0;
function show(name: string, pixels: Uint8ClampedArray): void {
  const x = (index % 3) * (width + gap), y = Math.floor(index / 3) * (height + caption + gap);
  context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), x, y);
  context.fillText(name, x, y + height + 19);
  index++;
}

async function run() {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const census = new GpuObjects();
  if (backend === 'webgl2') census.watchCanvas(canvas);
  else census.watchWebGpu();
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend }).catch(error => {
    census.restore();
    throw error;
  });
  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.directOutput = false;
  engine.post.dither = 0;
  const camera = engine.createCamera({ projection: 'orthographic', height: 4.5, near: 0.1, far: 20 });
  const other = engine.createCamera({ projection: 'orthographic', height: 2.4, near: 0.1, far: 20 });
  lookAt(camera, 0, 2.6, 5, 0, 0, 0.5);
  lookAt(other, 0, 1, 4, 0, 1, 0);
  updateCamera(camera, width / height);
  const terrain = createTessellationController({
    name: 'bed', material: 1, positions: [-4, -0.1, -1, 4, -1.2, -1, 4, -1.2, 8, -4, -0.1, 8],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
  }, { levels: 5, maxTriangles: 1024, prepare: mesh => mesh,
    displacement: { width: 8, height: 8, scale: sequence === 'bed' ? 0 : 0.25, data: Uint8Array.from({ length: 64 }, (_, i) => (71 * i + i * i) % 256) } });
  try {
    const projection = { width, height, clipFromLocal: camera.viewProj, maxEdgePixels: 27 };
    await terrain.update(projection);
    const bed = terrain.current!;
    const reused = !await terrain.update(projection);
    check('projected riverbed is reused', reused && terrain.triangles > 2 && terrain.triangles <= 1024,
      { triangles: terrain.triangles, reused });
    // At texel centres no interpolation is needed. The original plane falls by 1.1 along
    // its eight-unit width, so only the vertical component of the unit normal moves y.
    const uv = bed.uvs!, normalY = 8 / Math.hypot(8, 1.1);
    let samples = 0, worst = 0;
    for (let i = 0; i < uv.length / 2; i++) {
      const u = uv[2 * i], x = 8 * u - 0.5, y = 8 * uv[2 * i + 1] - 0.5;
      if (!Number.isInteger(x) || !Number.isInteger(y)) continue;
      const texel = 8 * y + x;
      const value = (texel * (texel + 71) % 256) / 255;
      const offset = sequence === 'bed' ? 0 : (value - 0.5) * 0.25 * normalY;
      worst = Math.max(worst, Math.abs(bed.positions[3 * i + 1] - (-0.1 - 1.1 * u + offset)));
      samples++;
    }
    check('riverbed heights match the displacement map at texel centres', samples > 32 && worst < 1e-5, { samples, worst });
    const weatherOptions: AtmosphereOptions = {
      position: [0, 1, 0], halfSize: [4, 2, 3], size: { width: 24, height: 16, depth: 24 },
      medium: { scattering: [1, 1, 1], extinction: 0.38 }, cloudBase: 0.3, cloudTop: 2.5,
      coverage: 0.03, growth: 0.07, fog: 0.1, wind: [0.2, 0], detailSize: 1.5,
      fronts: sequence === 'fronts' ? [] : [{ center: [-4, 0], radius: 3, velocity: [2, 0], coverage: 0.95 },
        { center: [4, 0], radius: 3, velocity: [-2, 0], coverage: 0.95 }],
      sun: { kind: 'directional', direction: [0, -1, -0.4], intensity: 1.5, castShadows: true },
      flash: { start: 1, duration: 2, light: { kind: 'point', position: [sequence === null ? 0 : -2, 1, 0], intensity: sequence === 'flash' ? 0 : 8, range: 2 } },
      localLightSteps: 16,
    };
    const weather = createAtmosphere(weatherOptions);
    const gi = createDynamicDiffuseGi({
      bounds: { min: [-4, -0.9, -1.1], max: [4, 2.4, 3] }, size: [8, 4, 3], maxRayDistance: 6, raysPerProbe: 48,
      meshes: [{ ...bed, albedo: [0.8, 0.8, 0.8] }],
      lights: [{ kind: 'point', position: [-2, 1, 1], color: [1, 0.2, 0.03], intensity: 22, range: 5 }],
    });
    const scene = await engine.createScene({
      textures: [{ usage: 'baseColor', target: { width: 160, height: 96 } }],
      meshes: [plane('wall', 4, 3), buildMesh(bed), plane('portal', 1, 0.6, 2), plane('amber', 3, 2, 3), plane('blue', 3, 2, 4)],
      materials: [
        { metallicFactor: 0, baseColorFactor: [0.56, 0.61, 0.63, 1] }, { metallicFactor: 0, baseColorFactor: [0.52, 0.4, 0.3, 1] },
        { unlit: true, baseColorTexture: 0 }, { unlit: true, baseColorFactor: [1, 0.28, 0.025, 1] },
        { unlit: true, baseColorFactor: [0.015, 0.24, 1, 1] },
      ],
      statics: [{ mesh: 0, position: [0, 0, -1], visibility: main }, { mesh: 1, visibility: main },
        { mesh: 2, position: [0, 0.86, -0.94], visibility: sequence === 'portal' ? hidden : main, castShadows: false },
        { mesh: 3, position: [0, 1, -1], visibility: portal, castShadows: false },
        { mesh: 4, position: [8, 1, -1], visibility: portal, castShadows: false }],
      lights: weather.lights,
    }, { mergeStatics: false, volumes: [weather.volume], irradianceGrid: gi.bake(),
      ...await createWaterScreen({ bounds: [-4, -1, 4, 8], slope: 0, foam: 0, reflectance: 0.42 }) });
    scene.envIntensity = 0;
    const views = await engine.prepareViews(scene, [
      { camera: other, mask: portal, destination: 0, temporalScale: 0.75 }, { camera, mask: main, temporalScale: 1 },
    ]);
    let now = 0, errors = 0, late = 0;
    const metrics: object[] = [];
    function frame(label: string, reset = false) {
      if (reset) { views.cut(0); views.cut(1); }
      engine.frameViews(scene, views, now += 1000 / 60);
      const s = engine.stats;
      errors += s.gpuErrors; late += s.lateCompiles;
      metrics.push({ label, portal: { ...views.temporal(0) }, canvas: { ...views.temporal(1) },
        cpu: { ...s.cpuMs }, targetBytes: s.targetBytes, uploads: s.uploadBytes });
      return readCanvas(canvas);
    }
    const upload = { firstProbe: 0, probeCount: 0, visibility: gi.grid.visibility, irradiance: gi.grid.irradiance, offsets: gi.grid.offsets };
    if (sequence !== null) {
      if (sequence === 'water') scene.setScreenParam('shore', 20, 20, 30, 30);
      if (sequence === 'gi') scene.updateIrradianceGrid({ irradiance: new Float32Array(gi.grid.irradiance.length), visibility: gi.grid.visibility });
      harness.stats.sequence = record(sequence, step => {
        const { cameraX: x, portalX: sky, seconds } = step;
        lookAt(camera, x, 2.6, 5, x, 0, 0.5);
        lookAt(other, sky, 1, 4, sky, 1, 0);
        if (step.frame === 0) views.cut(0);
        weather.update(seconds, scene);
        const pixels = frame('motion ' + step.frame);
        return { pixels, portalAge: views.temporal(0)!.historyFrames, canvasAge: views.temporal(1)!.historyFrames };
      }, show);
    } else {
      frame('warm');
      scene.setScreenParam('shore', 20, 20, 30, 30);
      scene.updateIrradianceGrid({ irradiance: new Float32Array(gi.grid.irradiance.length), visibility: gi.grid.visibility });
      const base = frame('dry, direct only', true);
      scene.updateIrradianceGrid({ irradiance: gi.grid.irradiance, visibility: gi.grid.visibility });
      const lit = frame('dry with bounce', true);
      // Volume jitter advances even on a cut. A repeat must contribute zero pixels to the
      // same eight-step difference masks used below for the GI and water measurements.
      const dryRepeat = diffImages(lit, frame('dry repeat', true), width, 8);
      scene.setScreenParam('shore', -4, -1, 4, 8);
      const wet = frame('river and bounce', true);
      const wetRepeat = diffImages(wet, frame('river repeat', true), width, 8);
      check('neither a dry nor a river repeat counts as a changed pixel', dryRepeat.pixels === 0 && wetRepeat.pixels === 0,
        { dry: dryRepeat.maxDiff, wet: wetRepeat.maxDiff });
      const bounce = diffImages(base, lit, width, 8).pixels, water = diffImages(lit, wet, width, 8).pixels;
      check('GI and water each change the image', bounce > 300 && water > 4000, { bounce, water });
      show('Direct light', base);
      show('Indirect light', lit);
      show('Water', wet);

      gi.setLight(0, { kind: 'point', position: [2, 1, 1], color: [0.1, 0.35, 1], intensity: 26, range: 5 });
      const pending = gi.pendingProbes;
      let solved = 0;
      while (gi.pendingProbes) {
        const step = gi.update(24);
        solved += step.count;
        for (let i = 0; i < step.rangeCount; i++) {
          upload.firstProbe = step.starts[i]; upload.probeCount = step.counts[i];
          scene.updateIrradianceGrid(upload);
        }
        frame('relight');
      }
      const moved = frame('cool bounce', true);
      const relit = diffImages(wet, moved, width, 8).pixels;
      check('ranged GI writes move the indirect light', pending > 0 && solved === pending && relit > 300, { pending, solved, relit });
      const initial = weather.update(0, scene);
      const uploaded = weather.update(2, scene);
      const storm = frame('collision', true);
      show('Fronts meet', storm);
      // Match the camera, growth and wind at the same weather time. Use neither temporal jitter nor animated water in
      // these comparisons, so disabling a feature can only change its own contribution.
      scene.setScreenParam('shore', 20, 20, 30, 30);
      const referenceViews = await engine.prepareViews(scene, [
        { camera: other, mask: portal, destination: 0 }, { camera, mask: main },
      ]);
      const weatherFrame = (): Uint8ClampedArray => {
        engine.frameViews(scene, referenceViews, now += 1000 / 60);
        errors += engine.stats.gpuErrors;
        late += engine.stats.lateCompiles;
        return readCanvas(canvas);
      };
      let dryAmber = 0, dryBlue = 0;
      try {
        const active = weatherFrame();
        const noise = diffImages(active, weatherFrame(), width).maxDiff;
        check('unchanged weather renders the same image without temporal jitter', noise <= 1, { noise });
        const withoutFronts = createAtmosphere({ ...weatherOptions, fronts: [] });
        withoutFronts.update(2, scene);
        const fronts = diffImages(active, weatherFrame(), width, 8).pixels;
        scene.writeVolume(0, weather.volume.density);
        scene.setLight(1, { ...weatherOptions.flash!.light, intensity: 0 });
        const flash = diffImages(active, weatherFrame(), width, 8).pixels;
        const field = weather.volume.density.byteLength;
        check('fronts change the canvas independently of growth and wind', initial === field && uploaded === field && fronts > 500,
          { initial, uploaded, fronts });
        check('flash lights the canvas with the same density field', flash > 100, { flash });
        weather.update(0, scene);
        dryAmber = reflectionColour(weatherFrame(), 0);
        lookAt(other, 8, 1, 4, 8, 1, 0);
        dryBlue = reflectionColour(weatherFrame(), 0);
        lookAt(other, 0, 1, 4, 0, 1, 0);
      } finally { referenceViews.release(); }
      scene.setScreenParam('shore', -4, -1, 4, 8);
      weather.update(0, scene);
      frame('before cut', true);
      frame('accumulate');
      const before = frame('amber');
      const age = views.temporal(0)!.historyFrames, canvasAge = views.temporal(1)!.historyFrames;
      lookAt(other, 8, 1, 4, 8, 1, 0);
      views.cut(0);
      const after = frame('blue');
      const wetAmber = reflectionColour(before, 0), wetBlue = reflectionColour(after, 0);
      check('the portal colour switch reaches the river but not the dry bed',
        Math.abs(dryAmber - dryBlue) <= 1 && wetAmber - wetBlue > 32, { dryAmber, dryBlue, wetAmber, wetBlue });
      const target = views.temporal(0)!, output = views.temporal(1)!;
      const p = (30 * width + 160) * 4;
      check('portal cut resets only its history and switches the visible sky',
        target.renderWidth === 120 && target.renderHeight === 72 && age > 0 && target.historyFrames === 0
        && output.historyFrames === canvasAge + 1 && before[p] > before[p + 2] + 60 && after[p + 2] > after[p] + 60,
        { age, reset: target.historyFrames, canvasAge, retained: output.historyFrames,
          width: target.renderWidth, height: target.renderHeight, amber: before[p] - before[p + 2], blue: after[p + 2] - after[p] });
      show('Before cut', before);
      show('After cut', after);
    }
    harness.stats.frames = metrics;
    // Validation errors from submissions can arrive after the frame that caused them.
    await new Promise(resolve => setTimeout(resolve, 100));
    frame('validation drain');
    views.release();
    const beforeScene = census.snapshot(), sceneBytes = bytes(engine);
    scene.destroy();
    const afterScene = census.snapshot();
    harness.stats.sceneObjects = { before: beforeScene, after: afterScene };
    const released = Object.entries(beforeScene).reduce((n, [kind, count]) => n + count.live - afterScene[kind].live, 0);
    check('scene destruction releases GPU objects', scene.destroyed && released > 0 && bytes(engine) < sceneBytes,
      { released, sceneBytes, bytesAfter: bytes(engine) });
    check('requested backend and pipelines', engine.backend === backend && errors === 0 && late === 0, { errors, late, backend });
  } finally {
    terrain.destroy();
    engine.destroy();
    const final = census.snapshot();
    census.restore();
    const live = Object.values(final).reduce((n, count) => n + count.live, 0);
    harness.stats.engineObjects = final;
    check('renderer and terrain released', engine.destroyed && bytes(engine) === 0 && live === 0 && !terrain.current,
      { bytes: bytes(engine), live, programs: final.Program?.live ?? 0, framebuffers: final.Framebuffer?.live ?? 0 });
  }
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
run().catch(e => fail(String(e?.stack ?? e)));
