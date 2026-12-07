// Engine test page. URL parameters:
//   scene=materials|stress|normals|static10k|instances100k|pack|post|dynres   tier=low|medium|high|ultra
//   file=<url>  pack to load for scene=pack (without it the scene shows only its ground)
//   shot=1      deterministic: fixed dt, camera path and animation driven by frame index
//   hold=N      in shot mode, simulation stops advancing at frame N (default 300) so the
//               screenshot is the same image every run; rendering work continues
//   cam=yaw,pitch,distance,tx,ty,tz   fixed orbit pose (overrides the shot camera path)
//   merge=0     disable static merging (draw every static instance group separately)
//   warmup=N    declare __zorza.ready only after N frames, so measurements start in steady state
//               (after V8 has optimised the frame path; default 3)
//   disable=a,b debug: leave these optional WebGPU features or WebGL 2 extensions off (e.g. rg11b10ufloat-renderable,
//               timestamp-query, EXT_color_buffer_float)
//   backend=auto|webgpu|webgl2   the backend to start (default auto); __zorza.backend reports the one that started
//   lights=N    debug: use only the first N lights
//   scene=shadows|sun|lights500   shadow maps (spot, point), cascaded sun, 500 moving lights
//   scene=placement placed=0 layers=N   texture placement per material; placed=0 leaves the per-texture placements out,
//               layers=N draws N blended full-view copies of the most placed material (to measure its cost)
//   scene=unlit   unlit materials and vertex colours in every pipeline state they use, under a shadowed spot
//   scene=compat  the WebGPU / WebGL 2 comparison fixture: unlit only; corners, mirrors, culling, depth, mask, blend
//   scene=compat-lit only=0,2   its lit twin: lights one per layer, no shadows; only= keeps the listed layers;
//                 uv1=1 adds a panel whose normal, ORM and emissive maps read a secondary UV set
//   scene=compat-shadows only=0   its shadowed twin: a point, a spot and a cascaded sun, one per layer, over lopsided
//                 casters (a wrongly placed or flipped tile moves a shadow); only= as above
//   lines=1     scene=compat: add points and lines (Scene.createLines) over the fixture
//   jointpad=N      scene=compat and compat-shadows: allocate N unused joints first, so the skinned capsules' palette
//                 starts past N (500 is past what one 16 KiB uniform block holds); the image must not change
//   scene=morph   morph targets: static instances with fixed weights, spawned ones with animated weights, a skinned
//                 and morphed capsule, under a shadowed spot
//   scene=specular   KHR_materials_specular in every pipeline state it uses, under a shadowed spot
//   scene=fog   exponential squared fog on opaque, mask, blend and unlit surfaces at 6–160 m, a sky dome that opts out
//   scene=stretch    per-axis instance scale and mirrors: merged and instanced statics, spawned, skinned and morphed
//                    instances, attachments under stretched and mirrored parents, under a shadowed spot
//   scene=additive   additive materials (alphaMode 'additive'): overlapping unlit and lit ones over a bright and a dark
//                    backdrop, among blended ones, static and spawned, under a shadowed spot; fog=1 for their fog
//   scene=uvanim     per-instance UV transforms: sprite-sheet flames at frames and rates of their own, scrolling belts,
//                    a scrolling alpha-tested grille whose shadow moves with its holes, a placed normal map scrolled
//   scene=particles  particles (ARCHITECTURE §18): additive fire, sorted lit smoke from a sprite sheet, bouncing sparks,
//                    a timed burst, a trail attached to a moving cube, soft mist on the floor; soft=0 builds every kind
//                    without soft fading
//   scene=swap       material swaps on live instances (setMaterial) across opaque, mask, blend and additive, one submesh
//                    of two, stretched and mirrored ones; fresh=1 spawns the materials of the hold time and never swaps
//   scene=procedural textures made in code: canvases (one semi-transparent), ImageData, raw pixels, and normal maps
//                    from heights (normalMapFromHeight); source=bitmap delivers them as ImageBitmaps instead (same picture)
//   scene=primitives every primitive (geometry.box, sphere, …, three.js's parameters) with a UV grid and a normal map, and
//                    models of parts (createModel): a cart with a material per box face and mirrored wheels, a flat-shaded
//                    vertex-coloured robot in nested groups, spawned and turning
//   scene=water      material animation (setTextureTransform): water scrolling on statics and spawned tiles (one tiled per
//                    instance, one swapping in and out of it), a scrolling alpha-tested grille, an unlit falling sheet;
//                    track=still|const draws the build-time placements (never set, or set every frame), static=1 the same
//                    materials unanimated at the transforms of time at=s (default the hold time), tile=0 without tiling
//   scene=glass      frosted, solid, masked and blended refraction over a patterned backdrop; track=still pauses the maps; dispersion=8 separates RGB;
//                    glasssmooth=1 puts every pane at roughness 0
//   scene=daylight   the city of scene=sun on a bright day: its sun and a hemisphere ambient light (Scene.ambient,
//                    ARCHITECTURE §23), no fill lights, no environment
//   env=x       Scene.envIntensity after the scene's own setup (env=0: the environment off, as the bench runs)
//   envsource=fixture   the scene lit by the environment example's HDR panorama (createEnvironment) instead of the studio
//   ambient=I ambientsky=r,g,b ambientground=r,g,b ambientdir=x,y,z   Scene.ambient after the scene's own setup
//               (intensity, linear colours, direction towards the sky)
//   ambientpulse=1   test: nudge Scene.ambient.direction every frame, so every frame remakes the ambient cube (its GPU
//                    time is stats.gpuMs.ambient and gpuPassMean.ambient; the picture does not change)
//   fog=1|0     build any scene with fog (SceneOptions.fog; colour 0.35,0.38,0.42, density 0.03 unless the scene has its
//               own), or scene=fog without it; fogdensity=d fogcolor=r,g,b (linear); fogspace=hdr|srgb (FogDesc.space);
//               with ab=fog the scene is built a second time without fog and the two are drawn in turn (ab= below);
//               ab=fogaa builds the second one with the same fog (the A/A control of that measurement)
//   stretch=1        list every mesh in SceneOptions.stretch (any scene): its instances draw through the stretch twins,
//                    ratios 1 (measures what listing costs a uniform instance)
//   cluster=flat|clustered|auto (or 0|1)   local light walk (SceneOptions.lightCulling)
//   shadowcache=0   debug: re-render static shadow casters every frame (measures the cache)
//   shadows=0       turn every light's shadows off (A/B of the whole shadow cost)
//   cascadesnap=0   debug: fit cascades without texel snapping (shows the shimmer snapping prevents)
//   fitoffset=m     debug: move only the camera position the cascades are fitted to by m metres along x
//   shadowres=f movethreshold=m   ShadowDesc.resolution / moveThreshold for every shadowed light
//   shadowdebug=live|cache   debug: overlay the shadow atlas pages (read back once, after 1 s)
//   timestamps=0, hud=0
//   split=1|depth|show   test: split the main pass on every frame (part A, opaqueColor, part B; ARCHITECTURE §20,
//               Frame slots): 1 alone; depth also makes part A's depth for a part-B reader (tiers with depth of field);
//               show lets the output pass read opaqueColor instead of the scene colour (compare with blend=0)
//   blend=0     test: draw only what part A draws, no glass and no blended item (the frame split=show shows, in one pass)
//   opaquecolor=previous   test: the tier's knobs.opaqueColor set to 'previous' before the scene is built, so its
//               glass draws as the fallback (blended, no refraction), as no tier does yet
//   clear=r,g,b background where nothing is drawn (Scene.clearColor, linear; default 0.012,0.010,0.009)
//   transparent=black|white|checker   a transparent canvas (EngineOptions.transparent) over that page background
//               (checker: 16-pixel squares of white and mid grey); clear= is then unused
// Post chain (Engine.post; each overrides the scene's defaults):
//   post=0            every effect off (tone mapping and dither stay)
//   tonemap=neutral|aces|agx|none   bloom=0..1  bloomradius=0..1   vignette=0..1   grain=0..1   dither=LSB
//   lut=neutral|warm|cool|strip|strippixels   lutstrength=0..1   (a graded strip image through lutFromImage, or its pixels through lutFromStrip)
//   ae=1 ev=stops     auto exposure and its compensation
//   dof=1 focus=m aperture=m maxblur=fraction-of-height
//   dynres=0|1 target=ms   scale=0.25..1 (fixed scale when dynres is off)   sharpen=0..1   ramp=1 (tone map test ramps)
//   layers=N pulse=0  (scene=dynres: blended layers, and whether they come and go)
//   repeat=N          benchmarking: encode the post passes N times per frame (PostSettings.passRepeat);
//                     with ab=passRepeat the GPU span difference / (N − 1) is one execution's cost
//   ab=field,…        measurement: every 120 frames switch these post settings between their
//                     configured value and off (0 / false); `split` among them forces the main pass
//                     split on and off (on first, the A/B of split=1); `ambient` turns ambientpulse on and
//                     off (the A/B of a frame that remakes the ambient cube). stats.abGpu = [on count, off count,
//                     then for on and for off: 5 series of up to 2048 ms each: frame span, bloom,
//                     dof, depth, output pass], skipping the first 20 frames after each switch
// In shot mode the grain pattern is held with the simulation (hold), auto exposure snaps, and
// dynamic resolution stays off unless dynres=1, so screenshots repeat. The orbit camera is not
// attached and not eased there, so cam= gives the same image every run.
// Outside shot mode: drag rotates, right-drag or Shift-drag pans, the wheel zooms towards the cursor;
// one finger rotates, two pinch and pan. The camera eases (damping) and glides after a flick (inertia).
// Exposes globalThis.__zorza = { ready, error, frame, stats } (ARCHITECTURE §7); with dynamic
// resolution on, stats.renderScaleTrace holds the scale every 15 frames.

import {
  createEngine, generateLut, lutFromImage, lutFromStrip, neutralStrip, type Engine, type EngineOptions, type PostSettings, type Scene, type ToneMapper,
} from '../../src/engine.ts';
import type { Tier } from '../../src/render/quality.ts';
import { applyOrbit, attachOrbit, createOrbit, updateOrbit } from '../../src/scene/orbit.ts';
import { buildMaterialsScene } from '../shared/scene-materials.ts';
import { buildStressScene } from '../shared/scene-stress.ts';
import { buildNormalsScene } from '../shared/scene-normals.ts';
import { buildStatic10kScene } from '../shared/scene-static10k.ts';
import { buildInstances100kScene } from '../shared/scene-instances100k.ts';
import { buildPackScene, type PackSceneInfo } from '../shared/scene-pack.ts';
import { buildPostScene } from '../shared/scene-post.ts';
import { buildDynresScene } from '../shared/scene-dynres.ts';
import { buildShadowsScene } from '../shared/scene-shadows.ts';
import { buildSunScene } from '../shared/scene-sun.ts';
import { buildLights500Scene } from '../shared/scene-lights500.ts';
import { buildPlacementScene } from '../shared/scene-placement.ts';
import { buildUnlitScene } from '../shared/scene-unlit.ts';
import { buildMorphScene } from '../shared/scene-morph.ts';
import { buildSpecularScene } from '../shared/scene-specular.ts';
import { buildGlassScene } from '../shared/scene-glass.ts';
import { buildFogScene } from '../shared/scene-fog.ts';
import { buildStretchScene } from '../shared/scene-stretch.ts';
import { buildAdditiveScene } from '../shared/scene-additive.ts';
import { buildUvAnimScene } from '../shared/scene-uvanim.ts';
import { buildParticlesScene } from '../shared/scene-particles.ts';
import { buildSwapScene } from '../shared/scene-swap.ts';
import { buildProceduralScene } from '../shared/scene-procedural.ts';
import { buildPrimitivesScene } from '../shared/scene-primitives.ts';
import { buildWaterScene } from '../shared/scene-water.ts';
import { buildDaylightScene } from '../shared/scene-daylight.ts';
import { buildCompatScene } from '../shared/scene-compat.ts';
import { buildCompatLitScene } from '../shared/scene-compat-lit.ts';
import { buildCompatShadowsScene } from '../shared/scene-compat-shadows.ts';
import { showShadowAtlas } from '../shared/shadow-debug.ts';
import type { DemoScene } from '../shared/content.ts';

interface ZorzaHarness {
  ready: boolean;
  error: string | null;
  frame: number;
  stats: object;
  /** The backend that started and the ones 'auto' passed over (tools/shot.ts records it). */
  backend?: { selected: string; skipped: readonly object[] };
}

const harness: ZorzaHarness = { ready: false, error: null, frame: 0, stats: {} };
(globalThis as unknown as { __zorza: ZorzaHarness }).__zorza = harness;

const params = new URLSearchParams(location.search);
const sceneName = params.get('scene') ?? 'materials';
const tier = (params.get('tier') ?? 'high') as Tier;
const shot = params.get('shot') === '1';
const hold = Number(params.get('hold') ?? 300);
const showHud = params.get('hud') !== '0' && !shot;
const fixedCam = params.get('cam')?.split(',').map(Number) ?? null;
const warmup = Math.max(3, Number(params.get('warmup') ?? 3));
const pageBackgrounds = new Map([['black', '#000'], ['white', '#fff'], ['checker', 'repeating-conic-gradient(#fff 0 25%, #808080 0 50%) 0 0 / 32px 32px']]);
const transparentPage = params.has('transparent') ? pageBackgrounds.get(params.get('transparent')!) : undefined;
if (params.has('transparent') && transparentPage === undefined) throw new Error('transparent= takes black, white or checker');

/** Applies the post URL switches over the scene's defaults. */
async function applyPostParams(engine: Engine): Promise<void> {
  const post: PostSettings = engine.post;
  const num = (key: string): number | null => (params.has(key) ? Number(params.get(key)) : null);
  const flag = (key: string): boolean | null => (params.has(key) ? params.get(key) !== '0' : null);
  if (params.get('post') === '0') {
    post.bloom = 0; post.vignette = 0; post.grain = 0; post.autoExposure = false; post.depthOfField = false;
    post.dynamicResolution = false; post.lutStrength = 0;
  }
  const tm = params.get('tonemap');
  if (tm) post.toneMapper = tm as ToneMapper;
  post.bloom = num('bloom') ?? post.bloom;
  post.bloomRadius = num('bloomradius') ?? post.bloomRadius;
  post.vignette = num('vignette') ?? post.vignette;
  post.grain = num('grain') ?? post.grain;
  post.dither = num('dither') ?? post.dither;
  post.lutStrength = num('lutstrength') ?? post.lutStrength;
  post.autoExposure = flag('ae') ?? post.autoExposure;
  post.exposureCompensation = num('ev') ?? post.exposureCompensation;
  post.depthOfField = flag('dof') ?? post.depthOfField;
  post.focusDistance = num('focus') ?? post.focusDistance;
  post.aperture = num('aperture') ?? post.aperture;
  post.maxBlur = num('maxblur') ?? post.maxBlur;
  post.dynamicResolution = flag('dynres') ?? post.dynamicResolution;
  post.targetGpuMs = num('target') ?? post.targetGpuMs;
  post.renderScale = num('scale') ?? post.renderScale;
  post.sharpen = num('sharpen') ?? post.sharpen;
  post.debugRamp = flag('ramp') ?? post.debugRamp;
  post.passRepeat = num('repeat') ?? post.passRepeat;
  const lut = params.get('lut');
  if (lut === 'warm') {
    // Warm grade: lifted shadows, a slight S-curve and a shift towards amber.
    engine.setColorLut(generateLut(32, c => {
      const s = (x: number): number => x * x * (3 - 2 * x);
      c[0] = 0.02 + 0.98 * (0.7 * c[0] + 0.3 * s(c[0])) * 1.04;
      c[1] = 0.015 + 0.98 * (0.7 * c[1] + 0.3 * s(c[1]));
      c[2] = 0.03 + 0.9 * (0.7 * c[2] + 0.3 * s(c[2]));
    }));
  } else if (lut === 'cool') {
    engine.setColorLut(generateLut(32, c => { const l = 0.3 * c[0] + 0.6 * c[1] + 0.1 * c[2]; c[0] = 0.85 * c[0] + 0.15 * l; c[2] = Math.min(1, c[2] * 1.08 + 0.02); }));
  } else if (lut === 'strip' || lut === 'strippixels') {
    // Teal shadows, orange highlights, graded directly on a neutral 1024×32 strip.
    const strip = neutralStrip(32);
    const p = strip.pixels;
    for (let i = 0; i < p.length; i += 4) {
      const l = (0.3 * p[i] + 0.6 * p[i + 1] + 0.1 * p[i + 2]) / 255;
      p[i] = Math.min(255, p[i] * (0.9 + 0.2 * l) + 6 * l);
      p[i + 1] = Math.min(255, p[i + 1] * (0.97 + 0.04 * l));
      p[i + 2] = Math.min(255, p[i + 2] * (1.1 - 0.25 * l) + 8 * (1 - l));
    }
    // lut=strip goes through an image (lutFromImage), lut=strippixels straight through lutFromStrip.
    if (lut === 'strip') engine.setColorLut(lutFromImage(await createImageBitmap(new ImageData(new Uint8ClampedArray(p), strip.width, strip.height))));
    else engine.setColorLut(lutFromStrip(p, strip.width, strip.height));
  }
}

function fail(message: string): void {
  harness.error = message;
  const el = document.getElementById('error')!;
  el.textContent = message;
  el.style.display = 'block';
  console.error(message);
}

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  if (transparentPage !== undefined) document.documentElement.style.background = document.body.style.background = transparentPage;
  const engine: Engine = await createEngine(canvas, {
    transparent: transparentPage !== undefined,
    backend: (params.get('backend') ?? undefined) as EngineOptions['backend'],
    tier,
    fixedDt: shot ? 1 / 60 : 0,
    timestamps: params.get('timestamps') !== '0',
    onError: fail,
    gpu: { disableFeatures: params.get('disable')?.split(',') ?? [] },
  });
  harness.stats = engine.stats;
  harness.backend = { selected: engine.backend, skipped: engine.skippedBackends };
  const opaqueColor = params.get('opaquecolor');
  if (opaqueColor !== null && opaqueColor !== 'previous') throw new Error('opaquecolor= takes previous');
  // The renderers read the knobs record they were given, and scenes read it when they are built.
  if (opaqueColor === 'previous') (engine.knobs as { opaqueColor: 'exact' | 'previous' }).opaqueColor = 'previous';
  const packInfo: PackSceneInfo = { models: 0, meshes: 0, warnings: [] };
  // A Map, not an object: the name comes from the URL, and an object would also answer to
  // inherited names (scene=constructor would call Object).
  const builders = new Map<string, () => Promise<DemoScene>>([
    ['materials', buildMaterialsScene],
    ['stress', buildStressScene],
    ['compat', () => buildCompatScene(Number(params.get('jointpad') ?? 0), params.get('lines') === '1')],
    ['compat-lit', () => buildCompatLitScene(params.get('only'), params.get('uv1') === '1')],
    ['compat-shadows', () => buildCompatShadowsScene(params.get('only'), Number(params.get('jointpad') ?? 0))],
    ['normals', buildNormalsScene],
    ['static10k', buildStatic10kScene],
    ['instances100k', buildInstances100kScene],
    ['pack', () => { const file = params.get('file'); return buildPackScene(file === null ? null : new URL(file, location.href).href, packInfo, engine.caps); }],
    ['post', buildPostScene],
    ['dynres', () => buildDynresScene(Number(params.get('layers') ?? 24), params.get('pulse') !== '0')],
    ['shadows', buildShadowsScene],
    ['sun', buildSunScene],
    ['lights500', buildLights500Scene],
    ['placement', () => buildPlacementScene(params.get('placed') !== '0', Number(params.get('layers') ?? 0))],
    ['unlit', buildUnlitScene],
    ['morph', buildMorphScene],
    ['specular', buildSpecularScene],
    ['fog', buildFogScene],
    ['stretch', buildStretchScene],
    ['additive', buildAdditiveScene],
    ['uvanim', buildUvAnimScene],
    ['particles', () => buildParticlesScene(params.get('soft') !== '0')],
    ['swap', () => buildSwapScene(params.get('fresh') === '1' ? hold / 60 : null)],
    ['procedural', () => buildProceduralScene(params.get('source') === 'bitmap')],
    ['primitives', buildPrimitivesScene],
    ['water', () => buildWaterScene({
      track: params.get('track') ?? 'moving', static: params.get('static') === '1', tile: params.get('tile') !== '0',
      at: params.has('at') ? Number(params.get('at')) : hold / 60,
    })],
    ['daylight', buildDaylightScene],
    ['glass', () => buildGlassScene(params.get('track') === 'still', Number(params.get('dispersion') ?? 0), params.get('glasssmooth') === '1')],
  ]);
  const build = builders.get(sceneName);
  // A typeof test, not a truthiness test, and every call of `build` below in this function, not in a closure:
  // CodeQL (js/unvalidated-dynamic-method-call) takes only `typeof x === 'function'` as proof that a value looked
  // up by a name from the URL is a function, and only for calls in the same function that the test dominates.
  if (typeof build !== 'function') throw new Error(`unknown scene ${sceneName} (have ${[...builders.keys()].join(', ')})`);
  const demo = await build();
  const cluster = params.get('cluster');
  const lightCulling = cluster === '0' || cluster === 'flat' ? 'flat' : cluster === '1' || cluster === 'clustered' ? 'clustered' : 'auto';
  // Shadow settings applied to every shadowed light (tests of ShadowDesc fields).
  const shadowRes = params.get('shadowres'), moveThreshold = params.get('movethreshold');
  const content = shadowRes === null && moveThreshold === null ? demo.content : {
    ...demo.content,
    lights: demo.content.lights?.map(l => {
      if (!l.castShadows) return l;
      const resolution = shadowRes === null ? l.shadow?.resolution : Number(shadowRes);
      if (l.kind === 'directional') return { ...l, shadow: { ...l.shadow, resolution } };
      return { ...l, shadow: { ...l.shadow, resolution, moveThreshold: moveThreshold === null ? l.shadow?.moveThreshold : Number(moveThreshold) } };
    }),
  };
  // Fog is decided when the scene is built (ARCHITECTURE §17): fog=1 adds it to any scene, fog=0 removes it.
  const fogParam = params.get('fog'), fogColor = params.get('fogcolor')?.split(',').map(Number);
  const fog = fogParam === '0' || (fogParam !== '1' && demo.options.fog === undefined) ? undefined : {
    ...(demo.options.fog ?? { color: [0.35, 0.38, 0.42], density: 0.03 }),
    ...(params.has('fogdensity') ? { density: Number(params.get('fogdensity')) } : {}),
    ...(fogColor && fogColor.length === 3 ? { color: fogColor } : {}),
    ...(params.has('fogspace') ? { space: params.get('fogspace') as 'hdr' | 'srgb' } : {}),
  };
  const listAll = params.get('stretch') === '1' ? { stretch: true } : {};
  const envSource = params.get('envsource');
  if (envSource !== null && envSource !== 'fixture') throw new Error('envsource= takes fixture');
  const environment = envSource === 'fixture'
    ? { environment: await engine.createEnvironment((await import('../environment/fixture.ts')).environmentFixture(false)) } : {};
  const scene: Scene = await engine.createScene(content, { ...demo.options, mergeStatics: params.get('merge') !== '0', lightCulling, fog, ...listAll, ...environment });
  // Shadow switches reach the WebGPU renderer's own records; split switches either renderer's (SceneCore.split).
  const gpuScene = scene.internal.backend === 'webgpu';
  if (gpuScene && params.get('shadowcache') === '0') scene.internal.shadows.cacheEnabled = false;
  if (gpuScene && params.get('cascadesnap') === '0') scene.internal.shadows.snapCascades = false;
  if (gpuScene && params.has('fitoffset')) scene.internal.shadows.fitOffset[0] = Number(params.get('fitoffset'));
  if (params.get('shadows') === '0') demo.content.lights?.forEach((l, i) => scene.setLight(i, { ...l, castShadows: false }));
  const split = params.get('split'), splitRequest = scene.internal.split;
  if (split !== null && split !== '0') {
    splitRequest.force = true;
    splitRequest.depth = split === 'depth';
    splitRequest.show = split === 'show';
  }
  splitRequest.skipBlended = params.get('blend') === '0';
  demo.setup(scene);
  if (params.has('env')) scene.envIntensity = Number(params.get('env'));
  if (params.has('ambient')) scene.ambient.intensity = Number(params.get('ambient'));
  for (const [key, field] of [['ambientsky', scene.ambient.sky], ['ambientground', scene.ambient.ground], ['ambientdir', scene.ambient.direction]] as const) {
    const v = params.get(key)?.split(',').map(Number);
    if (v && v.length === 3) field.set(v);
  }
  const clear = params.get('clear')?.split(',').map(Number);
  if (clear && clear.length === 3 && clear.every(Number.isFinite)) scene.clearColor.set(clear);
  Object.assign(engine.post, demo.post ?? {});
  await applyPostParams(engine);
  // Shot mode repeats exactly: the render scale follows measured GPU time only when asked for
  // (dynres=1), and auto exposure snaps to its target instead of adapting over a frame count
  // that varies from run to run.
  if (shot && params.get('dynres') !== '1') engine.post.dynamicResolution = false;
  if (shot) { engine.post.adaptBrighter = 1e4; engine.post.adaptDarker = 1e4; }
  // ab=fog (with fog): the same scene built again without fog, drawn in turn with the fogged one every 120 frames,
  // so one launch samples the GPU span of both (stats.abGpu: on = with fog). Fog is decided at build, so two scenes.
  const abList = (params.get('ab') ?? '').split(','), abAA = abList.includes('fogaa');
  let plain: { demo: DemoScene; scene: Scene } | null = null;
  if (fog !== undefined && (abAA || abList.includes('fog'))) {
    const d = await build();
    const p = await engine.createScene(d.content, { ...d.options, mergeStatics: params.get('merge') !== '0', lightCulling, fog: abAA ? fog : undefined, ...listAll });
    if (splitRequest !== null) Object.assign(p.internal.split, splitRequest);
    d.setup(p);
    plain = { demo: d, scene: p };
  }
  let curDemo = demo, curScene = scene;
  // Scale history for automation (dynamic resolution): one sample every 15 frames, 60 s.
  const scaleTrace = new Float32Array(240);
  if (engine.post.dynamicResolution) Object.defineProperty(engine.stats, 'renderScaleTrace', { value: scaleTrace, enumerable: true });
  // In-page A/B of post settings (see header): same page, same content, alternating states.
  const abNames = (params.get('ab') ?? '').split(',');
  const abFields = abNames.filter(k => k in engine.post) as (keyof PostSettings)[];
  const abSplit = abNames.includes('split');
  // ambientpulse=1 (and the on phase of ab=ambient): the ambient direction moves by 10⁻⁶ every frame.
  const abAmbient = abNames.includes('ambient');
  let pulse = params.get('ambientpulse') === '1' || abAmbient;
  const pulseBase = scene.ambient.direction[0];
  const post = engine.post as unknown as Record<string, number | boolean | string>;
  const abOn = abFields.map(k => post[k]);
  const AB_MAX = 2048;
  const abGpu = new Float32Array(2 + 2 * 5 * AB_MAX);
  let abSamples = 0;
  if (abFields.length || abSplit || plain || abAmbient) Object.defineProperty(engine.stats, 'abGpu', { value: abGpu, enumerable: true });
  const maxLights = params.get('lights');
  if (maxLights !== null) scene.internal.lights.count = Math.min(scene.internal.lights.count, Number(maxLights));

  const camera = engine.createCamera();
  const orbit = createOrbit(demo.orbit.yaw, demo.orbit.pitch, demo.orbit.distance, { damping: 0.08, inertia: 0.25, zoomToCursor: true });
  orbit.target.set(demo.orbit.target);
  if (fixedCam && fixedCam.length === 6) {
    orbit.yaw = fixedCam[0]; orbit.pitch = fixedCam[1]; orbit.distance = fixedCam[2];
    orbit.target[0] = fixedCam[3]; orbit.target[1] = fixedCam[4]; orbit.target[2] = fixedCam[5];
  }
  if (!shot) attachOrbit(orbit, canvas);
  const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);

  const hud = document.getElementById('hud')!;
  const s = engine.stats;
  const auto = demo.autoCamera === true && !fixedCam;
  const update = (dt: number, time: number): void => {
    const frame = engine.clock.frame;
    if (shot) {
      const f = Math.min(frame, hold);
      engine.post.grainSeed = f;
      if (fixedCam) applyOrbit(orbit, camera); else demo.shotCamera(camera, f);
      curDemo.update(curScene, f / 60, dt);
      if (pulse) curScene.ambient.direction[0] = pulseBase + (frame & 1) * 1e-6;
    } else {
      if (auto) demo.shotCamera(camera, time * 60);
      else { updateOrbit(orbit, dt); applyOrbit(orbit, camera); }
      curDemo.update(curScene, time, dt);
      if (pulse) curScene.ambient.direction[0] = pulseBase + (frame & 1) * 1e-6;
    }
  };
  const after = (): void => {
    harness.frame = engine.clock.frame;
    // Every pipeline and shader module must exist before the first frame (ARCHITECTURE §1).
    if (s.lateCompiles > 0 && !harness.error) fail(`${s.lateCompiles} pipeline(s) or shader module(s) created after the first frame`);
    if (abFields.length || abSplit || plain || abAmbient) {
      const f = engine.clock.frame, on = Math.floor(f / 120) % 2 === 0;
      if (abAmbient) pulse = on;
      if (f % 120 === 0) {
        for (let i = 0; i < abFields.length; i++) post[abFields[i]] = on ? abOn[i] : typeof abOn[i] === 'boolean' ? false : 0;
        if (abSplit && splitRequest !== null) splitRequest.force = on;
        if (plain) {
          curDemo = on ? demo : plain.demo; curScene = on ? scene : plain.scene;
          engine.start(curScene, camera, update, after);
        }
      }
      const k = on ? 0 : 1;
      if (s.gpuSamples !== abSamples && f % 120 >= 20 && f >= 240 && s.gpuMs.total > 0 && abGpu[k] < AB_MAX) {
        const g = s.gpuMs, o = 2 + k * 5 * AB_MAX + abGpu[k];
        abGpu[o] = g.total; abGpu[o + AB_MAX] = g.bloom; abGpu[o + 2 * AB_MAX] = g.dof; abGpu[o + 3 * AB_MAX] = g.depth; abGpu[o + 4 * AB_MAX] = g.output;
        abGpu[k]++;
      }
      abSamples = s.gpuSamples;
    }
    if (engine.clock.frame % 15 === 0) scaleTrace[(engine.clock.frame / 15) % scaleTrace.length] = s.renderScale;
    if (!harness.ready && engine.clock.frame >= warmup) {
      s.readyMs = performance.now();
      harness.ready = true;
    }
    if (showHud && engine.clock.frame % 30 === 0) {
      const m = s.cpuMean;
      hud.textContent = `${sceneName} · ${s.tier} · ${s.width}×${s.height} · msaa ${s.msaa} · ${s.colorFormat}\n`
        + `frame ${s.frameMsP50.toFixed(2)} ms p50 · ${s.frameMsP95.toFixed(2)} p95\n`
        + `cpu ${m.total.toFixed(3)} ms mean (update ${m.update.toFixed(3)} · transforms ${m.transforms.toFixed(3)} · cull ${m.cull.toFixed(3)} · sort ${m.sort.toFixed(3)} · draw list ${m.drawList.toFixed(3)} · encode ${m.encode.toFixed(3)})\n`
        + `gpu ${s.timestampQuery ? `${s.gpuMsMean.toFixed(2)} ms mean · bloom ${s.gpuPassMean.bloom.toFixed(2)} · dof ${s.gpuPassMean.dof.toFixed(2)} · depth ${s.gpuPassMean.depth.toFixed(2)}` : 'n/a'}`
        + `${s.opaqueColor ? ` · split (gap ${s.gpuPassMean.glass.toFixed(2)} ms, opaqueColor ${(s.opaqueColorBytes / 1048576).toFixed(1)} MiB)` : ''}\n`
        + `render ${s.renderWidth}×${s.renderHeight} (${(s.renderScale * 100).toFixed(1)} %, min ${(s.renderScaleMin * 100).toFixed(1)} %, ${s.renderScaleChanges} changes)\n`
        + `draws ${s.drawCalls} (static ${s.staticDraws}/${s.staticDrawsTotal}, dynamic ${s.dynamicDraws}) · chunks ${s.chunksVisible}/${s.chunks} · tris ${(s.triangles / 1000).toFixed(0)}k\n`
        + `dynamic ${s.dynamicVisible}/${s.dynamicInstances} visible · ${s.dynamicMoved} moved · ${(s.uploadBytes / 1024).toFixed(0)} KiB uploaded · gpu errors ${s.gpuErrors}\n`
        + `shadows ${s.shadowViews} views · ${s.shadowViewsUpdated} updated · ${s.shadowStaticRenders} static · ${s.shadowDraws} draws · cache hits ${(s.shadowCacheHitRate * 100).toFixed(1)} % · gpu ${s.gpuPassMean.shadow.toFixed(2)} ms · cpu ${m.shadow.toFixed(3)} ms\n`
        + `lights ${s.lights} · ${s.clustered ? `clustered (${s.clusterEntries} pairs, ${(s.clusterUploadBytes / 1024).toFixed(0)} KiB)` : 'flat'} · cpu ${m.cluster.toFixed(3)} ms`
        + (s.particles.emitters > 0 ? `\nparticles ${s.particles.live} live · ${s.particles.drawn} drawn · ${s.particles.emitters} emitters · ${s.particles.draws} draws · ${s.particles.sorted} sorted · ${(s.particles.uploadBytes / 1024).toFixed(1)} KiB · cpu ${m.particles.toFixed(3)} ms` : '')
        + (sceneName === 'pack' ? `\npack: ${packInfo.models} models, ${packInfo.meshes} meshes${packInfo.warnings.length ? ` · ${packInfo.warnings.length} warnings` : ''}` : '');
    }
  };
  engine.start(scene, camera, update, after);
  const atlasDebug = params.get('shadowdebug');
  if (atlasDebug === 'live' || atlasDebug === 'cache') setTimeout(() => { void showShadowAtlas(scene, atlasDebug); }, 1000);
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
