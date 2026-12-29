// withDecay: a lamp of another fall-off is intensity / distance^decay inside the window of its range. A lamp of decay k
// with intensity B·h^k therefore gives, h metres away, what a lamp of the square gives there with B·h², to the level:
// every case below is one such pair, on a surface, in fog and on a lit particle, and a lamp h beyond its range is dark.

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { iesLight, parseIes, projectorLight, withDecay } from '../../src/lights/index.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { check } from '../lifecycle/harness.ts';
import { floorContent, floorMesh, refusal, render, SIZE, WHITE, type Shot } from './common.ts';
import { ring } from './mixed.ts';

const PROFILE = parseIes('IESNA:LM-63-2002\nTILT=NONE\n1 1000 1 4 1 1 2 0 0 0\n1 1 10\n0 20 30 90\n0\n100 100 10 0');
const PICTURE = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };
const DOWN: [number, number, number] = [0, -1, 0];
/** The radiance the pairs aim at, under a white floor's 0.8 / π. */
const B = 2;
const RANGE = 3;

const centre = (s: Shot): number => s.pixels[(SIZE / 2 * SIZE + SIZE / 2) * 4];
const worst = (a: Shot, b: Shot): number => a.pixels.reduce((m, v, i) => Math.max(m, Math.abs(v - b.pixels[i])), 0);

type Lamp = (height: number, intensity: number) => LightDesc;
const LAMPS: Record<string, Lamp> = {
  point: (h, intensity) => ({ kind: 'point', position: [0, h, 0], range: RANGE, intensity }),
  spot: (h, intensity) => ({ kind: 'spot', position: [0, h, 0], direction: DOWN, innerAngle: 0.5, outerAngle: 0.8, range: RANGE, intensity }),
  profile: (h, intensity) => iesLight(PROFILE, { position: [0, h, 0], direction: DOWN, range: RANGE, intensity }),
  picture: (h, intensity) => projectorLight(PICTURE, { position: [0, h, 0], direction: DOWN, outerAngle: 0.6, range: RANGE, intensity }),
};

async function surfaces(): Promise<void> {
  for (const [name, lamp] of Object.entries(LAMPS)) {
    // Five distances, the last beyond the range; 1 m takes the same intensity for both.
    const heights = name === 'point' || name === 'spot' ? [0.1, 0.5, 1, 2, 3.5] : [0.5, 2];
    for (const h of heights) {
      const k = 1.54;
      const square = await render(`${name} square ${h}`, floorContent([lamp(h, B * h * h)]));
      const other = await render(`${name} decay ${h}`, floorContent([withDecay(lamp(h, B * h ** k), k)]));
      const want = centre(square), got = centre(other);
      check(`decay: a ${name} lamp at ${h} m`, Math.abs(want - got) <= 1 && (h > RANGE ? got === 0 : got > 60) && other.errors === 0 && other.late === 0,
        { want, got, errors: other.errors, late: other.late });
    }
  }
  for (const k of [1, 4]) {
    const square = await render(`point square, decay ${k}`, floorContent([LAMPS.point(0.5, B * 0.25)]));
    const other = await render(`point decay ${k}`, floorContent([withDecay(LAMPS.point(0.5, B * 0.5 ** k), k)]));
    check(`decay: ${k} at 0.5 m`, Math.abs(centre(square) - centre(other)) <= 1 && centre(other) > 60, { want: centre(square), got: centre(other) });
  }
}

/** A lamp of another decay that gives no light leaves every ordinary one as it was, to the bit. */
async function others(): Promise<void> {
  const ordinary: LightDesc[] = [...ring(14), LAMPS.spot(1.2, 0.8)];
  const dark = withDecay(LAMPS.point(0.7, 0), 1.2);
  for (const lightCulling of ['flat', 'clustered'] as const) {
    const without = await render(`ordinary ${lightCulling}`, floorContent(ordinary), { lightCulling });
    const beside = await render(`ordinary beside decay ${lightCulling}`, floorContent([...ordinary, dark]), { lightCulling });
    check(`decay: ordinary lamps are unchanged, ${lightCulling}`, worst(without, beside) === 0 && beside.errors === 0, { worst: worst(without, beside), errors: beside.errors });
  }
}

async function live(): Promise<void> {
  const to = { innerAngle: 0.1, outerAngle: 0.3, range: 2.5 };
  const declared = await render('decay spot, declared', floorContent([withDecay({ ...LAMPS.spot(1, B), ...to } as LightDesc, 1.54)]));
  let refused = '';
  const set = await render('decay spot, set', floorContent([withDecay(LAMPS.spot(1, B), 1.54)]), {}, scene => {
    scene.lights[0].set(to);
    try { scene.lights[0].set({ decay: 1 } as never); } catch (e) { refused = (e as Error).message; }
  });
  check('decay: a spot takes a new cone and range after load', worst(declared, set) === 0 && set.errors === 0, { worst: worst(declared, set), errors: set.errors });
  check('decay: set refuses decay by name', refused.includes('decay'), { refused });
  const message = await refusal(() => render('decay, addLight', floorContent([]), {}, scene => { scene.addLight(withDecay(LAMPS.point(1, 1), 1.5)); }));
  check('decay: addLight refuses such a lamp', message !== null, { message: String(message) });
}

/** A light hook is given the lamp's light with its fall-off in `light.color`. */
async function hooked(): Promise<void> {
  const own = { ...WHITE, hook: 'own' };
  const options = { hooks: [{ name: 'own', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color * l.shadow * 0.2; }' }] };
  const square = await render('hooked, square', floorContent([LAMPS.point(0.5, B * 0.25)], own), options);
  const other = await render('hooked, decay', floorContent([withDecay(LAMPS.point(0.5, B * 0.5 ** 1.54), 1.54)], own), options);
  check('decay: a light hook', centre(square) > 40 && Math.abs(centre(square) - centre(other)) <= 1 && other.errors === 0, { want: centre(square), got: centre(other), errors: other.errors });
}

async function shadows(): Promise<void> {
  const cube = box(0.3, 0.05, 0.3);
  const block = buildMesh({ name: 'block', positions: cube.positions, normals: cube.normals, indices: cube.indices });
  const lamps: Record<string, LightDesc> = {
    point: { kind: 'point', position: [1, 1, 0], range: 4, intensity: 2 },
    spot: { kind: 'spot', position: [1, 1, 0], direction: [-1, -1, 0], innerAngle: 0.5, outerAngle: 0.7, range: 4, intensity: 2 },
  };
  for (const [name, lamp] of Object.entries(lamps)) {
    const content = (castShadows: boolean) => ({ meshes: [floorMesh, block], materials: [WHITE], statics: [{ mesh: 0 }, { mesh: 1, position: [0.5, 0.5, 0] as [number, number, number] }],
      lights: [withDecay({ ...lamp, castShadows } as LightDesc, 1.54)] });
    const open = await render(`decay ${name}, open`, content(false)), shaded = await render(`decay ${name}, shadowed`, content(true));
    check(`decay: a ${name} lamp casts its shadow`, centre(open) > 60 && centre(shaded) < centre(open) / 4 && shaded.errors === 0,
      { open: centre(open), shaded: centre(shaded), errors: shaded.errors });
  }
}

/** Fog and a lit particle, a small way across, h metres from the lamp. */
async function media(): Promise<void> {
  const h = 2.5, k = 1.2;
  const black = { ...WHITE, color: [0, 0, 0] as const };
  const lamps = (lamp: LightDesc) => floorContent([lamp], black);
  const at = (intensity: number): LightDesc => ({ kind: 'point', position: [h, 0.2, 0], range: 6, intensity });
  const size = { width: 8, height: 8, depth: 8 };
  const fog = { volumes: [{ size, position: [0, 0.2, 0] as const, halfSize: [0.2, 0.15, 0.2] as const, localLights: true,
    medium: { scattering: [1, 1, 1] as const, extinction: 1 }, density: new Uint8Array(512).fill(255) }] };
  const particles = { particles: [{ name: 'puff', capacity: 4, life: 200, size: 0.8, lit: true }] };
  const puff = (scene: Parameters<NonNullable<Parameters<typeof render>[3]>>[0]) => { scene.addEmitter('puff', { position: [0, 0.2, 0] }).burst(1); };
  for (const [name, options, intensity, emit] of [['fog', fog, 3, undefined], ['a lit particle', particles, 0.5, puff]] as const) {
    const square = await render(`${name}, square`, lamps(at(intensity * h * h)), options, emit);
    const other = await render(`${name}, decay`, lamps(withDecay(at(intensity * h ** k), k)), options, emit);
    const plain = await render(`${name}, not scaled`, lamps(withDecay(at(intensity * h * h), k)), options, emit);
    check(`decay: ${name}`, centre(square) > 40 && Math.abs(centre(square) - centre(other)) <= 2 && centre(plain) > centre(square) + 8 && other.errors === 0,
      { want: centre(square), got: centre(other), unscaled: centre(plain), errors: other.errors });
  }
}

export async function checkDecay(): Promise<void> {
  await surfaces();
  await others();
  await live();
  await hooked();
  await shadows();
  await media();
}
