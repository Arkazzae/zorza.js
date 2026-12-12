// The first visible frame of a hooked scene (plan 0.6.0 step 6): an animated, alpha-masked mesh whose portable vertex
// hook casts a shadow, drawn first by an engine that compiled everything while the scene loaded (createScene). The
// checks: nothing compiles inside a frame (stats.lateCompiles 0); the first frame is the same image as a warmed
// repeat of the same pose, so nothing in it (pipelines, uploads, shadow maps) arrives late; the frame shows the mesh
// and its shadow (it differs from the same pose with the sun's shadows off); and it fits one frame at 60 Hz.
// The pose is the hook's `phase` parameter, set before each frame, so any frame can show it again. Times are from
// engine.frame's call to the canvas read back (which waits for the GPU), at tier medium, with the read back's own
// first use paid before; the first frame's and the warmed repeats' go to the report (harness stats).
//
// Measured on an Apple M5 (on battery, other load): the first frame 7–10 ms (2–2.6 ms of it on the CPU), warmed
// repeats 0.9–1 ms (0.1 ms CPU). Nothing compiles in it; the rest is first use (the JIT on the frame's code, the
// driver's on pipelines and textures, the ambient cube's first bake), about half of which one frame of any other
// scene pays instead. Sizing the render targets at createScene changed it within the noise. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/hook-first-frame/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, WARM = 60;

function grid(n: number, size: number): ReturnType<typeof buildMesh> {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push((i / n - 0.5) * size, (j / n) * size, 0); uvs.push(i / n, j / n); }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  return buildMesh({ name: 'flag', positions, uvs, indices, material: 1 });
}
const ground = buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });
/** Alternate columns opaque and clear: the mask cuts the flag and its shadow. */
const STRIPES = { width: 8, height: 8, data: Uint8Array.from({ length: 8 * 8 * 4 }, (_, i) => ((i >> 2) % 8 < 4 ? (i % 4 === 3 ? 255 : 220) : (i % 4 === 3 ? 0 : 220))) };

/** A flag waving by its phase: the higher a vertex, the further it swings. */
const WAVE: HookDesc = {
  name: 'wave', maxDisplacement: 0.6, castShadows: true, params: { phase: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { let s = sin(v.params.phase + v.position.x * 3.0) * 0.4 * v.uv.y; return VertexHookOut(v.position + vec3f(0.0, s * 0.5, s), v.normal, v.tangent); }',
};

function content(shadows: boolean): SceneContent {
  return {
    textures: [{ name: 'stripes', usage: 'baseColor', image: STRIPES, mipmaps: false }],
    meshes: [ground, grid(12, 1.8)],
    materials: [
      { name: 'ground', baseColorFactor: [0.6, 0.6, 0.6, 1], roughnessFactor: 0.8 },
      {
        name: 'flag', doubleSided: true, baseColorFactor: [0.8, 0.3, 0.2, 1], alphaMode: 'mask', alphaCutoff: 0.5, baseColorTexture: 0,
        sampler: { magFilter: 'nearest', minFilter: 'nearest' }, hook: 'wave', hookParams: { phase: 0 },
      },
    ],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1.2, 0, 0] }],
    lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: shadows }],
  } as unknown as SceneContent;
}

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
  try {
    // The time from engine.frame's call to the image read back (which waits for the GPU), and its CPU part.
    const frameAt = (scene: Awaited<ReturnType<typeof engine.createScene>>, camera: ReturnType<typeof engine.createCamera>, phase: number, now: number): { pixels: Uint8ClampedArray; ms: number; cpuMs: number } => {
      scene.setHookParam(1, 'phase', phase);
      const t0 = performance.now();
      engine.frame(scene, camera, now);
      const t1 = performance.now();
      const pixels = readCanvas(canvas);
      return { pixels, ms: performance.now() - t0, cpuMs: t1 - t0 };
    };
    // The read back's own first use (its 2D canvas) is not the engine's: one read of the empty canvas first.
    readCanvas(canvas);
    const scene = await engine.createScene(content(true), { hooks: [WAVE], mergeStatics: false } as SceneOptions);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    scene.spawn(1, { position: [1.2, 0, 0] });
    const POSE = 1.3;
    const first = frameAt(scene, camera, POSE, 0);
    const warm: number[] = [], warmCpu: number[] = [];
    for (let f = 1; f <= WARM; f++) { const r = frameAt(scene, camera, f * 0.1, f * 16.7); warm.push(r.ms); warmCpu.push(r.cpuMs); }
    const again = frameAt(scene, camera, POSE, (WARM + 1) * 16.7);
    const late = engine.stats.lateCompiles;
    scene.destroy();
    // The same pose without the sun's shadows, for the shadow's presence.
    const unshadowed = await engine.createScene(content(false), { hooks: [WAVE], mergeStatics: false } as SceneOptions);
    unshadowed.spawn(1, { position: [1.2, 0, 0] });
    const plain = frameAt(unshadowed, camera, POSE, 0);
    unshadowed.destroy();

    check('nothing compiled inside a frame', late === 0, { lateCompiles: late });
    const d = diffImages(first.pixels, again.pixels, W);
    check('the first frame equals a warmed repeat of its pose', d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
    let red = 0;
    for (let i = 0; i < first.pixels.length; i += 4) if (first.pixels[i] > 1.6 * first.pixels[i + 1] && first.pixels[i] > 40) red++;
    check('the first frame shows the flags', red > 1500, { red });
    const shadow = diffImages(first.pixels, plain.pixels, W);
    check('the first frame shows their shadow', shadow.pixels > 800, { pixels: shadow.pixels });
    const warmMs = median(warm);
    // A hitch bound, not a gate on time: the first frame may pay a first upload, not a compile.
    const numbers = {
      firstMs: +first.ms.toFixed(2), firstCpuMs: +first.cpuMs.toFixed(2), warmMedianMs: +warmMs.toFixed(2), warmCpuMedianMs: +median(warmCpu).toFixed(2),
      warmMaxMs: +Math.max(...warm).toFixed(2),
    };
    Object.assign(harness.stats, numbers);
    check('the first visible frame fits one frame at 60 Hz', first.ms <= 1000 / 60, numbers);
  } finally {
    engine.destroy();
    canvas.remove();
  }
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
