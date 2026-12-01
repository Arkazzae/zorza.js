// The quality suite's fog cases (bench/quality/fog.ts, fit.ts copies, models.ts):
// the copies at depth, the fog each reference adapter gives its engine, and the
// cases in the model list. No model file is read: the two models' declared
// bounds at the pinned commit are written out below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TIME, boundsOfCopies, copyOffsets, fitCamera, fitScene, readGlb, viewDepth, type Bounds, type CameraSpec, type FogSpec } from '../../bench/quality/fit.ts';
import { BABYLON_PBR_FOG_POWER, babylonFog, describeFog, fogFactor, webglHorizonColor } from '../../bench/quality/fog.ts';
import { MODELS, fileOf } from '../../bench/quality/models.ts';
import { OTHER_QUALITY_ENGINES, QUALITY_ENGINES, qualityEngines } from '../../bench/quality/suite.ts';
import { toneMapNeutral } from '../../src/render/post-tonemap.ts';

/** A GLB holding one mesh whose POSITION accessor declares this box: all sceneBounds reads. */
function boxGlb(b: Bounds, extra: Record<string, unknown> = {}): Uint8Array {
  const text = JSON.stringify({ accessors: [{ componentType: 5126, type: 'VEC3', count: 8, min: b.min, max: b.max }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }], ...extra });
  const json = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4, ' '));
  const out = new Uint8Array(20 + json.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, json.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  return out;
}

/** The declared POSITION bounds of the models the fog cases draw, at the pinned commit (fit.ts sceneBounds of each file). */
const BOUNDS: Record<string, Bounds> = {
  AlphaBlendModeTest: { min: [-4.300000190734863, -0.10000002384185791, -0.75], max: [4.300000190734863, 2.2995333671569824, 0.550000011920929] },
  UnlitTest: { min: [-2.2, -1, -1], max: [2.2, 1, 1] },
};
/** The suite's default picture, 1280×960. */
const ASPECT = 4 / 3;

const centre = (b: Bounds, t: readonly number[] = [0, 0, 0]): number[] => [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2 + t[k]);
const corners = (b: Bounds, t: readonly number[]): number[][] =>
  Array.from({ length: 8 }, (_, k) => [(k & 1 ? b.max[0] : b.min[0]) + t[0], (k & 2 ? b.max[1] : b.min[1]) + t[1], (k & 4 ? b.max[2] : b.min[2]) + t[2]]);
/** Height of a point on the screen, as a share of the half-frame (−1 bottom, 1 top). */
function screenY(c: CameraSpec, p: number[]): number {
  const back = [c.eye[0] - c.target[0], c.eye[1] - c.target[1], c.eye[2] - c.target[2]];
  const l = Math.hypot(back[0], back[1], back[2]);
  const b = back.map((v) => v / l);
  const r = [b[2], 0, -b[0]], rl = Math.hypot(r[0], r[2]);
  const right = r.map((v) => v / rl);
  const up = [b[1] * right[2] - b[2] * right[1], b[2] * right[0] - b[0] * right[2], b[0] * right[1] - b[1] * right[0]];
  const d = [p[0] - c.eye[0], p[1] - c.eye[1], p[2] - c.eye[2]];
  return (d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) / (viewDepth(c, p) * Math.tan(c.fovY / 2));
}

test('copyOffsets: the first copy where the file puts it, each next one spacing diameters further along the horizontal view direction', () => {
  const b: Bounds = { min: [-1, -2, -2], max: [1, 2, 2] }; // diameter 6
  assert.deepEqual(copyOffsets(b, { count: 1, spacing: 2 }, 0), [[0, 0, 0]]);
  const front = copyOffsets(b, { count: 3, spacing: 1.5 }, 0);
  for (const [k, t] of front.entries()) {
    assert.ok(Math.abs(t[0]) < 1e-12 && t[1] === 0 && Math.abs(t[2] + 9 * k) < 1e-9, `copy ${k} at ${t}`);
  }
  // Yaw 90 looks from +X towards −X: the copies recede along −X, still on one level.
  const side = copyOffsets(b, { count: 2, spacing: 1 }, 90);
  assert.ok(Math.abs(side[1][0] + 6) < 1e-9 && side[1][1] === 0 && Math.abs(side[1][2]) < 1e-9, `${side[1]}`);
  assert.throws(() => copyOffsets(b, { count: 0, spacing: 1 }), /count/);
  assert.throws(() => copyOffsets(b, { count: 2.5, spacing: 1 }), /count/);
  assert.throws(() => copyOffsets(b, { count: 2, spacing: 0 }), /spacing/);
  assert.deepEqual(boundsOfCopies(b, [[0, 0, 0], [0, 0, -9]]), { min: [-1, -2, -11], max: [1, 2, 2] });
});

test('fitScene with copies: camera and lights hold every copy, the scene carries their offsets, an animated model is refused', () => {
  const b: Bounds = { min: [-1, 0, -0.5], max: [1, 1, 0.5] };
  const s = fitScene(readGlb(boxGlb(b)), ASPECT, [0, 15], 0, DEFAULT_TIME, { count: 3, spacing: 1.5 });
  assert.equal(s.copies?.length, 3);
  assert.deepEqual(s.bounds, boundsOfCopies(b, s.copies!));
  assert.deepEqual(s.camera, fitCamera(s.bounds, ASPECT, 0, 15));
  const depths = s.copies!.map((t) => viewDepth(s.camera, centre(b, t)));
  assert.ok(depths[0] < depths[1] && depths[1] < depths[2], `depths ${depths}`);
  for (const t of s.copies!) for (const p of corners(b, t)) assert.ok(viewDepth(s.camera, p) > s.camera.near && viewDepth(s.camera, p) < s.camera.far);
  // Without copies the scene is what it was.
  assert.equal('copies' in fitScene(readGlb(boxGlb(b)), ASPECT, [0, 15]), false);
  const times = { componentType: 5126, type: 'SCALAR', count: 2, min: [0], max: [1] };
  const animated = boxGlb(b, { accessors: [{ componentType: 5126, type: 'VEC3', count: 8, min: b.min, max: b.max }, times], animations: [{ samplers: [{ input: 1, output: 1 }], channels: [] }] });
  assert.throws(() => fitScene(readGlb(animated), ASPECT, [0, 15], 0, DEFAULT_TIME, { count: 2, spacing: 1 }), /animated or skinned/);
});

test('viewDepth is the distance along the view axis, not from the eye', () => {
  const c: CameraSpec = { eye: [0, 0, 10], target: [0, 0, 0], fovY: 0.5, near: 1, far: 20 };
  assert.equal(viewDepth(c, [0, 0, 0]), 10);
  assert.equal(viewDepth(c, [3, 4, 0]), 10);
});

test('fogFactor is 1 − exp(−(density · d)²)', () => {
  assert.equal(fogFactor(0.1, 0), 0);
  assert.ok(Math.abs(fogFactor(0.1, 10) - (1 - Math.exp(-1))) < 1e-15);
  assert.ok(Math.abs(fogFactor(Math.sqrt(Math.LN2), 1) - 0.5) < 1e-15);
  assert.ok(fogFactor(1, 50) === 1);
});

test('babylonFog undoes the PBR shader\'s power on the visibility and the colour, and refuses exact sRGB conversions', () => {
  const fog: FogSpec = { color: [0.25, 0.3, 0.38], density: 0.027 };
  const b = babylonFog(fog, false);
  for (const d of [0, 1, 7.5, 22, 35, 48, 120]) {
    // Babylon.js: visibility = exp(−(ρ_B d)²), raised to 2.2, then mix(fogColour, colour, visibility).
    const visibility = Math.pow(Math.exp(-(b.density * d) * (b.density * d)), BABYLON_PBR_FOG_POWER);
    assert.ok(Math.abs(1 - visibility - fogFactor(fog.density, d)) < 1e-14, `d ${d}`);
  }
  // Scene.fogColor goes through Color3.toLinearSpaceToRef (pow 2.2) for PBR materials.
  b.color.forEach((c, k) => assert.ok(Math.abs(Math.pow(c, BABYLON_PBR_FOG_POWER) - fog.color[k]) < 1e-15));
  assert.throws(() => babylonFog(fog, true), /sRGB/);
});

test('webglHorizonColor is the fog colour tone-mapped as WebGPURenderer tone-maps a fully fogged surface', () => {
  const fog: FogSpec = { color: [0.25, 0.3, 0.38], density: 1 };
  assert.deepEqual(webglHorizonColor(fog), [...toneMapNeutral(new Float64Array(3), 0.25, 0.3, 0.38)]);
  for (const c of webglHorizonColor({ color: [40, 0, 0.5], density: 1 })) assert.ok(c >= 0 && c <= 1);
  assert.match(describeFog({ ...fog, exempt: ['A', 'B'] }), /density 1 per unit, linear colour \(0\.250, 0\.300, 0\.380\), without fog: A, B/);
});

test('the fog cases: listed models drawn three times at depth, light, middle and heavy fog on the three copies, each copy above the one in front', () => {
  const fogged = MODELS.filter((m) => m.fog);
  assert.ok(fogged.length >= 2, 'fog cases');
  const features = new Set<string>();
  for (const m of MODELS.filter((x) => x.model || x.fog || x.copies)) {
    assert.ok(!m.calibration, `${m.name}: a case with copies or fog is not a calibration model`);
    const own = MODELS.find((x) => x.name === m.model);
    if (m.model) assert.ok(own && !own.model, `${m.name}: draws ${m.model}, which must be a listed model of its own`);
    // Copies side by side are the per-axis scale cases' (test/bench/quality-scale.test.ts); fog is only on copies at depth.
    if (m.copies?.layout === 'across') {
      assert.ok(!m.fog, `${m.name}: fog on copies side by side`);
      continue;
    }
    const b = BOUNDS[fileOf(m)];
    assert.ok(b, `${m.name}: bounds of ${fileOf(m)} written out in this test`);
    assert.ok(m.copies && m.copies.count === 3, `${m.name}: three copies`);
    const s = fitScene(readGlb(boxGlb(b)), ASPECT, m.view, 0, DEFAULT_TIME, m.copies);
    // Each copy shows above the one in front of it: the bottom of its box above the top of the nearer one's.
    for (let k = 1; k < s.copies!.length; k++) {
      const lower = Math.max(...corners(b, s.copies![k - 1]).map((p) => screenY(s.camera, p)));
      const upper = Math.min(...corners(b, s.copies![k]).map((p) => screenY(s.camera, p)));
      assert.ok(upper > lower, `${m.name}: copy ${k} (bottom ${upper.toFixed(3)}) overlaps copy ${k - 1} (top ${lower.toFixed(3)})`);
    }
    if (!m.fog) continue;
    features.add(m.feature);
    const f = s.copies!.map((t) => fogFactor(m.fog!.density, viewDepth(s.camera, centre(b, t))));
    assert.ok(f[0] >= 0.2 && f[0] <= 0.4, `${m.name}: near copy fog ${f[0].toFixed(3)}`);
    assert.ok(f[1] >= 0.45 && f[1] <= 0.7, `${m.name}: middle copy fog ${f[1].toFixed(3)}`);
    assert.ok(f[2] >= 0.65, `${m.name}: far copy fog ${f[2].toFixed(3)}`);
    for (const c of m.fog.color) assert.ok(c >= 0 && c <= 1, `${m.name}: linear fog colour ${m.fog.color}`);
  }
  assert.deepEqual([...features], ['fog']);
  // Opaque, blended, masked and unlit materials are fogged, and one material is drawn without fog.
  assert.ok(fogged.some((m) => m.model === 'AlphaBlendModeTest' && m.fog?.exempt?.length === 1));
  assert.ok(fogged.some((m) => m.model === 'UnlitTest'));
  // The same placement without fog is the control.
  assert.ok(MODELS.some((m) => !m.fog && m.model === 'AlphaBlendModeTest' && m.copies));
});

test('qualityEngines: the suite\'s references unless a run names two others the page can draw', () => {
  assert.deepEqual(qualityEngines(), QUALITY_ENGINES);
  assert.deepEqual(qualityEngines(['three-webgpu', 'three-webgl']), ['zorza', 'three-webgpu', 'three-webgl']);
  assert.ok(OTHER_QUALITY_ENGINES.includes('three-webgl') && !QUALITY_ENGINES.includes('three-webgl'), 'WebGLRenderer is not a reference');
  assert.throws(() => qualityEngines(['three-webgpu']), /two different engines/);
  assert.throws(() => qualityEngines(['three-webgpu', 'three-webgpu']), /two different engines/);
  assert.throws(() => qualityEngines(['three-webgpu', 'playcanvas-webgpu']), /two different engines/);
  assert.throws(() => qualityEngines(['zorza', 'three-webgpu']), /two different engines/);
});
