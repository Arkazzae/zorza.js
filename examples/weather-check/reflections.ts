// The shore is a vertical wall at z = -1. A reflected ray on this flat river hits the wall at a
// known depth. The one-tap screen experiment uses that fact, so it cannot stand in for general SSR.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { lookAt, type Engine, type TextureDesc } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';
import { W, H, panel, ppm, type Capture, type Show } from './shared.ts';

const cosine = Math.sqrt(3) / 2, shore = H / 3;
const screen = {
  name: 'shoreMirror',
  wgsl: `fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let src = 0.66666667 - c.uv.y;
  if (src < 0.0 || src >= 0.33333333) { return hdr; }
  let hit = sceneColorAt(vec2f(c.uv.x, src));
  return mix(hdr, hit, smoothstep(0.0, 0.04, src));
}`,
};
const river = buildMesh({ name: 'mirror', material: 1,
  positions: [-4, 0, -1, 4, 0, -1, 4, 0, 5, -4, 0, 5],
  uvs: [0, 2 / 3, 1, 2 / 3, 1, 0, 0, 0], indices: [0, 2, 1, 0, 3, 2] });
const heights = [2.4, 1.65, 2.95, 1.8, 2.5, 1.4, 2.8, 1.9];
const target = { width: W / 2, height: H / 2 };

// Bake the same skyline as the scene. The moving red square only exists at render time.
function baked(): TextureDesc {
  const data = new Uint8Array(target.width * target.height * 4);
  for (let y = 0; y < target.height; y++) for (let x = 0; x < target.width; x++) {
    const h = (2 * shore - (2 * y + 1)) / (ppm * cosine);
    const top = heights[Math.floor(x * heights.length / target.width)];
    data.set(h >= 0 && h < top ? [36, 124, 86, 255] : [84, 131, 175, 255], 4 * (y * target.width + x));
  }
  return { usage: 'baseColor', image: { ...target, data }, mipmaps: false };
}

export async function reflections(engine: Engine, capture: Capture, show: Show): Promise<void> {
  const pose = (sign: number) => {
    const c = engine.createCamera({ projection: 'orthographic', height: H / ppm, near: 0.1, far: 20 });
    lookAt(c, 0, sign * 3 * cosine, 5, 0, 0, 0.5);
    return c;
  };
  const main = pose(1), reflection = pose(-1);
  const x = [-2, 1.5, -1.5, 2], y = [0.72, 0.72, 2.45, 2.45];
  const baseline: Uint8ClampedArray[] = [];
  for (const mode of ['baked', 'screen', 'planar'] as const) {
    const planar = mode === 'planar';
    if (planar && (engine.caps.viewTargetMaxSize ?? 0) < target.width) {
      check('limited device uses baked fallback', engine.backend === 'webgl2', { limit: engine.caps.viewTargetMaxSize ?? 0 });
      continue;
    }
    const scene = await engine.createScene({
      textures: [planar ? { usage: 'baseColor', target } : baked()],
      materials: [{ unlit: true, baseColorFactor: [0.018, 0.202, 0.093, 1] }, { unlit: true, baseColorTexture: 0 },
        { unlit: true, baseColorFactor: [1, 0, 0, 1] }],
      meshes: [panel('trees', 0.5, 0.5), river, panel('marker', 0.23, 0.23, 2)],
      statics: [{ mesh: 1, visibility: 2 }, ...heights.map((height, i) => ({ mesh: 0, position: [i - 3.5, height / 2, -1],
        scale: [1, height, 1], visibility: 1 }))],
    }, { mergeStatics: false, screen: mode === 'screen' ? screen : undefined });
    scene.clearColor.set([0.089, 0.227, 0.429]);
    const marker = scene.spawn(2, { visibility: 1 });
    const views = planar ? await engine.prepareViews(scene, [
      { camera: reflection, mask: 1, destination: 0 }, { camera: main, mask: 3 },
    ]) : undefined;
    capture('', scene, main, views);
    for (const [i, px] of x.entries()) {
      scene.setPosition(marker, px, y[i], -0.99);
      const frame = capture(mode, scene, main, views);
      if (i === 3) show(mode + ' · offscreen source', frame);
      if (mode === 'baked') baseline.push(frame);
      let count = 0, sx = 0, sy = 0, changed = 0;
      for (let row = shore + 1; row < H; row++) for (let col = 0; col < W; col++) {
        const offset = (row * W + col) * 4;
        if (frame[offset] > 160 && frame[offset + 1] < 60) { count++; sx += col + 0.5; sy += row + 0.5; }
        if (row > 2 * shore && frame[offset] !== baseline[i][offset]) changed++;
      }
      const dx = count ? sx / count - (W / 2 + px * ppm) : 0;
      const dy = count ? sy / count - (shore + y[i] * ppm * cosine) : 0;
      const expected = planar || (i < 2 && mode === 'screen');
      check(mode + ' reflection ' + i, expected ? count > 100 && Math.hypot(dx, dy) < 2 : count === 0 && changed === 0,
        { count, dx, dy, offscreen: i >= 2, changed });
    }
    views?.release();
    scene.destroy();
  }
}
