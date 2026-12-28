// Rectangular area lights: the floor under a rectangle, seen from straight above, against a numerical integration of
// the engine's BRDF over the same rectangle (400 × 400 samples) at probe points; then one-sided and two-sided, a light
// partly below the horizon, live setters and materials with their own forward texts.

import { areaLight, type AreaLightOptions } from '../../src/lights/index.ts';
import { DIELECTRIC_F0 } from '../../src/core/assert.ts';
import * as brdf from '../../src/render/material-layout.ts';
import { check } from '../lifecycle/harness.ts';
import { floorContent, refusal, render, WHITE, SIZE, world, type Shot } from './common.ts';

type V3 = [number, number, number];

const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** The radiance the floor at (x, 0, z), seen from above, takes from the light, summed over `n`² patches of it. */
export function integrate(o: AreaLightOptions, material: { color: number; roughness: number; metallic: number }, x: number, z: number, n = 200): number {
  const f = unit([...Array.from(o.direction)] as V3);
  let r = unit(cross(f, [...Array.from(o.up ?? [0, 0, -1])] as V3));
  const u = cross(r, f);
  r = unit(r);
  const N: V3 = [0, 1, 0], V: V3 = [0, 1, 0];
  const a = material.roughness * material.roughness;
  const f0 = DIELECTRIC_F0 + (material.color - DIELECTRIC_F0) * material.metallic;
  const diffuse = material.color * (1 - material.metallic);
  const ms = brdf.energyCompensation(f0, brdf.specularAlbedo(1, material.roughness));
  const c = o.position;
  const area = o.width * o.height, radiance = (o.intensity ?? 1) / area;
  const d2 = (c[0] - x) ** 2 + c[1] ** 2 + (c[2] - z) ** 2;
  const window = Math.max(0, 1 - (d2 / o.range ** 2) ** 2);
  let sum = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const s = ((i + 0.5) / n - 0.5) * o.width, t = ((j + 0.5) / n - 0.5) * o.height;
    const p: V3 = [c[0] + r[0] * s + u[0] * t - x, c[1] + r[1] * s + u[1] * t, c[2] + r[2] * s + u[2] * t - z];
    const l2 = dot(p, p), L = unit(p);
    let cosine = -dot(f, L);
    if (o.twoSided === true) cosine = Math.abs(cosine);
    const NoL = dot(N, L);
    if (NoL <= 0 || cosine <= 0) continue;
    const H = unit([L[0] + V[0], L[1] + V[1], L[2] + V[2]]);
    const NoH = dot(N, H), VoH = dot(V, H), w = brdf.schlickWeight(VoH);
    const spec = (f0 + (1 - f0) * w) * brdf.distributionGgx(NoH, a) * brdf.visibilitySmithGgxCorrelated(1, NoL, a) * ms;
    const diff = (1 - DIELECTRIC_F0) * (1 - w) * diffuse / Math.PI;
    sum += (spec + diff) * NoL * cosine * (area / (n * n)) / l2;
  }
  return sum * radiance * window * window;
}

const PROBES: readonly (readonly [number, number])[] = [[128, 128], [180, 128], [128, 190], [70, 80], [220, 220], [30, 128]];

/** The largest difference from the integration at the probe pixels, in linear units, and relative to the larger value. */
function compare(shot: Shot, o: AreaLightOptions, material: { color: number; roughness: number; metallic: number }): { worst: number; relative: number; values: string } {
  let worst = 0, relative = 0, values = '';
  for (const [px, pz] of PROBES) {
    const expected = integrate(o, material, world(px), world(pz));
    const seen = shot.at(px, pz)[0];
    if (expected > 0.97) continue;
    const e = Math.abs(seen - expected);
    worst = Math.max(worst, e);
    if (expected > 0.02) relative = Math.max(relative, e / expected);
    values += `${seen.toFixed(3)}/${expected.toFixed(3)} `;
  }
  return { worst, relative, values };
}

const BASE: AreaLightOptions = { position: [0, 1.2, 0], direction: [0, -1, 0], width: 1.2, height: 0.6, intensity: 2, range: 40 };

export async function checkArea(): Promise<void> {
  const CASES: readonly [string, Partial<AreaLightOptions>, number, number, number, number][] = [
    // name, light, roughness, metallic, the bound on the relative error at the probes, and on the absolute one
    ['matte', {}, 1, 0, 0.05, 0.01],
    ['glossy', {}, 0.5, 0, 0.1, 0.015],
    ['metal 0.25', { intensity: 0.4 }, 0.25, 1, 0.2, 0.05],
    ['metal 0.6', {}, 0.6, 1, 0.2, 0.04],
    ['tilted below', { position: [-1.2, 0.2, 0], direction: [1, 0, 0], up: [0, 1, 0], width: 1, height: 1 }, 1, 0, 0.08, 0.01],
    ['two-sided', { position: [0, 0.5, 0], direction: [1, 0, 0], up: [0, 1, 0], twoSided: true, width: 1, height: 0.6 }, 1, 0, 0.08, 0.01],
  ];
  for (const [name, patch, roughness, metallic, relativeBound, bound] of CASES) {
    const light = { ...BASE, ...patch };
    const material = { color: 0.8, roughness, metallic };
    const shot = await render(`area ${name}`, floorContent([areaLight(light)], { ...WHITE, roughness, metallic }));
    const result = compare(shot, light, material);
    check(`area: ${name} against the integration`, result.worst <= bound && result.relative <= relativeBound && shot.late === 0 && shot.errors === 0,
      { ...result, late: shot.late, errors: shot.errors });
  }

  // One-sided: the floor behind the light is dark, and lit from a two-sided one as much as in front.
  const side: AreaLightOptions = { ...BASE, position: [0, 0.5, 0], direction: [1, 0, 0], up: [0, 1, 0], width: 1, height: 0.6 };
  const one = await render('area one side', floorContent([areaLight(side)]));
  const two = await render('area both sides', floorContent([areaLight({ ...side, twoSided: true })]));
  const front = two.at(SIZE / 2 + 40, SIZE / 2)[0], back = two.at(SIZE / 2 - 41, SIZE / 2)[0];
  check('area: one side is dark behind, two sides are alike', one.at(SIZE / 2 - 41, SIZE / 2)[0] === 0 && one.at(SIZE / 2 + 40, SIZE / 2)[0] > 0.02 && Math.abs(front - back) < 0.006,
    { behind: one.at(SIZE / 2 - 41, SIZE / 2)[0], front, back });

  // A panel wholly behind the floor's plane, on the mirror side of a grazing view of rough metal: nothing may light
  // it. The fitted highlight reaches below the horizon unless the rectangle is clipped there first. Raised above the
  // floor, the same panel shows.
  const behind: AreaLightOptions = { position: [-1.5, -0.55, 0], direction: [1, 0, 0], up: [0, 1, 0], width: 2, height: 1, intensity: 8, range: 40 };
  const metal = { ...WHITE, color: [0.9, 0.9, 0.9] as const, roughness: 0.4, metallic: 1 };
  const view = [2.4, 0.8, 0] as const;
  const brightest = (shot: Shot): number => shot.pixels.reduce((most, v, i) => i % 4 === 3 ? most : Math.max(most, v), 0);
  const under = await render('area behind the floor', floorContent([areaLight(behind)], metal), {}, undefined, view);
  const over = await render('area above the floor', floorContent([areaLight({ ...behind, position: [-1.5, 0.55, 0] })], metal), {}, undefined, view);
  check('area: a panel behind the surface lights it with nothing', brightest(under) === 0 && brightest(over) > 100 && under.late === 0 && under.errors === 0,
    { behind: brightest(under), above: brightest(over), errors: under.errors });

  const moved: AreaLightOptions = { ...BASE, position: [0.6, 1.2, 0], intensity: 3 };
  const live = await render('area set live', floorContent([areaLight({ ...BASE, name: 'panel' })]), {}, (scene) => {
    scene.lights.panel.set({ intensity: 3 });
    scene.lights.panel.position.set(0.6, 1.2, 0);
  });
  const moveResult = compare(live, moved, { color: 0.8, roughness: 1, metallic: 0 });
  check('area: live position and intensity', moveResult.relative < 0.05 && live.late === 0, { ...moveResult });

  // Materials with their own forward texts: they must compile, take the light, and the coat must add its highlight.
  const options: AreaLightOptions = { ...BASE, intensity: 1.5 };
  const coat = { color: [0.02, 0.02, 0.02] as const, roughness: 1 };
  const bare = await render('area dark', floorContent([areaLight(options)], { ...WHITE, ...coat }));
  const coated = await render('area coat', floorContent([areaLight(options)], { ...WHITE, ...coat, clearcoat: { strength: 1, roughness: 0.3 } }));
  check('area: a clear coat shows the rectangle', coated.at(128, 128)[0] > bare.at(128, 128)[0] + 0.02 && coated.late === 0 && coated.errors === 0,
    { coated: coated.at(128, 128)[0], bare: bare.at(128, 128)[0], errors: coated.errors });
  const specular = await render('area specular', floorContent([areaLight(options)], { ...WHITE, roughness: 0.4, specular: { strength: 0 } }));
  const full = await render('area no specular', floorContent([areaLight(options)], { ...WHITE, roughness: 0.4 }));
  // With no specular the dielectric keeps its whole diffuse part and loses the highlight.
  const expected = 0.8 / 0.96 / 0.8 * integrate(options, { color: 0.8, roughness: 1, metallic: 0 }, world(30), world(128)) * 0.8;
  check('area: KHR specular 0 leaves the diffuse part alone', Math.abs(specular.at(30, 128)[0] - expected) < 0.012 && specular.at(128, 128)[0] < full.at(128, 128)[0],
    { seen: specular.at(30, 128)[0], expected, centre: specular.at(128, 128)[0], with: full.at(128, 128)[0] });
  const glass = await render('area glass', floorContent([areaLight(options)], { ...WHITE, glass: { transmission: 0.5 } }));
  check('area: glass', glass.at(128, 128)[0] > 0.01 && glass.late === 0 && glass.errors === 0, { centre: glass.at(128, 128)[0] });

  const shadow = await refusal(() => render('refused', floorContent([{ ...areaLight(BASE), castShadows: true } as ReturnType<typeof areaLight>])));
  check('area: a shadow option is refused', shadow?.includes('casts no shadows') === true, { message: String(shadow) });
  const hook = await refusal(() => render('refused', floorContent([areaLight(BASE)], { ...WHITE, hook: 'own' }),
    { hooks: [{ name: 'own', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color; }' }] }));
  check('area: a light hook is refused', hook?.includes('cannot call') === true, { message: String(hook) });
}
