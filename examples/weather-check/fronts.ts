// Red is the transmitted wall, green the shadowed sun and blue the moving flash.
import { createAtmosphere, lookAt, type Engine } from '../../src/index.ts';
import { check, harness } from '../lifecycle/harness.ts';
import { toSrgbByte } from '../volume-check/reference.ts';
import { H, W, panel, ppm, type Capture, type Show } from './shared.ts';

function peakBlue(pixels: Uint8ClampedArray): number {
  let peak = 0;
  for (let i = 2; i < pixels.length; i += 4) peak = Math.max(peak, pixels[i]);
  return peak;
}

// Only the flash contributes blue. The centre of its bright core is less sensitive to the sampling
// grid than the first saturated pixel. Coordinates are measured from the top left of the viewport.
function flashCore(pixels: Uint8ClampedArray) {
  const peak = peakBlue(pixels);
  let x = 0, y = 0, count = 0;
  for (let i = 0; i < W * H; i++) {
    if (pixels[4 * i + 2] <= peak / 2) continue;
    x += i % W + 0.5;
    y += Math.floor(i / W) + 0.5;
    count++;
  }
  return { peak, count, x: x / Math.max(1, count), y: y / Math.max(1, count) };
}

// Independent 1,024-step integration. Sample at cloud centre, above the top or in the ground mist.
function reference(t: number, x: number, height: number, near: number): number {
  const end = Math.min(4, near), ds = (end + 4) / 1024;
  const drift = t - 0.25 * t * t, base = 0.1 + 0.05 * t;
  const fog = (-0.5 - height) / 1.75;
  let transmission = 1;
  for (let i = 0; i < 1024; i++) {
    const z = end - (i + 0.5) * ds;
    let clear = 1 - base;
    for (const sign of [-1, 1]) {
      const d = Math.hypot(x - drift - sign * (2 - t), z) / 3;
      const f = Math.max(0, 1 - d * d);
      clear *= 1 - 0.8 * (3 * f ** 2 - 2 * f ** 3);
    }
    const density = height > 1.5 ? 0 : height < -0.5 ? 0.5 * (3 * fog ** 2 - 2 * fog ** 3) : 1 - clear;
    transmission *= Math.exp(-0.4 * density * ds);
  }
  return toSrgbByte(transmission);
}

export async function fronts(engine: Engine, capture: Capture, show: Show): Promise<void> {
  const weather = createAtmosphere({
    position: [0, 0, 0], halfSize: [4, 2.25, 4], size: { width: 48, height: 36, depth: 48 },
    medium: { scattering: [1, 1, 1], extinction: 0.4 }, cloudBase: -0.5, cloudTop: 1.5, fog: 0.5,
    coverage: 0.1, growth: 0.05, wind: [1, 0], acceleration: [-0.5, 0],
    fronts: [
      { center: [-2, 0], radius: 3, velocity: [1, 0], coverage: 0.8 },
      { center: [2, 0], radius: 3, velocity: [-1, 0], coverage: 0.8 },
    ],
    sun: { kind: 'directional', direction: [0, -1, 0], intensity: 5, color: [0, 1, 0], castShadows: true },
    flash: { start: 1, duration: 2, velocity: [1, 0, 0],
      light: { kind: 'point', position: [0, 0.5, 0], intensity: 3, color: [0, 0, 1], range: 0.9 } },
    localLightSteps: 32,
  });
  const receiver = (red: number) => engine.createScene({
    meshes: [panel('receiver', 5, 6)], materials: [{ unlit: true, baseColorFactor: [red, 0, 0, 1] }],
    statics: [{ mesh: 0, position: [0, 0, -5], castShadows: false }], lights: weather.lights,
  }, { volumes: [weather.volume], ambient: { intensity: 0 } });
  const scene = await receiver(1);
  scene.envIntensity = 0;
  const camera = engine.createCamera({ projection: 'orthographic', height: H / ppm, near: 0.1, far: 20 });
  let worst = 0, peak = 0, residual = 0, replay = 0, bytes = 0, visible = 0;
  let saved: Uint8ClampedArray | undefined;
  for (const [t, altitude, z] of [[0, -1.6, 6], [1, 0.5, 6], [2, 0.5, 1.6], [3, 0.5, 6], [4, 2, 6], [2, 0.5, 1.6]]) {
    lookAt(camera, 0, altitude, z, 0, altitude, -5);
    bytes += weather.update(t, scene);
    const frame = capture('fronts', scene, camera);
    for (let px = 30; px < W - 30; px += 10) {
      const expected = reference(t, (px + 0.5 - W / 2) / ppm, altitude - 0.5 / ppm, z - camera.near);
      worst = Math.max(worst, Math.abs(frame[(H / 2 * W + px) * 4] - expected));
    }
    for (let i = 0; i < frame.length; i += 4) {
      visible = Math.max(visible, frame[i + 1]);
      if (t === 2) peak = Math.max(peak, frame[i + 2]);
      else residual = Math.max(residual, frame[i + 2]);
    }
    if (t === 2) {
      if (saved) {
        for (let i = 0; i < frame.length; i++) replay = Math.max(replay, Math.abs(frame[i] - saved[i]));
      } else {
        saved = frame;
        show('fronts and flash', frame);
      }
    }
  }
  check('fronts follow the independent optical depth through fog, cloud and clear sky', worst <= 8 && visible > 40,
    { worst, visible, bytes });
  check('flash ends cleanly and backward seek restores the frame', peak > 80 && residual <= 1 && replay <= 1,
    { peak, residual, replay });
  weather.update(4, scene);
  scene.setLayerIntensity(0, 0);
  const dark = capture('fronts', scene, camera);
  let unlit = 0;
  for (let i = 0; i < dark.length; i += 4) unlit = Math.max(unlit, dark[i + 1], dark[i + 2]);
  const stationary = weather.update(4, scene);
  check('stationary density needs no upload and disabled lights scatter no light', unlit <= 1 && stationary === 0,
    { unlit, stationary });
  scene.setLayerIntensity(0, 1);
  lookAt(camera, 0, 0.5, 6, 0, 0.5, -5);
  // At equal intensities, one second apart, velocity +1 m/s projects to 40 pixels.
  for (const t of [1.5, 2.5]) {
    weather.update(t, scene);
    const core = flashCore(capture('flashMotion', scene, camera));
    const expectedX = W / 2 + (t - 1) * ppm;
    check('moving flash follows its projected position at ' + t + ' s',
      core.peak > 80 && core.count > 4 && Math.abs(core.x - expectedX) <= 3 && Math.abs(core.y - H / 2) <= 3,
      { ...core, expectedX });
  }
  if (engine.caps.taa) {
    // Measure both receivers. The transmitted red gradient can leave blue in the temporal
    // resolve after the light has gone. A black wall isolates the scattering from this effect.
    for (const wall of ['red', 'black']) {
      const target = wall === 'red' ? scene : await receiver(0);
      target.envIntensity = 0;
      const views = await engine.prepareViews(target, [{ camera, temporalScale: 1 }]);
      try {
        let lit = 0;
        const grab = () => peakBlue(capture('flashHistory', target, camera, views));
        for (const t of [1.25, 1.5, 1.75, 2]) {
          weather.update(t, target);
          lit = grab();
        }
        const age = views.temporal(0)!.historyFrames;
        // Keep the density, camera and history. Switch only the light off on the next submission.
        target.setLight(1, { kind: 'point', position: [1, 0.5, 0], intensity: 0, color: [0, 0, 1], range: 0.9 });
        const trail = Array.from({ length: 8 }, grab);
        const retained = views.temporal(0)!.historyFrames;
        harness.stats[wall + 'WallFlash'] = { age, retained, lit, trail };
        check(wall + ' wall keeps the moving flash history across switch-off',
          age === 3 && retained === age + trail.length && lit > 80, { age, retained, lit });
        if (wall === 'black') {
          check('the isolated flash clears blue from the first dark frame', Math.max(...trail) <= 1,
            { first: trail[0], worst: Math.max(...trail) });
        }
        await new Promise(resolve => setTimeout(resolve, 100));
        capture('', target, camera, views);
      } finally {
        views.release();
        if (target !== scene) target.destroy();
      }
    }
  }
  scene.destroy();
}
