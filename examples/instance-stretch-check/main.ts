// GPU check of instance fields together with per-axis instance scale: statics, instances and a static an edit adds,
// stretched and mirrored, whose hook takes its colour and a lift from instance fields. An edit places a static of
// uniform scale only, so the edited scene has a reference of its own. A pick does not run a hook, so picks are
// compared with the reference without the lift. The reference bakes the lift,
// the scale, the rotation and the place into the vertices and the colour into a material, with no hook and no scale.
// ?backend=webgl2 runs it there. Run with node tools/shot.ts --page examples/instance-stretch-check/index.html

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 384, height = 256;
type V3 = [number, number, number];

interface Place { position: V3; yaw: number; scale: V3; tint: V3; lift: number }
const PLACES: readonly Place[] = [
  // A static, mirrored.
  { position: [-1.7, 0.7, 0], yaw: 0.6, scale: [-0.9, 1.4, 0.6], tint: [1, 0.4, 0.2], lift: 0.2 },
  // Two instances, the second mirrored on two axes and on a third.
  { position: [0, 0.7, 0.3], yaw: -0.4, scale: [1.3, 0.5, 0.9], tint: [0.2, 0.8, 0.4], lift: 0.5 },
  { position: [1.7, 0.7, 0], yaw: 0.9, scale: [-0.6, -1.1, -1.2], tint: [0.3, 0.4, 1], lift: 0.1 },
];

/** The places of the edited scene: its static has one scale for the three axes. */
const EDITED: readonly Place[] = [{ ...PLACES[0], scale: [0.9, 0.9, 0.9] }, ...PLACES.slice(1)];

// An octahedron with flat faces, so that the normals under a per-axis scale show in the light.
const TIPS: readonly V3[] = [[0.6, 0, 0], [0, 0.6, 0], [0, 0, 0.6], [-0.6, 0, 0], [0, -0.6, 0], [0, 0, -0.6]];
const FACES = [[0, 1, 2], [2, 1, 3], [3, 1, 5], [5, 1, 0], [2, 4, 0], [3, 4, 2], [5, 4, 3], [0, 4, 5]];

/** The octahedron, each vertex through `map`; `mirror` turns the winding back. */
function solid(name: string, map: (p: V3) => V3 = (p) => p, mirror = false, material = 1, stretch = false) {
  const positions: number[] = [], indices: number[] = [];
  for (const f of FACES) {
    const first = positions.length / 3;
    for (const t of f) positions.push(...map(TIPS[t]));
    indices.push(first, first + (mirror ? 2 : 1), first + (mirror ? 1 : 2));
  }
  return buildMesh({ name, positions, indices, material, stretch, pick: true });
}

/** A place's vertex as the engine places it: the hook's lift in mesh space, then scale, yaw and position. */
const placed = (q: Place) => (p: V3): V3 => {
  const x = p[0] * q.scale[0], y = (p[1] + q.lift) * q.scale[1], z = p[2] * q.scale[2], c = Math.cos(q.yaw), s = Math.sin(q.yaw);
  return [q.position[0] + c * x + s * z, q.position[1] + y, q.position[2] - s * x + c * z];
};
const rotation = (q: Place): [number, number, number, number] => [0, Math.sin(q.yaw / 2), 0, Math.cos(q.yaw / 2)];
const fields = (q: Place) => ({ tint: q.tint, lift: q.lift });

const hook: HookDesc = {
  name: 'tinted', maxDisplacement: 0.6, castShadows: true, instance: { tint: 'vec3f', lift: 'f32' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position + vec3f(0.0, v.instance.lift, 0.0), v.normal, v.tangent);
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  var h = s;
  h.base = s.base * s.instance.tint;
  return h;
}`,
};
/**
 * The hook without its vertex part, for the temporal check: what a vertex hook moves has no motion vectors, so the
 * resolve keeps no history for it and its edges never settle.
 */
const painted: HookDesc = { name: 'tinted', instance: hook.instance, wgsl: hook.wgsl!.slice(hook.wgsl!.indexOf('fn surface')) };
const ground = buildMesh({ name: 'floor', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });
const lights = [{ kind: 'directional' as const, direction: [-0.5, -1, -0.4] as V3, intensity: 3, castShadows: true }];
const floor = { name: 'floor', roughness: 0.9 };

type How = 'reference' | 'unlifted' | 'fields' | 'edit';

async function render(how: How, taa: boolean, places: readonly Place[] = PLACES, shader = hook) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    if (taa && !engine.caps.taa) return null;
    engine.post.taa = taa;
    const reference = how === 'reference' || how === 'unlifted';
    const content = (reference ? {
      meshes: [ground, ...places.map((q, i) => solid(`baked${i}`, placed(how === 'unlifted' ? { ...q, lift: 0 } : q), q.scale[0] * q.scale[1] * q.scale[2] < 0, i + 1))],
      materials: [floor, ...places.map((q, i) => ({ name: `m${i}`, color: q.tint, roughness: 0.6 }))],
      statics: [{ mesh: 0 }, ...places.map((_, i) => ({ mesh: i + 1 }))],
      lights,
    } : {
      meshes: [ground, solid('solid', undefined, false, 1, true)],
      materials: [floor, { name: 'tinted', roughness: 0.6, hook: 'tinted' }],
      statics: [{ mesh: 0 }, ...(how === 'fields' ? [{ mesh: 1, position: places[0].position, rotation: rotation(places[0]), scale: places[0].scale, fields: fields(places[0]) }] : [])],
      lights,
    }) as SceneContent;
    const options = reference ? { mergeStatics: false } : {
      // A spare field first in neither order: the ratios must follow the whole block, not the hook's part of it.
      mergeStatics: false, hooks: [shader], instanceFields: { tint: 'vec3f', lift: 'f32', spare: 'vec4f' }, dynamicCapacity: 1,
      editable: how === 'edit',
    };
    const scene = await engine.createScene(content, options as SceneOptions);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.8, 5.5, 0, 0.7, 0);
    let frame = 0;
    const draw = (): void => engine.frame(scene, camera, frame++ * 1000 / 60);
    if (how === 'edit') {
      const edit = scene.edit();
      edit.addStatics([{ mesh: 1, position: places[0].position, rotation: rotation(places[0]), scale: places[0].scale, fields: fields(places[0]), group: 1 }]);
      let published = false;
      const done = edit.commit();
      void done.then(() => { published = true; });
      for (let k = 0; k < 240 && !published; k++) { draw(); await new Promise((r) => setTimeout(r, 0)); }
      await done;
    }
    if (!reference) {
      // Added with other values, then moved to the final ones: by the setters for one, by the bulk views for the other.
      const [a, b] = places.slice(1).map((q) => scene.add(1 as number, { position: q.position, quaternion: rotation(q), scale: [1, 1, 1], params: { lift: 0 } }));
      draw();
      a.scale = [...places[1].scale];
      a.params.tint = places[1].tint;
      a.params.lift = places[1].lift;
      const s = b.slot, q = places[2], u = Math.max(...q.scale.map(Math.abs));
      scene.transforms[s * 8 + 3] = u;
      scene.stretch.set([q.scale[0] / u, q.scale[1] / u, q.scale[2] / u], s * 4);
      scene.markMoved(s, 1);
      scene.markStretched(s, 1);
      scene.fields.set([...q.tint, q.lift], s * scene.fieldStride);
      scene.markFields(s, 1);
    }
    // The resolve's jitter has a phase: both sides are read after the same number of frames since the scene was made.
    const until = taa ? 64 : frame + 4;
    while (frame < until) draw();
    const pixels = readCanvas(canvas);
    // One ray down through each placement, from above its middle.
    const hit = createMeshHit();
    const picks = places.map((q) => {
      const [x, y, z] = placed(q)([0.05, 0, 0.05]);
      return scene.pick([x, y + 5, z, 0, -1, 0], hit) ? hit.t : -1;
    });
    const { gpuErrors, lateCompiles } = engine.stats;
    check(`${how}${taa ? ' + TAA' : ''}: no frame-time compiles or GPU errors`, !gpuErrors && !lateCompiles, { gpuErrors, lateCompiles });
    scene.destroy();
    return { pixels, picks };
  } finally { engine.destroy(); canvas.remove(); }
}

async function main() {
  const reference = (await render('reference', false))!, unlifted = (await render('unlifted', false))!;
  const control = diffImages(reference.pixels, unlifted.pixels, width, 8);
  check('the lift shows', control.pixels > 500, { changed: control.pixels });
  for (const how of ['fields', 'edit'] as const) {
    const places = how === 'edit' ? EDITED : PLACES;
    const actual = (await render(how, false, places))!;
    const baked = how === 'edit' ? (await render('reference', false, places))! : reference;
    const flat = how === 'edit' ? (await render('unlifted', false, places))! : unlifted;
    // The two quantise their vertices over different boxes, so an edge pixel or two may differ.
    const d = diffImages(actual.pixels, baked.pixels, width, 8);
    check(`${how}: the picture is the baked one's`, d.pixels <= 40, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
    check(`${how}: picking meets the stretched surfaces`, actual.picks.every((t, i) => t > 0 && Math.abs(t - flat.picks[i]) < 0.01), { got: actual.picks.join(), want: flat.picks.join() });
  }
  // Without the lift, so against the reference without it. Wrong motion vectors would keep the two apart.
  const resolved = await render('fields', true, PLACES, painted);
  if (resolved === null) harness.stats.taaSkipped = true;
  else {
    const base = (await render('unlifted', true))!;
    const d = diffImages(resolved.pixels, base.pixels, width, 24);
    check('after the change the temporal resolve settles on the baked picture', d.pixels <= 40, { pixels: d.pixels, maxDiff: d.maxDiff });
  }
  harness.stats.backend = backend;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch((e: unknown) => { harness.error = e instanceof Error ? e.stack ?? e.message : String(e); });
