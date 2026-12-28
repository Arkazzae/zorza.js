// The projected texture: a spot light over the floor with a picture of four colours, its top towards -z (the top of the
// view), checked quadrant by quadrant, against a plain spot, and with live setters, a shadow and other materials.

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { projectorLight, type ProjectorPicture } from '../../src/lights/index.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { check, diffImages } from '../lifecycle/harness.ts';
import { floorContent, floorMesh, refusal, render, WHITE, SIZE } from './common.ts';

/** `size`² texels of four colours: top left, top right, bottom left, bottom right. */
function quadrants(colours: readonly (readonly number[])[], size = 16): ProjectorPicture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    data.set([...colours[(y < size / 2 ? 0 : 2) + (x < size / 2 ? 0 : 1)], 255], (y * size + x) * 4);
  }
  return { width: size, height: size, data };
}

const RGBW = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]];
// A half angle of 0.6 rad at 2 m: the picture spans 2 × 2 × tan(0.6) = 2.74 m, the view 4 m.
const SPOT = { position: [0, 2, 0], direction: [0, -1, 0], up: [0, 0, -1], outerAngle: 0.6, innerAngle: 0.55, range: 20, intensity: 3 } as const;
const plainSpot: LightDesc = { kind: 'spot', position: [0, 2, 0], direction: [0, -1, 0], outerAngle: 0.6, innerAngle: 0.55, range: 20, intensity: 3 };

/** Pixel of floor position (x, z). */
const px = (x: number): number => Math.floor((x / 4 + 0.5) * SIZE);

export async function checkProjector(): Promise<void> {
  const plain = await render('plain spot', floorContent([plainSpot]));
  const white = await render('white picture', floorContent([projectorLight(quadrants([RGBW[3], RGBW[3], RGBW[3], RGBW[3]]), SPOT)]));
  const same = diffImages(white.pixels, plain.pixels, SIZE, 1);
  check('projector: a white picture is the plain spot', same.pixels === 0 && plain.at(128, 128)[0] > 0.1 && white.late === 0 && white.errors === 0,
    { ...same, centre: plain.at(128, 128)[0], late: white.late, errors: white.errors });

  const shot = await render('four colours', floorContent([projectorLight(quadrants(RGBW), SPOT)]));
  const corners = [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]];
  const seen = corners.map(([x, z]) => shot.at(px(x), px(z)));
  const reference = corners.map(([x, z]) => plain.at(px(x), px(z)));
  let worst = 0;
  seen.forEach((rgb, q) => rgb.forEach((v, c) => { worst = Math.max(worst, Math.abs(v - (RGBW[q][c] / 255) * reference[q][c])); }));
  check('projector: each quadrant takes its colour, upright and not mirrored', worst < 0.01 && shot.late === 0 && shot.errors === 0,
    { worst, topLeft: seen[0].join(' '), topRight: seen[1].join(' '), bottomLeft: seen[2].join(' ') });
  // Outside the cone nothing, whatever the picture holds.
  check('projector: no light outside the cone', shot.at(px(1.7), px(0))[1] === 0 && shot.at(px(-1.7), px(-1.7))[0] === 0, { at: shot.at(px(1.7), 128).join(' ') });

  // A picture twice as wide as it is high covers the cone's width and half of it in height.
  const wide = await render('wide picture', floorContent([projectorLight(
    { width: 8, height: 4, data: new Uint8Array(128).fill(255) }, SPOT)]));
  check('projector: a wide picture leaves the cone above and below it dark',
    wide.at(px(1.0), px(0))[0] > 0.05 && wide.at(px(0), px(1.0))[0] === 0 && plain.at(px(0), px(1.0))[0] > 0.05,
    { side: wide.at(px(1.0), px(0))[0], below: wide.at(px(0), px(1.0))[0], plainBelow: plain.at(px(0), px(1.0))[0] });

  // sRGB: a byte of 188 is half the light (0.5028 linear).
  const grey = await render('grey picture', floorContent([projectorLight(quadrants([[188, 188, 188], [188, 188, 188], [188, 188, 188], [188, 188, 188]]), SPOT)]));
  const ratio = grey.at(128, 128)[0] / plain.at(128, 128)[0];
  check('projector: the picture is decoded from sRGB', Math.abs(ratio - 0.5029) < 0.02, { ratio });

  // Live setters: a turned direction and a new colour reach the next frame; a set() keeps the picture.
  const moved = await render('set live', floorContent([{ ...projectorLight(quadrants(RGBW), SPOT), name: 'show' } as LightDesc]), {}, (scene) => {
    scene.lights.show.set({ intensity: 3, range: 20 });
    scene.lights.show.position.set(0.5, 2, 0);
  });
  const shifted = moved.at(px(0.5 - 0.5), px(-0.5));
  check('projector: position and set() keep the picture', shifted[0] > 0.05 && shifted[1] < 0.01 && shifted[2] < 0.01 && moved.late === 0,
    { at: shifted.join(' '), late: moved.late });

  // A box over the floor casts into the projected light.
  const cube = box(0.3, 0.3, 0.3);
  const blocker = buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, indices: cube.indices, material: 0 });
  const casting = { ...SPOT, castShadows: true } as const;
  const boxed = floorContent([projectorLight(quadrants(RGBW), casting)], WHITE,
    { meshes: [floorMesh, blocker], statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-0.3, 1, -0.3] }] });
  const shadowed = await render('shadowed', boxed);
  // The box hides the floor at (-0.6, -0.6); the camera looks past the box there.
  check('projector: the light casts shadows', shadowed.at(px(-0.62), px(-0.62))[0] < 0.01 && shot.at(px(-0.62), px(-0.62))[0] > 0.05 && shadowed.late === 0,
    { shadow: shadowed.at(px(-0.62), px(-0.62))[0], open: shot.at(px(-0.62), px(-0.62))[0] });

  // Materials with their own forward texts: a coat, KHR specular, glass, a surface hook. They must compile and light.
  const materials: [string, object, object][] = [
    ['coat', { clearcoat: { strength: 1, roughness: 0.3 } }, {}],
    ['specular', { specular: { strength: 0.5 } }, {}],
    ['glass', { glass: { transmission: 0.5 } }, {}],
    ['hook', { shader: undefined, hook: 'halve' }, { hooks: [{ name: 'halve', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base *= 0.5; return o; }' }] }],
    ['light hook', { hook: 'own' }, { hooks: [{ name: 'own', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color * l.shadow * 0.2; }' }] }],
    ['unlit', { unlit: true }, {}],
  ];
  for (const [name, patch, options] of materials) {
    const error = await refusal(async () => {
      const s = await render(name, floorContent([projectorLight(quadrants(RGBW), SPOT), { ...plainSpot, position: [1, 2, 1] } as LightDesc], { ...WHITE, ...patch }), options);
      const red = s.at(px(-0.5), px(-0.5));
      check(`projector: ${name} material`, red[0] > red[2] * 1.02 || name === 'unlit' ? s.late === 0 && s.errors === 0 : false, { red: red.join(' '), late: s.late, errors: s.errors });
    });
    if (error !== null) check(`projector: ${name} material`, false, { error });
  }
  // A light hook takes the engine's term for one light, with the picture already in its radiance.
  const hooked = await render('light hook', floorContent([projectorLight(quadrants(RGBW), SPOT)], { ...WHITE, hook: 'same' }),
    { hooks: [{ name: 'same', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * l.color * l.shadow; }' }] });
  const hookDiff = diffImages(hooked.pixels, shot.pixels, SIZE, 1);
  check('projector: a light hook sees the picture', hookDiff.pixels === 0 && hooked.late === 0 && hooked.errors === 0,
    { ...hookDiff, late: hooked.late, errors: hooked.errors });
  check('projector: a picture past 512 texels is refused',
    (await refusal(async () => projectorLight({ width: 513, height: 1, data: new Uint8Array(513 * 4) }, SPOT)))?.includes('1 to 512') === true, {});
}
