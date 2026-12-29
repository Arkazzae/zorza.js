// GPU comparison of static, dynamic and skinned placements. The stock reference
// bakes the hook's local offset into the vertices before the engine packs them.
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 384;
const ground = buildMesh({ name: 'floor', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });

// Sloping surface and non-neutral normal map make the normal, tangent and mirrored sign observable.
function panel(skinned: boolean, dy: number) {
  return buildMesh({
    name: skinned ? 'skin' : 'panel', material: 1,
    positions: [-0.5, dy, 0.25, 0.5, dy, -0.25, 0.5, 1 + dy, -0.25, -0.5, 1 + dy, 0.25],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3],
    attributes: [{ name: 'amount', size: 1, values: [1, 1, 1, 1] }],
    ...(skinned ? { joints: Array(16).fill(0), weights: Array.from({ length: 16 }, (_, i) => i % 4 === 0 ? 1 : 0) } : {}),
  });
}

const shade = `
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var h = s;
  h.base *= vec3f(1.0, 0.5, 0.25) * s.attributes.amount;
  return h;
}
fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f {
  return l.brdf * (l.color * l.shadow);
}`;
const bend: HookDesc = {
  name: 'bend', attributes: { amount: 'f32' }, maxDisplacement: 0.25, castShadows: true,
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
    return VertexHookOut(v.position + vec3f(0.0, v.attributes.amount * 0.25, 0.0), v.normal, v.tangent);
  }
  ${shade}`,
};
const finish: HookDesc = { name: 'finish', attributes: { amount: 'f32' }, wgsl: shade, castShadows: true };
const identity: HookDesc = {
  name: 'identity', maxDisplacement: 0, castShadows: true,
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }',
};

async function render(deform: boolean, test: boolean, taa: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = 256; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    if (taa && !engine.caps.taa) return null;
    engine.post.taa = taa;
    // The TAA reference marks a deformed surface invalid too, even though its offset is already baked.
    const hook = test ? (deform ? bend : finish) : taa && deform ? identity : null;
    const dy = deform && !test ? 0.25 : 0;
    const content: SceneContent = {
      meshes: [ground, panel(false, dy), { ...panel(true, dy), stretch: true }],
      materials: [
        { name: 'floor', roughness: 0.9 },
        { name: 'flag', normalTexture: 0, color: test ? [1, 0.5, 0.5] : [1, 0.25, 0.125],
          alphaMode: 'mask', colorTexture: 1, ...(hook ? { hook: hook.name } : {}) },
      ],
      textures: [
        { name: 'slope', usage: 'normal', image: { width: 1, height: 1, data: Uint8Array.of(192, 184, 255, 255) } },
        { name: 'cut', usage: 'color', mipmaps: false,
          image: { width: 4, height: 1, data: Uint8Array.from({ length: 16 }, (_, i) => i === 7 ? 0 : 255) } },
      ],
      statics: [{ mesh: 0 }, { mesh: 1, position: [-1.6, 0.5, 0], scale: [-1.5, 1, 0.5] }],
      lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], intensity: 3, castShadows: true }],
    };
    // The panel's one static merges, and the same mesh is added below.
    const scene = await engine.createScene(content, { hooks: hook ? [hook] : [], keepMergedSources: true });
    const cam = engine.createCamera();
    lookAt(cam, 0, 2.7, 6, 0, 0.85, 0);
    const plain = scene.add(1, { position: [0, 0.2, 0] });
    const moving = scene.add(2, { jointOffset: scene.allocateJoints(1), position: [1.6, 0.1, 0] });
    const frames: Uint8ClampedArray[] = [];
    for (let i = 0; i < 6; i++) {
      moving.scale.set((i & 1) ? -1 : 1, 1.5, 0.5);
      if (i === 3) plain.visible = false;
      engine.frame(scene, cam, i * 1000 / 60);
      if (i >= 4) frames.push(readCanvas(canvas));
    }
    const { gpuErrors, lateCompiles, taa: history } = engine.stats;
    check('no frame-time compiles or GPU errors', !gpuErrors && !lateCompiles && (!taa || history.historyFrames > 0),
      { gpuErrors, lateCompiles, frames: history.historyFrames });
    return frames;
  } finally { engine.destroy(); canvas.remove(); }
}

async function main() {
  for (const taa of [false, true]) for (const deform of [false, true]) {
    const actual = await render(deform, true, taa);
    if (!actual) { harness.stats.taaSkipped = true; continue; }
    const reference = (await render(deform, false, taa))!;
    const label = (deform ? 'deformation' : 'surface and light') + (taa ? ' + TAA' : '');
    for (let i = 0; i < 2; i++) {
      const d = diffImages(actual[i], reference[i], width);
      check(label + (i ? ' mirrored' : ' positive'), d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
    }
    const control = diffImages(actual[0], actual[1], width);
    check(label + ' reflection visible', control.pixels > 100, { changed: control.pixels });
  }
  harness.stats.backend = backend;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch((e: unknown) => { harness.error = e instanceof Error ? e.stack ?? e.message : String(e); });
