// The three kinds with ordinary lights in one scene: the clustered walk against the flat one, the slots behind a removed
// shaped light and behind the light data, and what addLight refuses.

import { areaLight, iesLight, parseIes, projectorLight } from '../../src/lights/index.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { check } from '../lifecycle/harness.ts';
import { floorContent, refusal, render, SIZE, WHITE, type Shot } from './common.ts';

const PROFILE = parseIes('IESNA:LM-63-2002\nTILT=NONE\n1 1000 1 4 1 1 2 0 0 0\n1 1 10\n0 20 30 90\n0\n100 100 10 0');
const PICTURE = { width: 2, height: 1, data: new Uint8Array([255, 40, 40, 255, 40, 40, 255, 255]) };

/** `points` small point lights on a ring, so the scene is clustered from 12 local lights on. */
export function ring(points: number): LightDesc[] {
  return Array.from({ length: points }, (_, i) => {
    const a = i / points * 2 * Math.PI;
    return { kind: 'point', position: [1.6 * Math.cos(a), 0.3, 1.6 * Math.sin(a)], range: 1.2, intensity: 0.15, color: [0.3, 1, 0.3] } as LightDesc;
  });
}

export const shaped = (x: number, z: number): LightDesc[] => [
  areaLight({ position: [x - 0.9, 0.7, z - 0.9], direction: [0, -1, 0], width: 0.6, height: 0.3, intensity: 0.6, range: 3 }),
  iesLight(PROFILE, { position: [x + 0.9, 1, z - 0.9], direction: [0, -1, 0], intensity: 0.6, range: 3 }),
  projectorLight(PICTURE, { position: [x, 1.5, z + 0.8], direction: [0, -1, 0], outerAngle: 0.45, intensity: 1.5, range: 4 }),
];

function difference(a: Shot, b: Shot): number {
  let worst = 0;
  for (let i = 0; i < SIZE * SIZE * 4; i++) worst = Math.max(worst, Math.abs(a.pixels[i] - b.pixels[i]));
  return worst;
}

export async function checkMixed(): Promise<void> {
  const lights = [...shaped(0, 0), ...ring(14)];
  const flat = await render('mixed flat', floorContent(lights), { lightCulling: 'flat' });
  const clustered = await render('mixed clustered', floorContent(lights), { lightCulling: 'clustered' });
  check('mixed: clustered shading matches the flat walk', difference(flat, clustered) <= 1 && clustered.late === 0 && clustered.errors === 0,
    { worst: difference(flat, clustered), late: clustered.late, errors: clustered.errors });

  // A removed shaped light leaves its slot to a plain one, which must take nothing of its shape; a light added after the
  // content lights must not land on the light data behind the slots.
  const plain: LightDesc = { kind: 'point', position: [0, 1, 0.8], range: 3, intensity: 0.5 };
  const extra: LightDesc = { kind: 'point', position: [0, 1, 0], range: 2, intensity: 0.3 };
  const expected = await render('mixed swapped, reference', floorContent([...shaped(0, 0).slice(0, 2), plain, extra]));
  let refused = '';
  const swapped = await render('mixed swapped', floorContent(shaped(0, 0)), {}, scene => {
    (scene.lights as unknown as { remove(): void }[])[2].remove();
    scene.addLight(plain);
    scene.addLight(extra);
    try { scene.addLight(shaped(0, 0)[0]); } catch (e) { refused = (e as Error).message; }
  });
  check('mixed: slots after a removal and an addition', difference(expected, swapped) <= 1 && swapped.errors === 0, { worst: difference(expected, swapped), errors: swapped.errors });
  check('mixed: addLight refuses a shaped light', refused.includes('area'), { refused });

  // A material lobe: profiles and pictures light it, an area light is refused at load.
  const cloth = { ...WHITE, sheen: { color: [0.9, 0.5, 0.2] as const, roughness: 0.4 } };
  const lobed = await render('mixed sheen', floorContent(shaped(0, 0).slice(1), cloth));
  const matte = await render('mixed no sheen', floorContent(shaped(0, 0).slice(1)));
  check('mixed: a sheen material under a profile and a picture', difference(lobed, matte) > 0 && lobed.late === 0 && lobed.errors === 0,
    { difference: difference(lobed, matte), late: lobed.late, errors: lobed.errors });
  const message = await refusal(() => render('mixed sheen area', floorContent(shaped(0, 0), cloth)));
  check('mixed: a sheen material refuses an area light', message?.includes('does not shade') === true, { message: String(message) });
}
