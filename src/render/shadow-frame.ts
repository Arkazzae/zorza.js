// Camera fitting, caster culling and atlas updates shared by the two backends.
// Shadow views are fixed at scene build. A light added later cannot request a new view.
import * as mat4 from '../core/math/mat4.ts';
import { fail } from '../core/assert.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import type { QualityKnobs } from './quality.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { createDrawList, pushDraw } from './draw-list.ts';
import { IDENTITY_JOINTS, type DynamicSet, type MeshArena } from './dynamic-draws.ts';
import { F_CASCADE_INFO, F_CASCADE_SPLITS, F_SHADOW_ATLAS, F_SHADOW_MATRICES, F_SHADOW_PARAMS, F_SHADOW_RECTS, F_TIME, MAX_CASCADES, MAX_SHADOW_VIEWS } from './material-layout.ts';
import { INSTANCE_FLOATS, I_JOINT_OFFSET, I_MATERIAL, TRANSFORM_FLOATS } from './instance-layout.ts';
import { SHADOW_VIEW_HOOK, SHADOW_VIEW_PROJECTION } from './material-layout.ts';
import { LIGHT_DIRECTIONAL, LIGHT_POINT, writeShadowWord, LIGHT_FLOATS, L_COLOR, L_DIR, L_INFO, L_POS, type LightList } from './lights.ts';
import { LAYOUT_SKINNED } from './meshes.ts';
import { allocateAtlas, createCascadeFit, atlasTransform, cascadeSplits, fitCascade, orthoBoxDepths, pointFaceMatrix, spotShadowMatrix } from './shadow-math.ts';
import { POSE, SHADOW_CASCADE, SHADOW_SPOT, SHADOW_POINT, SHADOW_DEFAULTS, VIEW_STRIDE, type LightEntry, type ShadowViews } from './shadow-views.ts';
import { SIGN_F, SIGN_HI, SIGN_I } from './sign-bits.ts';

function shadowOf(d: LightDesc | null): NonNullable<LightDesc['shadow']> {
  return d?.shadow ?? {};
}

/** The settings Light.set takes: what goes into a view's matrix and uniforms. The rest sizes the atlas or the cascades. */
const TUNABLE: readonly string[] = ['near', 'normalBias', 'depthBias', 'moveThreshold'];
const SIZING: readonly string[] = ['resolution', 'cascades', 'distance', 'split', 'blend', 'fixedSphere'];

function tune(lights: LightList, i: number, next: object): NonNullable<LightDesc['shadow']> {
  const name = lights.descs[i]?.name;
  const what = name === undefined ? `light ${i}` : `light '${name}'`;
  if (next === null || typeof next !== 'object') fail(`${what}: shadow must be an object of ${TUNABLE.join(', ')}`);
  const merged: Record<string, unknown> = { ...lights.descs[i]?.shadow };
  for (const [key, value] of Object.entries(next)) {
    if (SIZING.includes(key)) fail(`${what}: shadow.${key} sizes the shadow atlas, which is made with the scene; give it in the light's description and make the scene again`);
    if (!TUNABLE.includes(key)) fail(`${what}: unknown shadow field '${key}'; set takes ${TUNABLE.join(', ')}`);
    if (lights.kind[i] === LIGHT_DIRECTIONAL && (key === 'near' || key === 'moveThreshold')) fail(`${what}: shadow.${key} is for spot and point lights`);
    if (value === undefined) continue;
    if (!(Number.isFinite(value) && (key !== 'near' || (value as number) > 0))) fail(`${what}: shadow.${key} must be ${key === 'near' ? 'positive' : 'a finite number'}`);
    merged[key] = value;
  }
  return merged as NonNullable<LightDesc['shadow']>;
}

/**
 * A light's shadow settings changed (Light.set), or its views moved to another light (zorzajs/shadow-slots, which
 * leaves e.shadow null): writes them into the views. A new near plane or a move draws them anew, static casters
 * included; a cascade has neither, and takes its biases at once.
 */
function retune(sys: ShadowViews, e: LightEntry, s: LightDesc['shadow']): void {
  const moved = e.shadow === null;
  const near = Math.fround(s?.near ?? SHADOW_DEFAULTS.near);
  e.shadow = s;
  for (let v = e.first; v < e.first + e.count; v++) {
    const redraw = e.kind !== SHADOW_CASCADE && (moved || near !== sys.near[v]);
    sys.near[v] = near;
    sys.threshold[v] = s?.moveThreshold ?? SHADOW_DEFAULTS.moveThreshold;
    sys.paramData[v * 4 + 2] = sys.normalBias[v] = s?.normalBias ?? SHADOW_DEFAULTS.normalBias;
    sys.paramData[v * 4 + 3] = sys.depthBias[v] = s?.depthBias ?? SHADOW_DEFAULTS.depthBias;
    if (!redraw) continue;
    // No pose, no static depth and no moving casters: fitted and drawn anew. Until then (a light out of sight or dark)
    // the view samples as lit, as before a first fit, so another light's depth is never read through it.
    sys.pose.fill(0, v * POSE, (v + 1) * POSE);
    sys.staticValid[v] = 0;
    sys.liveValid[v] = 0;
    const m = sys.sampleOf[v];
    m.fill(0);
    m[14] = 1;
    m[15] = 1;
  }
}

/** One warning a scene for each limit that left lights unshadowed: the first such light, and how many more there are. */
function warnUnshadowed(lights: LightList, skipped: readonly number[], limit: string): void {
  if (skipped.length === 0) return;
  const name = lights.descs[skipped[0]]?.name, more = skipped.length - 1;
  console.warn(`[zorza] light ${skipped[0]}${name === undefined ? '' : ` '${name}'`} casts no shadow: ${limit}${more > 0 ? ` (${more} more like it)` : ''}`);
}

/**
 * Assigns views to the lights that ask for shadows (LightDesc.castShadows), capped by the tier's knobs, and places
 * them in the atlas (pages of side knobs.shadowMapSize). Only a scene with a shadow-casting light needs this layout.
 */
export function assignViews(knobs: QualityKnobs, lights: LightList) {
  const pageSize = knobs.shadowMapSize;
  const entries: LightEntry[] = [];
  const tiles: number[] = [];
  const kinds: number[] = [], subs: number[] = [], owners: number[] = [];
  const nears: number[] = [], thresholds: number[] = [], normalBiases: number[] = [], depthBiases: number[] = [];
  let fixedSphere: Float64Array | undefined;
  const overCasters: number[] = [], overViews: number[] = [], overSuns: number[] = [];
  let locals = 0, cascadeEntry = -1, cascadeCount = 0;
  let cascadeDistance: number = SHADOW_DEFAULTS.distance, cascadeLambda: number = SHADOW_DEFAULTS.split, cascadeBlend: number = SHADOW_DEFAULTS.blend;
  const casters = lights.casters ?? knobs.shadowCasters;
  lights.tune = (i, next) => tune(lights, i, next);
  if (!Number.isSafeInteger(casters) || casters < 0) fail('createScene: shadowCasters must be a whole number, 0 or more');
  if (pageSize > 0) {
    for (let i = 0; i < lights.count; i++) {
      if (lights.wantsShadow[i] === 0) continue;
      const s = shadowOf(lights.descs[i]);
      const kind = lights.kind[i];
      let count = 0, viewKind = SHADOW_SPOT, res = 1;
      if (kind === LIGHT_DIRECTIONAL) {
        if (knobs.shadowCascades <= 0) continue;
        if (cascadeEntry >= 0) { overSuns.push(i); continue; }
        count = Math.max(1, Math.min(s.cascades ?? SHADOW_DEFAULTS.cascades, knobs.shadowCascades, MAX_CASCADES));
        if (s.fixedSphere !== undefined) {
          const sphere = s.fixedSphere;
          if (sphere.length !== 4) throw new RangeError('Sun shadow sphere needs xyz and radius');
          fixedSphere = Float64Array.of(sphere[0], sphere[1], sphere[2], sphere[3]);
          if (!fixedSphere.every(Number.isFinite) || !(fixedSphere[3] > 0)) throw new RangeError('Invalid sun shadow sphere');
          count = 1;
        }
        viewKind = SHADOW_CASCADE;
        res = s.resolution ?? SHADOW_DEFAULTS.cascadeResolution;
      } else {
        if (locals >= casters) { overCasters.push(i); continue; }
        count = kind === LIGHT_POINT ? 6 : 1;
        viewKind = kind === LIGHT_POINT ? SHADOW_POINT : SHADOW_SPOT;
        res = s.resolution ?? (kind === LIGHT_POINT ? SHADOW_DEFAULTS.pointResolution : SHADOW_DEFAULTS.spotResolution);
      }
      if (tiles.length + count > MAX_SHADOW_VIEWS) { overViews.push(i); continue; }
      if (!(res > 0 && res <= 1)) fail(`light ${i}: shadow.resolution must be in (0, 1] (a fraction of the tier's shadow map size)`);
      const first = tiles.length;
      for (let k = 0; k < count; k++) {
        tiles.push(pageSize * res);
        kinds.push(viewKind); subs.push(k); owners.push(i);
        nears.push(s.near ?? SHADOW_DEFAULTS.near);
        thresholds.push(s.moveThreshold ?? SHADOW_DEFAULTS.moveThreshold);
        normalBiases.push(s.normalBias ?? SHADOW_DEFAULTS.normalBias);
        depthBiases.push(s.depthBias ?? SHADOW_DEFAULTS.depthBias);
      }
      entries.push({ light: i, kind: viewKind, first, count, shadow: lights.descs[i]?.shadow });
      lights.shadowView[i] = first;
      if (viewKind === SHADOW_CASCADE) {
        cascadeEntry = entries.length - 1; cascadeCount = count;
        cascadeDistance = s.distance ?? SHADOW_DEFAULTS.distance;
        cascadeLambda = s.split ?? SHADOW_DEFAULTS.split;
        cascadeBlend = s.blend ?? SHADOW_DEFAULTS.blend;
        if (!(cascadeDistance > 0)) fail(`light ${i}: shadow.distance must be positive`);
      } else locals++;
      if (!(nears[first] > 0)) fail(`light ${i}: shadow.near must be positive`);
    }
  }
  warnUnshadowed(lights, overCasters, `this scene shadows ${casters} spot and point lights (the tier's number, or createScene's shadowCasters)`);
  warnUnshadowed(lights, overViews, `a scene has ${MAX_SHADOW_VIEWS} shadow views, and a point light takes 6`);
  warnUnshadowed(lights, overSuns, 'a scene shadows one directional light');
  const V = tiles.length;
  for (const e of entries) writeShadowWord(lights, e.light, true);
  const layout = allocateAtlas(tiles, Math.max(1, pageSize));
  const pages = V > 0 ? layout.pages : 0;
  const pageTiles = new Int32Array(Math.max(1, pages));
  for (let v = 0; v < V; v++) pageTiles[layout.page[v]]++;
  const pageFirst = new Int32Array(Math.max(1, pages) + 1), pageViews = new Int32Array(Math.max(1, V));
  for (let p = 0; p < pages; p++) pageFirst[p + 1] = pageFirst[p] + pageTiles[p];
  const fill = pageFirst.slice();
  for (let v = 0; v < V; v++) pageViews[fill[layout.page[v]]++] = v;
  // Per-view subarrays made once: subarray() allocates, and poses change every frame for moving lights.
  const planes: Float32Array[] = [], viewProjOf: Float32Array[] = [], sampleOf: Float32Array[] = [];
  const planeData = new Float32Array(Math.max(1, V) * 24);
  const viewData = new Float32Array(Math.max(1, V) * (VIEW_STRIDE >> 2)), sampleMatrix = new Float32Array(Math.max(1, V) * 16);
  for (let v = 0; v < V; v++) {
    planes.push(planeData.subarray(v * 24, v * 24 + 24));
    const viewProjection = v * (VIEW_STRIDE >> 2) + SHADOW_VIEW_PROJECTION;
    viewProjOf.push(viewData.subarray(viewProjection, viewProjection + 16));
    sampleOf.push(sampleMatrix.subarray(v * 16, v * 16 + 16));
    // Until its first fit a view samples as lit: every point to depth 1 (nearest, reverse-Z) at w 1. A light idle
    // from the start (layer intensity or colour 0) is never fitted, yet the shader still looks its shadow up for the
    // fragments in its range, and a zero matrix would divide 0 by 0 there: NaN, which even a zero radiance keeps.
    sampleMatrix[v * 16 + 14] = 1;
    sampleMatrix[v * 16 + 15] = 1;
  }
  return {
    viewCount: V, pages, entries,
    kind: Uint8Array.from(kinds), sub: Uint8Array.from(subs), lightOf: Int32Array.from(owners),
    page: layout.page, x: layout.x, y: layout.y, size: layout.size,
    near: Float32Array.from(nears), threshold: Float32Array.from(thresholds),
    normalBias: Float32Array.from(normalBiases), depthBias: Float32Array.from(depthBiases),
    viewData, sampleMatrix, planes, viewProjOf, sampleOf, pageFirst, pageViews, pageTiles,
    cascadeEntry, cascadeCount, cascadeDistance, cascadeLambda, cascadeBlend, fixedSphere,
    fits: Array.from({ length: MAX_CASCADES }, createCascadeFit),
  };
}

/** Casters behind the scene's static bounds (towards the light) still inside the cascade depth range. */
const CASCADE_BACK_MARGIN = 20;

function markViewData(sys: ShadowViews, v: number): void {
  if (sys.viewDirtyEnd <= sys.viewDirtyFirst) { sys.viewDirtyFirst = v; sys.viewDirtyEnd = v + 1; return; }
  if (v < sys.viewDirtyFirst) sys.viewDirtyFirst = v;
  if (v + 1 > sys.viewDirtyEnd) sys.viewDirtyEnd = v + 1;
}

/**
 * Derives the sampling matrix, clamp rectangle, remaining parameters and planes from viewProj.
 * The caller writes the texel size directly into paramData to avoid boxing it on each cascade refit.
 */
function finishView(sys: ShadowViews, v: number): void {
  const vp = sys.viewProjOf[v], m = sys.sampleOf[v];
  const P = sys.pageSize, x = sys.x[v], y = sys.y[v], s = sys.size[v];
  atlasTransform(m, vp, x, y, s, P);
  mat4.frustumPlanes(sys.planes[v], vp);
  const r = sys.rectData, q = sys.paramData, o = v * 4;
  r[o] = (x + 0.5) / P; r[o + 1] = (y + 0.5) / P; r[o + 2] = (x + s - 0.5) / P; r[o + 3] = (y + s - 0.5) / P;
  q[o] = sys.page[v]; q[o + 2] = sys.normalBias[v]; q[o + 3] = sys.depthBias[v];
  sys.staticValid[v] = 0;
  markViewData(sys, v);
}

function differs(a: number, b: number, threshold: number): boolean {
  return threshold > 0 ? Math.abs(a - b) > threshold : a !== b;
}

/** Spot or point light pose: re-derives the views (and invalidates their static depth) when it moved beyond the threshold. */
function updateLocalPose(sys: ShadowViews, e: LightEntry, lf: Float32Array): void {
  const o = e.light * LIGHT_FLOATS;
  const px = lf[o + L_POS], py = lf[o + L_POS + 1], pz = lf[o + L_POS + 2], range = lf[o + L_POS + 3];
  const dx = lf[o + L_DIR], dy = lf[o + L_DIR + 1], dz = lf[o + L_DIR + 2];
  const cosOuter = e.kind === SHADOW_SPOT ? -lf[o + L_COLOR + 3] / lf[o + L_DIR + 3] : 0;
  const v0 = e.first, p = sys.pose, b = v0 * POSE, thr = sys.threshold[v0];
  // An unchanged light needs no threshold tests or boxed scalar arguments.
  if (p[b + 9] !== 0 && px === p[b] && py === p[b + 1] && pz === p[b + 2]
    && dx === p[b + 3] && dy === p[b + 4] && dz === p[b + 5] && cosOuter === p[b + 6] && range === p[b + 7]) return;
  // Direction changes move the far end of the cone by |Δdir| · range.
  const moved = sys.staticValid[v0] === 0 && p[b + 9] === 0
    || differs(px, p[b], thr) || differs(py, p[b + 1], thr) || differs(pz, p[b + 2], thr)
    || differs(dx * range, p[b + 3] * range, thr) || differs(dy * range, p[b + 4] * range, thr) || differs(dz * range, p[b + 5] * range, thr)
    || cosOuter !== p[b + 6] || range !== p[b + 7];
  if (!moved) return;
  p[b] = px; p[b + 1] = py; p[b + 2] = pz; p[b + 3] = dx; p[b + 4] = dy; p[b + 5] = dz; p[b + 6] = cosOuter; p[b + 7] = range; p[b + 9] = 1;
  for (let k = 0; k < e.count; k++) {
    const v = e.first + k;
    const vp = sys.viewProjOf[v];
    sys.paramData[v * 4 + 1] = e.kind === SHADOW_SPOT
      ? spotShadowMatrix(vp, px, py, pz, dx, dy, dz, Math.acos(Math.max(-1, Math.min(1, cosOuter))), sys.near[v], sys.size[v])
      : pointFaceMatrix(vp, px, py, pz, k, sys.near[v], sys.size[v]);
    finishView(sys, v);
  }
}

/**
 * Cascades of the directional light: splits, fits, and re-fits only where a snapped key changed. Under perspective
 * they cover [near, cascadeDistance] and the last one fades out at its end. Under the orthographic projection every
 * slice has the same cross-section and the distance from the camera position says nothing about what is in view, so
 * they cover the camera's own [near, far], narrowed to the depths where the static bounds can be in view
 * (orthoBoxDepths). There the last split moves out until its fade starts where that range ends, cascadeInfo.z
 * holds where the first cascade starts (0 under perspective), and each fit reaches back over
 * what the shader reads from it: the previous cascade's fade, and for the first, receivers up to half the view
 * height nearer than the range (things above the static bounds).
 */
const boxDepths = new Float64Array(2);
const cascadeInput = new Float64Array(15);
function updateCascades(sys: ShadowViews, e: LightEntry, lf: Float32Array, camera: Camera, f: Float32Array): void {
  const o = e.light * LIGHT_FLOATS;
  const lx = lf[o + L_DIR], ly = lf[o + L_DIR + 1], lz = lf[o + L_DIR + 2];
  const n = e.count;
  const w = sys.bounds;
  const view = camera.view;
  const fx = -view[2], fy = -view[6], fz = -view[10];
  const cp = camera.position;
  const ortho = camera.proj[15] !== 0;
  const halfHeight = ortho ? camera.height * 0.5 : 0;
  const args = cascadeInput;
  let start = camera.near, end = sys.cascadeDistance;
  if (ortho) {
    end = camera.far;
    if (w[0] <= w[3]) {
      let x = cp[0], y = cp[1], z = cp[2];
      if (camera.safeArea !== undefined) {
        const p = camera.proj, sx = -p[12] / p[0], sy = -p[13] / p[5];
        x += view[0] * sx + view[1] * sy;
        y += view[4] * sx + view[5] * sy;
        z += view[8] * sx + view[9] * sy;
      }
      args[0] = x; args[1] = y; args[2] = z;
      args[3] = fx; args[4] = fy; args[5] = fz;
      args[6] = view[0]; args[7] = view[4]; args[8] = view[8];
      args[9] = view[1]; args[10] = view[5]; args[11] = view[9];
      args[12] = halfHeight * camera.aspect; args[13] = halfHeight;
      orthoBoxDepths(boxDepths, w, args);
      const a = Math.max(start, boxDepths[0]), b = Math.min(end, boxDepths[1]);
      if (b > a) { start = a; end = b; }
    }
  }
  const splits = sys.splits;
  cascadeSplits(splits, start, end, n, sys.cascadeLambda);
  // The shader (shadow-sample.wgsl.ts cascadeShadow) cross-fades the last `blend` of each cascade's depth into the
  // next one, the last one out to lit.
  const fade = Math.min(Math.max(sys.cascadeBlend, 0), 1);
  if (ortho) {
    // At least past the shader's smallest band (1e-4) and the f32 rounding of depths near the end.
    const prev = n > 1 ? splits[n - 2] : start;
    splits[n - 1] = Math.max(prev + (end - prev) / (1 - Math.min(fade, 0.9)), end * (1 + 1e-6) + 1e-4);
  }
  for (let c = 0; c < n; c++) f[F_CASCADE_SPLITS + c] = splits[c];
  f[F_CASCADE_INFO] = n; f[F_CASCADE_INFO + 1] = sys.cascadeBlend; f[F_CASCADE_INFO + 2] = ortho ? start : 0;
  // Nearest point of the static bounds along the light (casters between the light and the slice).
  let sceneNear = Infinity;
  if (w[0] <= w[3]) {
    sceneNear = (lx >= 0 ? w[0] : w[3]) * lx + (ly >= 0 ? w[1] : w[4]) * ly + (lz >= 0 ? w[2] : w[5]) * lz - CASCADE_BACK_MARGIN;
  }
  const fo = sys.fitOffset;
  args[0] = cp[0] + fo[0]; args[1] = cp[1] + fo[1]; args[2] = cp[2] + fo[2];
  args[3] = fx; args[4] = fy; args[5] = fz;
  args[6] = ortho ? 0 : Math.tan(camera.fovY * 0.5); args[7] = camera.aspect;
  args[10] = lx; args[11] = ly; args[12] = lz; args[13] = sceneNear; args[14] = halfHeight;
  const shifted = camera.safeArea === undefined ? undefined : camera;
  let d0 = start, from = ortho ? Math.max(camera.near, start - halfHeight) : start;
  for (let c = 0; c < n; c++) {
    const v = e.first + c, fit = sys.fits[c];
    const d1 = splits[c];
    args[8] = from; args[9] = d1;
    fitCascade(fit, args, sys.size[v], sys.snapCascades, shifted, sys.fixedSphere);
    from = ortho ? d1 - (d1 - d0) * fade : d1;
    d0 = d1;
    const p = sys.pose, b = v * POSE, k = fit.key;
    if (p[b + 9] === 1 && k[0] === p[b] && k[1] === p[b + 1] && k[2] === p[b + 2] && k[3] === p[b + 3] && k[4] === p[b + 4]
      && lx === p[b + 5] && ly === p[b + 6] && lz === p[b + 7]) continue;
    p[b] = k[0]; p[b + 1] = k[1]; p[b + 2] = k[2]; p[b + 3] = k[3]; p[b + 4] = k[4]; p[b + 5] = lx; p[b + 6] = ly; p[b + 7] = lz; p[b + 9] = 1;
    sys.viewProjOf[v].set(fit.viewProj);
    sys.paramData[v * 4 + 1] = fit.texel;
    finishView(sys, v);
  }
}

// The sign scratch (sign-bits.ts) as constants of this module, as in dynamic-draws.ts: with the
// imported bindings in the loop the caster cull measured 3–8 % slower (Node on x64).
const signF = SIGN_F, signI = SIGN_I, HI = SIGN_HI;

/**
 * Whether item's joints are among the written ones, [first, end): they begin below `end` (a rig's size is not at hand,
 * so one that ends before `first` counts too). A rig at 0 draws the identity joints, written only with the whole buffer.
 */
function jointsWritten(dyn: DynamicSet, item: number, first: number, end: number): boolean {
  const offset = dyn.recordsU32[item * INSTANCE_FLOATS + I_JOINT_OFFSET];
  return offset < end && (offset >= IDENTITY_JOINTS || first < IDENTITY_JOINTS);
}

/** Changed casters above which every view is gone through: asking each view about each of them saves nothing then. */
const CHANGED_CASTERS = 128;
/** Balls (centre, cull radius) of the changed casters, where each was and where it is. */
const balls = new Float64Array(CHANGED_CASTERS * 8);

/**
 * The balls of the casters that moved, changed in place or had joints written since the last prepare, when nothing else
 * changed: a view none of them touches holds the casters it drew. Returns the floats written to `balls`, or -1 for too many.
 */
function changedBalls(dyn: DynamicSet, arena: MeshArena<unknown>, jointFirst: number, jointEnd: number, thin?: Uint8Array): number {
  const tr = dyn.transforms, from = dyn.shadowFrom, radius = dyn.cullRadius, vis = dyn.visible, cast = dyn.castShadow;
  let n = 0;
  for (let k = 0; k < dyn.movedCount; k++) {
    const h = dyn.movedList[k];
    if ((vis[h] & cast[h]) === 0) continue;
    if (n === balls.length) return -1;
    const o = h * TRANSFORM_FLOATS, b = h * 4, rad = radius[h];
    balls[n++] = from[b]; balls[n++] = from[b + 1]; balls[n++] = from[b + 2]; balls[n++] = rad * from[b + 3];
    balls[n++] = tr[o]; balls[n++] = tr[o + 1]; balls[n++] = tr[o + 2]; balls[n++] = rad * tr[o + 3];
  }
  if (jointEnd <= jointFirst || (!dyn.casterSegs && !thin)) return n;
  const sorted = dyn.sortedSolid, inst = dyn.itemInstance, mesh = dyn.mesh, layoutOf = arena.meshLayout;
  // A skinned blend can cast even in a scene with no solid segments.
  const solids = dyn.casterSegs ? dyn.segEnd[dyn.casterSegs - 1] : 0;
  for (let k = 0, end = solids + (thin ? dyn.blendCount : 0); k < end; k++) {
    const it = k < solids ? sorted[k] : dyn.blendItems[k - solids], h = inst[it];
    if (k >= solids && !thin![dyn.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL]]) continue;
    if ((vis[h] & cast[h]) === 0 || layoutOf[mesh[h]] !== LAYOUT_SKINNED || !jointsWritten(dyn, it, jointFirst, jointEnd)) continue;
    if (n === balls.length) return -1;
    // Joints move no ball: where it is is where it was.
    const o = h * TRANSFORM_FLOATS;
    balls[n++] = tr[o]; balls[n++] = tr[o + 1]; balls[n++] = tr[o + 2]; balls[n++] = radius[h] * tr[o + 3];
  }
  return n;
}

/** Whether one of the first `n` floats' balls is inside the planes, by the test cullCasters makes. */
function touches(planes: Float32Array, n: number): boolean {
  ball: for (let i = 0; i < n; i += 4) {
    const x = balls[i], y = balls[i + 1], z = balls[i + 2], rad = balls[i + 3];
    for (let p = 0; p < 20; p += 4) if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] + rad < 0) continue ball;
    return true;
  }
  return false;
}

/**
 * Culls the dynamic casters of view v into its draw list and order range; returns the count and
 * sets `castersDirty`: whether a caster it kept moved or was animated this frame.
 */
let castersDirty = false;
/** A local view's light (x, y, z, range), handed to the instance groups. */
const lightRange = new Float64Array(4);

function cullCasters(sys: ShadowViews, v: number, local: boolean, lx: number, ly: number, lz: number, lr: number, jointFirst: number, jointEnd: number): number {
  const dyn = sys.dyn!, arena = sys.arena!;
  const planes = sys.planes[v];
  const p0 = planes[0], p1 = planes[1], p2 = planes[2], p3 = planes[3], p4 = planes[4], p5 = planes[5], p6 = planes[6], p7 = planes[7];
  const p8 = planes[8], p9 = planes[9], p10 = planes[10], p11 = planes[11], p12 = planes[12], p13 = planes[13], p14 = planes[14], p15 = planes[15];
  const p16 = planes[16], p17 = planes[17], p18 = planes[18], p19 = planes[19];
  const tr = dyn.transforms, cullR = dyn.cullRadius, mesh = dyn.mesh, vis = dyn.visible, cast = dyn.castShadow, inst = dyn.itemInstance;
  // Only the casters' segments: class 3 (the engine's glass, solids that cast no shadow) sorts after them (sort.ts).
  const sorted = dyn.sortedSolid, segEnd = dyn.segEnd, segCount = dyn.casterSegs;
  const list = sys.lists[v], order = sys.order, base = v * sys.itemCapacity;
  list.count = 0;
  // The form of the opaque cull (prepareDynamic, step 3), for the same reason: casters scattered
  // over a view pass and fail in no order a branch predictor can learn. One loop per state
  // segment tests every plane, writes the item and advances by 0 or 1; hidden instances, the
  // null slot of removed ones and instances that do not cast advance by 0 through their flags
  // (visible and castShadow hold 0 or 1). A segment that kept anything is one instanced draw.
  // A plane is failed when its distance is below −rad, which is the sign of distance + rad.
  // The loop is written twice, with and without the range of a local light, instead of once with
  // a branch on `local` around the range: where only a sun casts shadows that branch never runs
  // its body, and the loop holding it then measured 15.6–16.1 ns per item against 8.1 for the
  // loop without it (Node on x64, 50 000 scattered instances, three cascades). With local lights
  // in the scene the single loop was 10–17 % slower than these two.
  let n = base, k = 0;
  const groups = dyn.groups, grouped = groups !== null && groups.takes(dyn, planes);
  if (grouped) {
    if (local) { lightRange[0] = lx; lightRange[1] = ly; lightRange[2] = lz; lightRange[3] = lr; }
    n = groups.cullCasters(dyn, planes, list, order, base, local ? lightRange : null);
  }
  for (let s = 0; !grouped && s < segCount; s++) {
    const end = segEnd[s], first = n;
    if (local) {
      for (; k < end; k++) {
        const it = sorted[k];
        const h = inst[it];
        const o = h * TRANSFORM_FLOATS;
        const x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = cullR[h] * tr[o + 3];
        signF[0] = p0 * x + p1 * y + p2 * z + p3 + rad;
        signF[1] = p4 * x + p5 * y + p6 * z + p7 + rad;
        signF[2] = p8 * x + p9 * y + p10 * z + p11 + rad;
        signF[3] = p12 * x + p13 * y + p14 * z + p15 + rad;
        signF[4] = p16 * x + p17 * y + p18 * z + p19 + rad;
        // Beyond the light's range when the squared distance exceeds (range + rad)²: one more sign.
        const dx = x - lx, dy = y - ly, dz = z - lz, rr = lr + rad;
        signF[5] = rr * rr - (dx * dx + dy * dy + dz * dz);
        order[n] = it;
        n += vis[h] & cast[h] & ((signI[HI] | signI[2 + HI] | signI[4 + HI] | signI[6 + HI] | signI[8 + HI] | signI[10 + HI]) >>> 31 ^ 1);
      }
    } else {
      for (; k < end; k++) {
        const it = sorted[k];
        const h = inst[it];
        const o = h * TRANSFORM_FLOATS;
        const x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = cullR[h] * tr[o + 3];
        signF[0] = p0 * x + p1 * y + p2 * z + p3 + rad;
        signF[1] = p4 * x + p5 * y + p6 * z + p7 + rad;
        signF[2] = p8 * x + p9 * y + p10 * z + p11 + rad;
        signF[3] = p12 * x + p13 * y + p14 * z + p15 + rad;
        signF[4] = p16 * x + p17 * y + p18 * z + p19 + rad;
        order[n] = it;
        n += vis[h] & cast[h] & ((signI[HI] | signI[2 + HI] | signI[4 + HI] | signI[6 + HI] | signI[8 + HI]) >>> 31 ^ 1);
      }
    }
    if (n > first) {
      const it = order[first];
      pushDraw(list, dyn.itemVariant[it], dyn.itemBindGroup[it], dyn.itemGeometry[it], first, n - first);
    }
  }
  // Blend items have no solid segment. Only the opted-in materials use the extra part of the list.
  // As in the solid loop, test the light's frustum, independently of the camera's view.
  if (sys.thin) {
    const thin = sys.thin, records = dyn.recordsU32;
    items: for (let j = 0; j < dyn.blendCount; j++) {
      const it = dyn.blendItems[j], h = inst[it];
      if (!(vis[h] & cast[h]) || !thin[records[it * INSTANCE_FLOATS + I_MATERIAL]]) continue;
      const o = h * TRANSFORM_FLOATS, x = tr[o], y = tr[o + 1], z = tr[o + 2], rad = cullR[h] * tr[o + 3];
      if (local) {
        const dx = x - lx, dy = y - ly, dz = z - lz, rr = lr + rad;
        if (dx * dx + dy * dy + dz * dz > rr * rr) continue;
      }
      for (let p = 0; p < 20; p += 4) if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] + rad < 0) continue items;
      order[n] = it;
      pushDraw(list, dyn.itemVariant[it], dyn.itemBindGroup[it], dyn.itemGeometry[it], n++, 1);
    }
  }
  // Whether a kept caster changed is asked of the kept ones only, so it is a second pass over
  // what was written; it stops at the first one that did.
  const moved = dyn.moved, mf = dyn.movedRangeFirst, me = dyn.movedRangeEnd, layoutOf = arena.meshLayout;
  let dirty = false;
  for (let i = base; i < n; i++) {
    const h = inst[order[i]];
    if (moved[h] !== 0 || (h >= mf && h < me) || (layoutOf[mesh[h]] === LAYOUT_SKINNED && jointsWritten(dyn, order[i], jointFirst, jointEnd))) { dirty = true; break; }
  }
  castersDirty = dirty;
  dyn.clusterDraws?.cast(list, arena.geometry);
  return n - base;
}

/**
 * Removed and hidden casters (ARCHITECTURE §15): a view whose volume held one
 * must refresh its page, even when another caster took its place in the list
 * (the count alone would not change: one caster despawned or hidden while
 * another, hidden before, is shown in the same frame). Overflow (many
 * removals, or a removed caster that also moved this frame) refreshes every view.
 */
function invalidateRemoved(sys: ShadowViews, dyn: DynamicSet): void {
  const s = dyn.removedSpheres, n = dyn.removedCount;
  for (let v = 0; v < sys.viewCount; v++) {
    if (sys.liveValid[v] === 0) continue;
    if (dyn.removedOverflow) { sys.liveValid[v] = 0; continue; }
    const pl = sys.planes[v];
    for (let i = 0; i < n; i++) {
      const x = s[i * 4], y = s[i * 4 + 1], z = s[i * 4 + 2], r = -s[i * 4 + 3];
      if (pl[0] * x + pl[1] * y + pl[2] * z + pl[3] < r || pl[4] * x + pl[5] * y + pl[6] * z + pl[7] < r
        || pl[8] * x + pl[9] * y + pl[10] * z + pl[11] < r || pl[12] * x + pl[13] * y + pl[14] * z + pl[15] < r
        || pl[16] * x + pl[17] * y + pl[18] * z + pl[19] < r) continue;
      sys.liveValid[v] = 0;
      break;
    }
  }
  dyn.removedCount = 0;
  dyn.removedOverflow = false;
}

/**
 * Per frame, before encoding and after the backend sized the caster lists (fitCasterLists): fits views, decides
 * what each view needs, culls casters and hands view matrices and caster orders to the hooks. Writes the shadow
 * fields of the frame uniform `f`. `layers` are the scene's light-layer intensities; [jointFirst, jointEnd) are
 * joints were written this frame. Allocation-free.
 */
export function prepareShadowViews(sys: ShadowViews, lights: LightList, camera: Camera, layers: Float32Array, jointFirst: number, jointEnd: number, f: Float32Array): void {
  const t0 = performance.now();
  sys.staticCount = 0; sys.updateCount = 0; sys.draws = 0; sys.passes = 0; sys.updated = 0; sys.staticRenders = 0; sys.idle = 0;
  if (sys.viewCount === 0) { sys.ms = 0; return; }
  const dyn = sys.dyn!;
  if (dyn.removedCount > 0 || dyn.removedOverflow) {
    if (sys.trackRemovals) invalidateRemoved(sys, dyn);
    else { dyn.removedCount = 0; dyn.removedOverflow = false; }
  }
  f[F_SHADOW_ATLAS] = sys.pageSize; f[F_SHADOW_ATLAS + 1] = 1 / sys.pageSize;
  if (sys.animated) {
    // The frame's time and the material stride after each view's viewProj (VIEW_STRIDE leaves room), uploaded with every view.
    const t = f[F_TIME], stride = sys.materialStride, fields = sys.fieldStride;
    for (let v = 0; v < sys.viewCount; v++) {
      const o = v * (VIEW_STRIDE >> 2) + SHADOW_VIEW_HOOK;
      sys.viewData[o] = t;
      sys.viewData[o + 1] = stride;
      sys.viewData[o + 2] = fields;
    }
    sys.viewDirtyFirst = 0; sys.viewDirtyEnd = sys.viewCount;
  }
  // A set prepared twice since the last time forgot what moved in the first (a frame that stopped): no view knows
  // that its movers are still where it drew them.
  const missed = dyn.shadowStep - sys.stepSeen > 1;
  if (missed) sys.liveValid.fill(0);
  // Why every view is gone through: that, or an epoch or a bulk range, which name no single caster.
  let everyView = missed || dyn.movedRangeEnd > dyn.movedRangeFirst || dyn.epoch !== sys.epochSeen;
  let changed = everyView ? 0 : changedBalls(dyn, sys.arena!, jointFirst, jointEnd, sys.thin);
  if (changed < 0) { everyView = true; changed = 0; }
  sys.stepSeen = dyn.shadowStep;
  sys.epochSeen = dyn.epoch;
  sys.pageUpdates.fill(0); sys.pageStatic.fill(0);
  const lf = lights.f32, lu = lights.u32, cam = camera.planes;
  for (let ei = 0; ei < sys.entries.length; ei++) {
    const e = sys.entries[ei];
    const desc = lights.descs[e.light];
    if (desc !== null && desc.shadow !== e.shadow) retune(sys, e, desc.shadow);
    const o = e.light * LIGHT_FLOATS;
    const px = lf[o + L_POS], py = lf[o + L_POS + 1], pz = lf[o + L_POS + 2], range = lf[o + L_POS + 3];
    // Active: shadows on, contributes light, and (local lights) reaches the camera frustum.
    let active = lights.wantsShadow[e.light] !== 0 && e.light < lights.count && lu[o + L_INFO + 2] !== 0
      && (lf[o + L_COLOR] > 0 || lf[o + L_COLOR + 1] > 0 || lf[o + L_COLOR + 2] > 0) && layers[lu[o + L_INFO + 1]] > 0;
    const local = e.kind !== SHADOW_CASCADE;
    if (active && local) {
      const nr = -range;
      if (cam[0] * px + cam[1] * py + cam[2] * pz + cam[3] < nr || cam[4] * px + cam[5] * py + cam[6] * pz + cam[7] < nr
        || cam[8] * px + cam[9] * py + cam[10] * pz + cam[11] < nr || cam[12] * px + cam[13] * py + cam[14] * pz + cam[15] < nr
        || cam[16] * px + cam[17] * py + cam[18] * pz + cam[19] < nr) active = false;
    }
    if (!active) {
      // Its views keep what they hold until a changed caster reaches them, for the next camera that sees the light.
      for (let v = e.first; v < e.first + e.count; v++) {
        if (sys.away[v] < 255) sys.away[v]++;
        if (sys.liveValid[v] !== 0 && (everyView || touches(sys.planes[v], changed))) sys.liveValid[v] = 0;
      }
      sys.idle += e.count;
      continue;
    }
    if (local) updateLocalPose(sys, e, lf); else updateCascades(sys, e, lf, camera, f);
    for (let k = 0; k < e.count; k++) {
      const v = e.first + k;
      sys.away[v] = 0;
      const needStatic = sys.staticValid[v] === 0 || !sys.cacheEnabled;
      if (!needStatic && sys.liveValid[v] !== 0 && !everyView && !touches(sys.planes[v], changed)) { sys.idle++; sys.hits++; continue; }
      const n = cullCasters(sys, v, local, px, py, pz, range, jointFirst, jointEnd);
      // The order range is uploaded whenever the list is rebuilt: an unchanged view on a refreshed page
      // redraws its list, and a re-sort after spawning may have permuted it.
      if (n > 0) sys.hooks.uploadOrder(v, n);
      if (!needStatic && sys.liveValid[v] !== 0 && !castersDirty && n === sys.dynCount[v]) { sys.idle++; sys.hits++; continue; }
      const page = sys.page[v];
      if (needStatic) {
        const cullStatic = sys.hooks.cullStatic;
        if (cullStatic !== null) sys.draws += cullStatic(v, local, px, py, pz, range);
        sys.staticList[sys.staticCount++] = v;
        sys.pageStatic[page]++;
        sys.staticRenders++;
        sys.misses++;
        sys.staticValid[v] = 1;
      } else sys.hits++;
      sys.updateList[sys.updateCount++] = v;
      sys.pageUpdates[page]++;
      sys.dynCount[v] = n;
      sys.liveValid[v] = 1;
      sys.updated++;
    }
  }
  // Every frame: the frame uniform is shared by every scene a renderer draws.
  f.set(sys.sampleMatrix, F_SHADOW_MATRICES);
  f.set(sys.rectData, F_SHADOW_RECTS);
  f.set(sys.paramData, F_SHADOW_PARAMS);
  if (sys.viewDirtyEnd > sys.viewDirtyFirst) {
    sys.hooks.uploadViews(sys.viewDirtyFirst, sys.viewDirtyEnd);
    sys.viewDirtyFirst = 0; sys.viewDirtyEnd = 0;
  }
  sys.idleTotal += sys.idle;
  sys.ms = performance.now() - t0;
}

/**
 * Sizes the per-view caster lists and order to the dynamic set's item capacity. True when they grew (load, or the
 * first frame after spawning grew the set): the backend then replaces its order storage, and every view is redrawn.
 */
export function fitCasterLists(sys: ShadowViews): boolean {
  const dyn = sys.dyn!, V = sys.viewCount;
  if (dyn.itemCapacity === sys.itemCapacity) return false;
  sys.itemCapacity = dyn.itemCapacity;
  sys.order = new Uint32Array(V * sys.itemCapacity);
  sys.lists = [];
  for (let v = 0; v < V; v++) sys.lists.push(createDrawList(sys.itemCapacity));
  for (let v = 0; v < V; v++) sys.liveValid[v] = 0;
  return true;
}
