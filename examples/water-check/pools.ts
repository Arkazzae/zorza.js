// Three pools in one scene (called by main.ts after its runs): a rectangle, an L-shaped outline and a pool without a
// bed, at their own heights and looks. A lamp stands above and beyond the picture, so only the pool that names a mirror
// view reflects it; a wall behind the pools is reflected from the screen. Rings, a view from under the water and hidden
// waters are checked on the same scene.
import { createEngine, lookAt, type Camera, type CameraView } from '../../src/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { createOcclusionCulling } from '../../src/occlusion/index.ts';
import { reflectCamera } from '../../src/materials/reflection.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, diffImages, harness, readCanvas } from '../lifecycle/harness.ts';
import { W, H, panel } from '../weather-check/shared.ts';

type Vec = [number, number, number];
type Rgb = [number, number, number];

/** A horizontal rectangle facing up, centred on the origin. */
function slab(name: string, x: number, z: number, material: number) {
  return buildMesh({ name, material, positions: [-x, 0, -z, x, 0, -z, x, 0, z, -x, 0, z],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
}

const GREEN = 0, BED = 1, LAMP = 2, DEEP = 3;
const HEIGHT_A = 0, HEIGHT_B = -0.15, HEIGHT_C = -0.3;

export async function pools(backend: 'webgpu' | 'webgl2', tier: 'low' | 'medium'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    engine.post.sharpen = 0;
    engine.post.taa = false;
    const scene = await engine.createScene({
      textures: [{ name: 'mirror', usage: 'color', target: { width: W, height: H } }],
      materials: [
        { unlit: true, color: [0.02, 0.5, 0.05] }, { unlit: true, color: [0.05, 0.05, 0.05] },
        { unlit: true, color: [1, 0, 1] }, { unlit: true, color: [0.45, 0.45, 0.45] },
      ],
      meshes: [panel('wall', 6, 0.75, GREEN), slab('bedA', 1.25, 1.9, DEEP), slab('bedB', 1.25, 1.9, BED), panel('lamp', 1.5, 1.5, LAMP)],
      // The wall stops half a unit above the pools: a ray that clears it meets nothing on the screen.
      statics: [{ mesh: 0, position: [0, -0.25, -2] }, { mesh: 1, position: [-2.75, -0.6, 0.1] },
        { mesh: 2, position: [0.25, -0.75, 0.1] }, { mesh: 3, position: [-7.6, 7, -14] }],
    });
    const source = engine.createCamera({ near: 0.1, far: 60, fovY: Math.PI / 3 });
    const mirror = engine.createCamera({ near: 0.1, far: 60, fovY: Math.PI / 3 });
    lookAt(source, 0, 4, 8, 0, 0, 0);
    reflectCamera(source, mirror, [0, 1, 0, -HEIGHT_A]);
    const flat = { waves: 0, foam: 0, refraction: 0, sky: [0, 0, 0] as const };
    const { list } = await createWaters(scene, [
      { ...flat, bounds: [-4, -1.8, -1.5, 2] as const, height: HEIGHT_A, reflectance: 1, absorption: [0, 0, 0] as const,
        mirror: { texture: 0, camera: mirror } },
      // An L: the corner from x 0.25 and z 0 on is land.
      { ...flat, outline: [-1, -1.8, 1.5, -1.8, 1.5, 0, 0.25, 0, 0.25, 2, -1, 2], height: HEIGHT_B, reflectance: 0, rings: { speed: 1.5, wavelength: 0.5 } },
      { ...flat, bounds: [2, -1, 4.2, 2] as const, height: HEIGHT_C, reflectance: 0, depth: 0.5, scatter: [0.1, 0.3, 0.6] as const,
        absorption: [2, 2, 2] as const },
    ]);
    const [a, b, c] = list;

    const mirrorView: CameraView = { camera: mirror, destination: 0, clip: [0, 1, 0, -(HEIGHT_A + 0.005)] };
    const views = await engine.prepareViews(scene, [mirrorView, { camera: source }]);
    let time = 0, errors = 0, late = 0;
    const count = () => { errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles; };
    const shot = (): Uint8ClampedArray => {
      engine.frameViews(scene, views, time += 1000 / 60);
      count();
      return readCanvas(canvas);
    };
    const at = (camera: Camera, p: Vec, image: Uint8ClampedArray): Rgb => {
      const m = camera.viewProj, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
      const x = Math.floor((0.5 + 0.5 * (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w) * W);
      const y = Math.floor((0.5 - 0.5 * (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w) * H);
      const i = 4 * (y * W + x);
      return [image[i], image[i + 1], image[i + 2]];
    };
    const near = (rgb: Rgb, want: Rgb, tolerance: number): boolean => rgb.every((v, i) => Math.abs(v - want[i]) <= tolerance);
    const label = (text: string): string => `${tier} three pools: ${text}`;

    shot();
    const wet = shot();
    a.visible = b.visible = c.visible = false;
    const dry = shot();
    a.visible = b.visible = c.visible = true;
    const again = shot();
    check(label('hidden waters leave the dry picture, shown ones return to the same'),
      diffImages(wet, again, W, 1).pixels === 0 && diffImages(wet, dry, W, 4).pixels > 2000,
      { returned: diffImages(wet, again, W, 1).pixels, covered: diffImages(wet, dry, W, 4).pixels });

    // Occlusion culling draws the main pass in the engine's place: the same picture, waters included.
    if (backend === 'webgpu') {
      const culling = await createOcclusionCulling(scene);
      shot(); shot();
      const culled = shot();
      check(label('the same picture with occlusion culling'), diffImages(wet, culled, W, 1).pixels === 0, { differing: diffImages(wet, culled, W, 1).pixels });
      culling.remove();
      shot();
    }

    // Pool A mirrors: its far end the wall on the screen, its middle the lamp that only the mirror view holds.
    const lampAt: Vec = [-2.75, HEIGHT_A, 0], wallAt: Vec = [-2.75, HEIGHT_A, -1.55];
    check(label('the screen reflects the wall'), near(at(source, wallAt, wet), at(source, [-2.75, 0.2, -2], dry), 12),
      { water: at(source, wallAt, wet).join(), wall: at(source, [-2.75, 0.2, -2], dry).join() });
    check(label('the mirror view reflects the lamp beyond the picture'), near(at(source, lampAt, wet), [255, 0, 255], 12),
      { water: at(source, lampAt, wet).join() });
    a.reflections = false;
    const unmarched = shot();
    a.reflections = true;
    check(label('without the march the wall comes from the mirror view as well'),
      near(at(source, wallAt, unmarched), at(source, wallAt, wet), 24), { mirror: at(source, wallAt, unmarched).join(), march: at(source, wallAt, wet).join() });

    // The L: water in its arm, land in its notch.
    const arm: Vec = [-0.4, HEIGHT_B, 1], notch: Vec = [0.9, HEIGHT_B, 1];
    check(label('the outline takes its arm and leaves its notch'),
      at(source, arm, wet).join() !== at(source, arm, dry).join() && near(at(source, notch, wet), at(source, notch, dry), 1),
      { arm: at(source, arm, wet).join(), bare: at(source, arm, dry).join(), notch: at(source, notch, wet).join() });

    // The pool without a bed: over nothing it has the depth it was told, black behind it and its own scattered light.
    const open: Vec = [3, HEIGHT_C, 0.5];
    const scattered = at(source, open, wet);
    check(label('a pool without a bed has its told depth'),
      at(source, open, dry).join() !== scattered.join() && scattered[2] > scattered[1] && scattered[1] > scattered[0] && scattered[2] > 40,
      { water: scattered.join(), dry: at(source, open, dry).join() });

    // Rings over the dark bed of the middle pool, seen with a white sky and a share of reflection that the tilt changes.
    b.sky = [1, 1, 1]; b.reflectance = 0.3; b.reflections = false;
    const still = shot();
    b.ripple(0.25, -0.9, 1);
    let image = still;
    for (let i = 0; i < 30; i++) image = shot();
    const rung = diffImages(still, image, W, 4);
    for (let i = 0; i < 150; i++) image = shot();
    const calm = diffImages(still, image, W, 1);
    check(label('a ring shows and is gone after its life'), rung.pixels > 40 && calm.pixels === 0, { rung: rung.pixels, calm: calm.pixels });

    // From under pool A: what lies behind is absorbed and tinted by the water, up to the wall.
    views.release();
    const under = engine.createCamera({ near: 0.05, far: 60 });
    lookAt(under, -2.75, -0.3, 1.8, -2.75, -0.3, -2);
    const look = (): Uint8ClampedArray => { engine.frame(scene, under, time += 1000 / 60); count(); return readCanvas(canvas); };
    a.scatter = [0, 0, 0];
    const clear = at(under, [-2.75, -0.3, -2], look());
    a.absorption = [0, 0.6, 0];
    const tinted = at(under, [-2.75, -0.3, -2], look());
    check(label('under the water the scene behind is absorbed'), clear[1] > 150 && tinted[1] < clear[1] - 60, { clear: clear.join(), tinted: tinted.join() });

    for (let k = 0; k < 2; k++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      look();
    }
    check(label('no GPU errors and nothing compiled late'), errors === 0 && late === 0, { errors, late });
    const group = document.createElement('section');
    group.textContent = `${tier} three pools`;
    document.body.append(group);
    const result = document.createElement('canvas');
    result.width = W * 3; result.height = H;
    [wet, dry, image].forEach((picture, i) =>
      result.getContext('2d', { willReadFrequently: true })!.putImageData(new ImageData(new Uint8ClampedArray(picture.map((v, k) => k % 4 === 3 ? 255 : v)), W, H), i * W, 0));
    group.append(result);
    if (new URLSearchParams(location.search).has('images')) ((harness.stats.images ??= {}) as Record<string, string>)[tier] = result.toDataURL();
    scene.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}
