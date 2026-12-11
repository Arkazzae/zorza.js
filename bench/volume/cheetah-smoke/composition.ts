import { createEngine, type Engine } from 'zorzajs';
import { box, buildMesh } from 'zorzajs/geometry';
import { check, readCanvas } from '../../../examples/lifecycle/harness.ts';

export function configureOutput(engine: Engine) {
  engine.post.directOutput = false;
  engine.post.toneMapper = 'none';
  engine.post.dither = 0;
  engine.post.renderScale = 1;
  engine.post.taa = false;
}

export async function composition(
  world: HTMLCanvasElement,
  backend: 'webgpu' | 'webgl2',
  sdr: boolean,
  drawWorld: (toneMapper: 'none' | 'aces', showFx: boolean) => void,
) {
  const weapon = document.createElement('canvas');
  weapon.width = world.width;
  weapon.height = world.height;
  const engine = await createEngine(weapon, {
    backend, tier: 'medium', transparent: true,
    gpu: { disableFeatures: sdr ? ['EXT_color_buffer_float'] : [] },
  });
  try {
    configureOutput(engine);
    const marker = (name: string, width: number, height: number) => {
      const shape = box(width, height, 0.06);
      return buildMesh({ name, positions: shape.positions, normals: shape.normals, indices: shape.indices });
    };
    const scene = await engine.createScene({
      meshes: [marker('far weapon marker', 4, 2), marker('near weapon marker', 1, 1)],
      materials: [
        { name: 'far red receiver', unlit: true, baseColorFactor: [0.8, 0.02, 0.01, 1] },
        { name: 'near green occluder', unlit: true, baseColorFactor: [0.01, 0.65, 0.02, 1] },
      ],
    });
    scene.spawn(0, { position: [0, 0, -1], materials: [0] });
    const near = scene.spawn(1, { position: [0, 0, 0], materials: [1] });
    const camera = engine.createCamera({ position: [0, 0, 14], target: [0, 0, 0], fovY: Math.PI / 6, far: 20 });
    const output = document.createElement('canvas');
    output.width = world.width;
    output.height = world.height;
    const context = output.getContext('2d', { willReadFrequently: true })!;
    const sample = (pixels: Uint8ClampedArray, x: number, y: number) => {
      const first = (y * output.width + x) * 4;
      return pixels.slice(first, first + 4).join(',');
    };

    let now = 0;
    camera.fovY = Math.PI / 2;
    engine.frame(scene, camera, now += 16);
    const wide = readCanvas(weapon);
    camera.fovY = Math.PI / 6;
    scene.setPosition(near, 0, 0, -2);
    engine.frame(scene, camera, now += 16);
    const behind = readCanvas(weapon);
    scene.setPosition(near, 0, 0, 0);
    engine.frame(scene, camera, now += 16);
    const foreground = readCanvas(weapon);

    const wall = [85, 96] as const;
    const fx = [128, 101] as const;
    const hud = [128, 96] as const;
    const exposed = [190, 96] as const;
    const wideWall = sample(wide, ...wall);
    const foregroundWall = sample(foreground, ...wall);
    const nearBehind = sample(behind, ...fx);
    const nearFront = sample(foreground, ...fx);
    check('weapon uses its own projection and renders only where it has coverage',
      wideWall === '0,0,0,0' && foregroundWall.endsWith(',255'),
      { wideWall, foregroundWall });
    check('weapon geometry keeps its own depth ordering', nearBehind === foregroundWall && nearFront !== nearBehind,
      { nearBehind, nearFront });

    // Canvas2D composes already-displayed engine outputs in source-over order.
    // Cheetah Strike instead merges its weapon with the world in HDR before grading.
    const compose = (toneMapper: 'none' | 'aces') => {
      drawWorld(toneMapper, true);
      const worldPixels = readCanvas(world);
      context.drawImage(world, 0, 0);
      context.drawImage(weapon, 0, 0);
      const beforeHud = context.getImageData(0, 0, output.width, output.height).data;
      context.fillStyle = '#ff40e0';
      context.fillRect(126, 94, 5, 5);
      const final = context.getImageData(0, 0, output.width, output.height).data;
      return { worldPixels, beforeHud, final };
    };
    drawWorld('none', false);
    const smokeWithoutFx = readCanvas(world);
    const neutral = compose('none');
    const graded = compose('aces');

    const worldWall = sample(neutral.worldPixels, ...wall), worldFx = sample(neutral.worldPixels, ...fx);
    const finalWall = sample(neutral.final, ...wall), finalFx = sample(neutral.final, ...fx);
    const fxBlue = (fx[1] * output.width + fx[0]) * 4 + 2;
    const blueWithFx = neutral.worldPixels[fxBlue], blueWithoutFx = smokeWithoutFx[fxBlue];
    check('weapon draws over the opaque wall and blended world FX',
      worldWall !== finalWall && finalWall === foregroundWall &&
      worldFx !== finalFx && finalFx === nearFront && blueWithFx > blueWithoutFx + 20,
      { worldWall, finalWall, worldFx, finalFx, blueWithFx, blueWithoutFx });
    const baseWorld = sample(neutral.final, ...exposed), gradedWorld = sample(graded.final, ...exposed);
    const baseHud = sample(neutral.final, ...hud), gradedHud = sample(graded.final, ...hud);
    const beforeHud = sample(graded.beforeHud, ...hud);
    check('world post-processing changes exposed world pixels and UI composites last',
      baseWorld === sample(neutral.worldPixels, ...exposed) &&
      gradedWorld === sample(graded.worldPixels, ...exposed) && baseWorld !== gradedWorld &&
      baseHud === '255,64,224,255' && gradedHud === baseHud && beforeHud !== gradedHud &&
      sample(graded.final, ...fx) === sample(neutral.final, ...fx),
      { baseWorld, gradedWorld, beforeHud, baseHud, gradedHud });

    const { gpuErrors, lateCompiles } = engine.stats;
    engine.destroy();
    const { bufferBytes, textureBytes, targetBytes } = engine.stats;
    check('weapon engine renders and releases its resources without late compiles or GPU errors',
      gpuErrors === 0 && lateCompiles === 0 && bufferBytes === 0 && textureBytes === 0 && targetBytes === 0,
      { gpuErrors, lateCompiles, bufferBytes, textureBytes, targetBytes });
    return [graded.worldPixels, foreground, graded.final];
  } finally {
    engine.destroy();
  }
}
