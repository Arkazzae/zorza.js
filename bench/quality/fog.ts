// Fog in the quality suite's engines: the one formula the cases state (fit.ts
// FogSpec) and what each reference adapter must give its engine so that the
// engine draws it. Pure, browser-safe (the adapters import it), tested in
// test/bench/quality-fog.test.ts. The facts behind it, with file and line in
// the vendored sources, are in bench/README.md, Fog.

import { toneMapNeutral } from '../../src/render/material-layout.ts';
import type { FogSpec } from './fit.ts';

/** The share of fog colour at distance d: 1 − exp(−(density · d)²) (three.js FogExp2, Babylon.js FOGMODE_EXP2 before its PBR power). */
export const fogFactor = (density: number, d: number): number => 1 - Math.exp(-(density * d) * (density * d));

/**
 * Babylon.js's PBR shader raises its fog visibility exp(−(ρ d)²) to this power before mixing
 * (fogFragment: `#ifdef PBR fog = toLinearSpace(fog)`, which is pow(x, 2.2) unless the engine uses
 * exact sRGB conversions), and decodes the scene's fog colour with the same power
 * (BindFogParameters with linearSpace = true: Color3.toLinearSpaceToRef).
 */
export const BABYLON_PBR_FOG_POWER = 2.2;

/**
 * Scene.fogDensity and Scene.fogColor that make Babylon.js's PBR materials draw `fog`: with density
 * ρ / √2.2 the visibility (exp(−(ρ d)² / 2.2))^2.2 is exactly exp(−(ρ d)²), and a colour stored as
 * c^(1/2.2) decodes to c. Exact sRGB conversions replace the power with the sRGB curve, which no
 * density undoes: refused.
 */
export function babylonFog(fog: FogSpec, exactSrgb: boolean): { density: number; color: [number, number, number] } {
  if (exactSrgb) throw new Error('Babylon.js with useExactSrgbConversions: its PBR fog factor goes through the sRGB curve, which no density undoes');
  const p = BABYLON_PBR_FOG_POWER;
  return { density: fog.density / Math.sqrt(p), color: fog.color.map((c) => Math.pow(Math.max(c, 0), 1 / p)) as [number, number, number] };
}

/**
 * The linear colour three.js's WebGLRenderer needs so that a fully fogged surface shows what it
 * shows in WebGPURenderer under Khronos PBR Neutral at exposure 1. WebGLRenderer mixes fog after
 * tone mapping and the sRGB encode, with the fog colour converted to the output colour space
 * (WebGLMaterials refreshFogUniforms, getUnlitUniformColorSpace); WebGPURenderer mixes it before
 * tone mapping, so its fully fogged surface is Neutral(colour). Given Neutral(colour), the two agree
 * at no fog and at full fog, and differ in between by where they mix alone.
 */
export function webglHorizonColor(fog: FogSpec): [number, number, number] {
  const t = toneMapNeutral(new Float64Array(3), fog.color[0], fog.color[1], fog.color[2]);
  return [Math.min(Math.max(t[0], 0), 1), Math.min(Math.max(t[1], 0), 1), Math.min(Math.max(t[2], 0), 1)];
}

/** One line for the adapters' notes and the report. */
export const describeFog = (fog: FogSpec): string =>
  `exp2 fog, density ${fog.density} per unit, linear colour (${fog.color.map((c) => c.toFixed(3)).join(', ')})${fog.exempt?.length ? `, without fog: ${fog.exempt.join(', ')}` : ''}`;
