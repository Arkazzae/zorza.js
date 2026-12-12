import { buildMesh, createEngine, lookAt } from '../../src/engine.ts';
import { fail, harness } from '../lifecycle/harness.ts';
import { albedo, elevation, ridge, terrainContent } from '../terrain-check/ridge.ts';
import { transport } from './clock.ts';
import { soundtrack } from './soundtrack.ts';
import { duration, fps, frameCount, frameTime, viewAt } from './timeline.ts';

const params = new URLSearchParams(location.search);
const verify = params.has('verify'), capture = params.has('capture');
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

async function main() {
  const canvas = document.querySelector('canvas')!;
  if (verify) { canvas.width = 256; canvas.height = 144; }
  const engine = await createEngine(canvas, { backend, tier: 'medium', onError: fail });
  const drops = 144;
  const streak = buildMesh({ name: 'rain', material: 4, positions: [-0.008, 0, 0, 0.008, 0, 0, 0.06, 0.25, 0], indices: [0, 1, 2] });
  const base = terrainContent([buildMesh(ridge(elevation())), streak], albedo(), true, false);
  const scene = await engine.createScene({ ...base,
    materials: [...base.materials!, { name: 'rain', unlit: true, baseColorFactor: [0.5, 0.7, 0.78, 0.46],
      alphaMode: 'blend', doubleSided: true }] }, { dynamicCapacity: drops + 1 });
  scene.spawn(0);
  const rain = Array.from({ length: drops }, () => scene.spawn(1));
  const camera = engine.createCamera({ fovY: 0.71, near: 0.1 });
  const eased = params.get('ease') !== '0';
  // Scene state depends on show time alone. The engine's submission clock may keep advancing across a seek.
  function draw(seconds: number, now: number) {
    const v = viewAt(seconds, eased);
    lookAt(camera, v.x, v.y, v.z, v.targetX, 1.65, -3);
    const sky = 1 - 0.62 * v.rain + v.flash;
    scene.clearColor.set([0.24 * sky, 0.36 * sky, 0.48 * sky]);
    scene.setLight(0, { kind: 'directional', direction: [0.75, -0.65, -0.4], intensity: 3.2 * sky });
    for (let i = 0; i < drops; i++) {
      const shown = i < v.rain * drops;
      scene.setVisible(rain[i], shown);
      if (shown) {
        const y = 8 - (i * 3.853 + seconds * 11) % 8;
        scene.setPosition(rain[i], (i * 7.131 % 13) - 6.5 + y * 0.16, y, (i * 2.393 % 10) - 3);
      }
    }
    engine.frame(scene, camera, now);
    harness.frame++;
  }
  harness.stats = { backend, frameCount };
  if (verify) {
    await (await import('./verify.ts')).verifyCapture(canvas, draw);
    const tick = () => { harness.frame++; requestAnimationFrame(tick); };
    tick();
    return;
  }
  if (capture) {
    let submission = 0;
    const renderFrame = (index: number) => draw(frameTime(index), submission++ * 1000 / fps);
    Object.assign(globalThis, { renderFrame });
    renderFrame(0);
    harness.ready = true;
    return;
  }

  const media = new Audio();
  const notice = document.querySelector<HTMLElement>('#notice')!;
  const clock = transport(media, () => performance.now(), () => { notice.textContent = 'Sound unavailable. Enable sound to retry.'; });
  const seek = document.querySelector<HTMLInputElement>('#seek')!;
  const gain = document.querySelector<HTMLInputElement>('#gain')!;
  const pause = document.querySelector<HTMLButtonElement>('#pause')!;
  const mute = document.querySelector<HTMLButtonElement>('#mute')!;
  const time = document.querySelector('output')!;
  let url = '';
  function toggle() {
    // Defer PCM generation and playback to the first user gesture.
    if (!url) {
      url = URL.createObjectURL(new Blob([soundtrack()], { type: 'audio/wav' }));
      media.src = url;
    }
    notice.textContent = '';
    clock.mute(!clock.muted);
  }
  pause.onclick = () => clock.pause(!clock.paused);
  mute.onclick = toggle;
  seek.oninput = () => clock.seek(seek.valueAsNumber);
  gain.oninput = () => clock.gainTo(gain.valueAsNumber);
  document.addEventListener('keydown', e => {
    if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.code === 'KeyM') toggle();
    if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); clock.pause(!clock.paused); }
  });
  document.addEventListener('visibilitychange', () => clock.hide(document.hidden));
  clock.hide(document.hidden);
  document.querySelector('section')!.hidden = false;
  let drawn = -1;
  function animate(now: number) {
    const t = clock.position();
    seek.valueAsNumber = t;
    time.value = t.toFixed(1) + ' / ' + duration + ' s';
    pause.textContent = clock.paused ? 'Play' : 'Pause';
    mute.textContent = clock.muted ? 'Enable sound' : 'Mute';
    if (drawn !== t) { draw(t, now); drawn = t; }
    harness.ready = true;
    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);
  window.addEventListener('pagehide', e => {
    if (e.persisted) return;
    clock.destroy();
    if (url) URL.revokeObjectURL(url);
    engine.destroy();
  });
}

main().catch(e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
