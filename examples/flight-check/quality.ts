// Quality changes stay outside the engine. A candidate owns its device until it has shaded the
// requested instant. Keep the player, accessibility controls and overlay state with the application.
import { createEngine, type Engine } from '../../src/engine.ts';
import { parallax } from '../parallax-check/parallax.ts';
import { check, harness } from '../lifecycle/harness.ts';
import { backend, bytes, destroy, height, plane, progress } from './shared.ts';

const profiles = {
  Ultra: { tier: 'ultra', width: 1920 }, High: { tier: 'high', width: 1280 },
  Performance: { tier: 'medium', width: 960 }, '4K': { tier: 'ultra', width: 3840 },
} as const;
type Quality = keyof typeof profiles;
type Mode = 'clone' | 'staged';
const relief = {
  name: 'qualityHeight', surfaceFrame: true, receiveIrradianceGrid: true, wgsl: parallax,
  params: { relief: 'vec4f', tile: 'vec4f' } as const, textures: ['reliefHeight'],
};
const overlay = {
  name: 'playhead', params: { status: 'vec4f' } as const,
  wgsl: `fn display(c: ScreenHookIn, color: vec3f) -> vec3f {
  if (c.uv.y < 0.1 && c.params.status.w > 0.0) { return c.params.status.xyz; }
  return color;
}`,
};
const cliff = plane('cliff', 3, 1.5);
const ridge = new Uint8Array(4 * 4 * 4).fill(230);
const gi = { size: [2, 2, 2], bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, irradiance: new Float32Array(144).fill(0.36) } as const;

// A deterministic external transport. No audio device is opened or playback scheduled by the renderer.
const player = { seconds: 14, paused: false, sound: true, gain: 0.36, gi: true, parallax: true, clusterLod: false, labels: true, focus: 3.2 };
const hud = () => [player.seconds / 30, player.sound ? player.gain : 0, player.clusterLod ? 0.7 : 0.2, Number(player.labels)];
const changes: Record<string, unknown>[] = [];
const reports: string[] = [];
let resets = 0, decodes = 0, releases = 0;
const probe = new OffscreenCanvas(8, 24).getContext('2d', { willReadFrequently: true })!;

async function close(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const ctx = backend === 'webgpu' ? canvas.getContext('webgpu') as { getConfiguration?(): { device: GPUDevice } | null } | null : null;
  const device = ctx?.getConfiguration?.()?.device;
  destroy(engine, canvas);
  if (device) {
    if (ctx?.getConfiguration?.() || (await device.lost).reason !== 'destroyed') throw new Error('Retained GPU device');
    resets++;
  } else if (backend === 'webgl2') {
    // The engine listener prevents the default action during its lifetime.
    if (!canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))) throw new Error('Listener retained');
    resets++;
  }
  releases++;
}

async function prepare(q: Quality, input: Blob | ImageBitmap, source?: HTMLCanvasElement, abort?: AbortController) {
  const profile = profiles[q], start = performance.now();
  const canvas = source ? source.cloneNode(false) as HTMLCanvasElement : document.createElement('canvas');
  canvas.width = profile.width; canvas.height = height(profile.width);
  progress(q + ' · preparing renderer');
  const engine = await createEngine(canvas, { backend, tier: profile.tier, onError: error => reports.push(error) });
  const ready = performance.now();
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    engine.post.focusDistance = player.focus;
    const image = input instanceof Blob ? await createImageBitmap(input) : input;
    if (input instanceof Blob) decodes++;
    progress(q + ' · preparing scene');
    const scene = await engine.createScene({
      textures: [{ usage: 'color', image }, { usage: 'orm', image: { width: 4, height: 4, data: ridge } }],
      meshes: [cliff], materials: [{ name: 'slate', colorTexture: 0, roughness: 0.8, hook: relief.name,
        hookParams: { relief: [player.parallax ? 0.025 : 0, 0, 0.5, 40], tile: [0, 0, 0, 0] }, hookTextures: { reliefHeight: 1 } }],
      statics: [{ mesh: 0 }], lights: [{ kind: 'directional', direction: [0, 0, -1], intensity: 1.6 }],
    }, { hooks: [relief], irradianceGrid: player.gi ? gi : undefined, screen: overlay })
      .finally(() => { if (input instanceof Blob) image.close(); });
    const sceneReady = performance.now();
    // Deterministic cancellation point between upload and presentation.
    abort?.abort();
    abort?.signal.throwIfAborted();
    const camera = engine.createCamera({ position: [player.seconds / 50, 0, 3], target: [0, 0, 0] });
    const draw = (profileName: Quality) => {
      const { width, tier } = profiles[profileName];
      const [r, g, b, a] = hud();
      scene.screen!.params.status = [r, g, b, a];
      engine.frame(scene, camera, player.seconds * 1000);
      probe.drawImage(canvas, 0, 0, 8, 24);
      const data = probe.getImageData(4, 0, 1, 13).data;
      const colour = data[49];
      const banner = Math.max(...[r, g, b].map((value, i) => Math.abs(data[i] - Math.round(value * 255))));
      const s = engine.stats;
      if (s.gpuErrors || s.lateCompiles || colour < 70 || banner > 2 || engine.backend !== backend || s.tier !== tier
        || s.width !== width || s.height !== height(width) || engine.post.focusDistance !== player.focus
        || Boolean(scene.irradianceGridCaps?.supported) !== player.gi) {
        throw new Error('First frame mismatch ' + JSON.stringify({ profileName, w: s.width, h: s.height, colour, banner,
          errors: s.gpuErrors, late: s.lateCompiles, gi: scene.irradianceGridCaps }));
      }
      return colour;
    };
    return { canvas, engine, draw, engineMs: ready - start, sceneMs: sceneReady - ready };
  } catch (e) { await close(engine, canvas); throw e; }
}

async function exercise(mode: Mode, input: Blob | ImageBitmap): Promise<void> {
  let active = await prepare('Ultra', input);
  document.body.append(active.canvas);
  try {
    const initial = active.draw('Ultra'), resident = bytes(active.engine);
    // Force the direct consumer to keep decoded content alive independently of a scene.
    const abort = new AbortController();
    try {
      const unexpected = await prepare('High', input, active.canvas, abort);
      await close(unexpected.engine, unexpected.canvas);
      throw new Error('Cancellation failed');
    } catch (e) { if (e !== abort.signal.reason) throw e; }
    check(mode + ' cancellation', active.draw('Ultra') === initial && bytes(active.engine) === resident, { resident });
    for (const paused of [false, true]) {
      player.paused = paused;
      player.clusterLod = paused;
      for (const q of ['High', 'Performance', '4K', 'Ultra'] as const) {
        if (!paused) player.seconds += 1 / 24;
        const saved = JSON.stringify(player), start = performance.now(), old = active;
        const resize = mode === 'staged' && old.engine.stats.tier === profiles[q].tier;
        if (resize) old.engine.resize(profiles[q].width, height(profiles[q].width), 1);
        else active = await prepare(q, input, old.canvas);
        const uploadPeak = resize ? bytes(old.engine) : bytes(old.engine) + bytes(active.engine);
        // Clone hands over after loading. Staged keeps the existing renderer until validation passes.
        if (!resize && mode === 'clone') {
          old.canvas.replaceWith(active.canvas);
          await close(old.engine, old.canvas);
        }
        progress(q + ' · verifying frame');
        let colour;
        try { colour = active.draw(q); }
        catch (e) {
          if (mode === 'staged' && !resize) { await close(active.engine, active.canvas); active = old; }
          throw e;
        }
        const firstMs = performance.now() - start;
        const peak = Math.max(uploadPeak, bytes(active.engine) + (resize ? 0 : bytes(old.engine)));
        if (!resize && mode === 'staged') {
          old.canvas.replaceWith(active.canvas);
          await close(old.engine, old.canvas);
        }
        const settled = bytes(active.engine);
        changes.push({ mode, paused, q, resize, peak, settled, firstMs, engineMs: resize ? 0 : active.engineMs, sceneMs: resize ? 0 : active.sceneMs });
        const same = JSON.stringify(player) === saved && active.draw(q) === colour && bytes(active.engine) === settled;
        check(mode + (paused ? ' paused ' : ' playing ') + q, same && (q !== 'Ultra' || settled === resident),
          { colour, peak, settled, firstMs, resize });
      }
    }
  } finally { await close(active.engine, active.canvas); }
}

export async function quality(): Promise<void> {
  const tile = new OffscreenCanvas(256, 256);
  // Kept on the CPU: an accelerated canvas reads as zeros under Chrome's Vulkan flags, and the tile would be black.
  const c = tile.getContext('2d', { willReadFrequently: true })!;
  c.fillStyle = '#438dab'; c.fillRect(0, 0, tile.width, tile.height);
  c.fillStyle = '#abd8d2'; c.fillRect(32, 0, 64, tile.height);
  const source = await tile.convertToBlob();
  harness.stats.switches = changes;
  await exercise('clone', source);
  player.seconds = 14; player.paused = false; player.clusterLod = false;
  const cache = await createImageBitmap(source);
  try { await exercise('staged', cache); } finally { cache.close(); }
  check('teardown and reuse', reports.length === 0 && decodes === 10 && releases === 18,
    { reports: reports.join(', '), releases, verifiedDevicesOrListeners: resets, cloneDecodes: decodes, stagedDecodes: 1 });
}
