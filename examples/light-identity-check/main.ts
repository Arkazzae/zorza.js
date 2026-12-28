// GPU check of what LightHookIn says of the light being shaded (src/render/hooks.ts): `index`, `kind` and `dist`. A
// quad's material names the index it wants, the kind that light has and where it stands; its hook paints the quad red
// for the light of that index when the kind and the distance agree, blue when one does not, and nothing for the other
// lights. A sun, a point light, a spot, an IES light (a shaped light of zorzajs/lights, a spot to the engine), a second
// point light and a second directional light, each drawn alone this way, in the flat walk and, on WebGPU, the clustered
// one; then a light removed and another added in its slot. ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/light-identity-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { iesLight, parseIes } from '../../src/lights/index.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 160, H = 120;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

const POINT = 0, SPOT = 1, DIRECTIONAL = 2;
const PROFILE = parseIes('IESNA:LM-63-2002\nTILT=NONE\n1 1000 1 4 1 1 2 0 0 0\n1 1 10\n0 20 45 90\n0\n100 100 80 0');
const sun = (x: number): LightDesc => ({ kind: 'directional', direction: [x, -1, -0.3], color: [1, 1, 1], intensity: 1 });
const point = (position: [number, number, number]): LightDesc => ({ kind: 'point', position, range: 20, intensity: 10 });
/** Each light with its kind as the hook gets it and, for a local one, its position. */
const LIGHTS: readonly { readonly desc: LightDesc; readonly kind: number; readonly at: readonly [number, number, number] }[] = [
  { desc: sun(0.4), kind: DIRECTIONAL, at: [0, 0, 0] },
  { desc: point([-2, 1.5, 1]), kind: POINT, at: [-2, 1.5, 1] },
  { desc: { kind: 'spot', position: [1, 3, 0], direction: [0, -1, 0], innerAngle: 0.8, outerAngle: 1.2, range: 20, intensity: 10 }, kind: SPOT, at: [1, 3, 0] },
  { desc: iesLight(PROFILE, { position: [0, 2, -1], direction: [0, -1, 0], range: 20, intensity: 10 }), kind: SPOT, at: [0, 2, -1] },
  { desc: point([3, 4, 2]), kind: POINT, at: [3, 4, 2] },
  { desc: sun(-0.5), kind: DIRECTIONAL, at: [0, 0, 0] },
];

const HOOK: HookDesc = {
  name: 'whichLight',
  params: { want: 'f32', kind: 'f32', at: 'vec3f' },
  wgsl: `fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  if (l.index != u32(s.params.want)) { return vec3f(0.0); }
  var expected = 0.0;
  if (s.params.kind != 2.0) { expected = distance(s.world, s.params.at); }
  if (l.kind == u32(s.params.kind) && abs(l.dist - expected) < 0.002) { return vec3f(1.0, 0.0, 0.0); }
  return vec3f(0.0, 0.0, 1.0);
}`,
};

const quad = buildMesh({ name: 'quad', positions: [-1.5, 0, -1.5, 1.5, 0, -1.5, 1.5, 0, 1.5, -1.5, 0, 1.5], indices: [0, 2, 1, 0, 3, 2] });

interface Want { readonly want: number; readonly kind: number; readonly at: readonly [number, number, number] }

function content(w: Want): SceneContent {
  return {
    textures: [], meshes: [quad], materials: [{ name: 'quad', hook: HOOK.name, hookParams: { want: w.want, kind: w.kind, at: [...w.at] } }],
    statics: [{ mesh: 0, position: [0, 0, 0] }], lights: LIGHTS.map((l) => l.desc),
  };
}

/** How many pixels are the hook's red and blue. */
function colours(p: Uint8ClampedArray): { red: number; blue: number } {
  let red = 0, blue = 0;
  for (let i = 0; i < p.length; i += 4) {
    if (p[i] > 100 && p[i + 2] < p[i] / 2) red++;
    else if (p[i + 2] > 100 && p[i] < p[i + 2] / 2) blue++;
  }
  return { red, blue };
}

/** The quad is some 4000 pixels of the frame. */
const WHOLE = 1500;

async function run(culling: 'flat' | 'clustered'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  const camera = engine.createCamera();
  lookAt(camera, 0, 6, 3, 0, 0, 0);
  const draw = async (w: Want, then?: (scene: Awaited<ReturnType<typeof engine.createScene>>) => void): Promise<{ red: number; blue: number }> => {
    const scene = await engine.createScene(content(w), { hooks: [HOOK], lightCulling: culling });
    engine.frame(scene, camera, 0);
    then?.(scene);
    engine.frame(scene, camera, 16);
    const seen = colours(readCanvas(canvas));
    if (culling === 'clustered' && BACKEND === 'webgpu') check(`clustered ${w.want}: the clustered walk ran`, engine.stats.clustered === 1, { clustered: engine.stats.clustered });
    scene.destroy();
    return seen;
  };
  try {
    for (const [i, l] of LIGHTS.entries()) {
      const seen = await draw({ want: i, kind: l.kind, at: l.at }, (scene) => {
        check(`${culling} light ${i}: its index is the light API's`, scene.lights[i].index === i, { index: scene.lights[i].index });
      });
      check(`${culling} light ${i}: index, kind and distance`, seen.red > WHOLE && seen.blue === 0, seen);
    }
    // The check can fail: a wrong kind and a wrong position paint the quad blue.
    const wrongKind = await draw({ want: 1, kind: SPOT, at: LIGHTS[1].at });
    const wrongPlace = await draw({ want: 1, kind: POINT, at: [-2, 2, 1] });
    check(`${culling}: a wrong kind or distance shows`, wrongKind.blue > WHOLE && wrongKind.red === 0 && wrongPlace.blue > WHOLE && wrongPlace.red === 0, { wrongKindBlue: wrongKind.blue, wrongKindRed: wrongKind.red, wrongPlaceBlue: wrongPlace.blue, wrongPlaceRed: wrongPlace.red });
    // Removing a light leaves the others their numbers, and a light added takes the free one.
    const removed = await draw({ want: 1, kind: POINT, at: LIGHTS[1].at }, (scene) => { scene.lights[1].remove(); });
    check(`${culling}: a removed light is shaded no more`, removed.red === 0 && removed.blue === 0, removed);
    const after = await draw({ want: 2, kind: SPOT, at: LIGHTS[2].at }, (scene) => { scene.lights[1].remove(); });
    check(`${culling}: the light after a removed one keeps its index`, after.red > WHOLE && after.blue === 0, after);
    const added = await draw({ want: 1, kind: POINT, at: [2, 2, 1] }, (scene) => {
      scene.lights[1].remove();
      const light = scene.addLight(point([2, 2, 1]));
      check(`${culling}: the added light takes the free slot`, light.index === 1, { index: light.index });
    });
    check(`${culling}: the added light is shaded under that index`, added.red > WHOLE && added.blue === 0, added);
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  await run('flat');
  if (BACKEND === 'webgpu') await run('clustered');
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
