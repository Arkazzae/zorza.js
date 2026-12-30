// Browser coverage for release checks. Keep this explicit: documentation wording and feature queries do not select tests.
export type Backend = 'webgpu' | 'webgl2' | 'auto';
type Choice = Backend | 'both';
type Mode = 'opaque' | 'plain' | 'origin';

export interface GpuCase {
  id: string;
  page: string;
  backend: Choice;
  params?: string;
  timeout?: number;
  prepare?: readonly [string, ...string[]];
  smoke?: boolean;
  /** Override the runner's site mode for this fixture. */
  mode?: Mode;
  /** Build the source GI fixtures into an isolated copy of the development site. */
  gi?: boolean;
}

const example = (id: string, backend: Choice, options: Partial<Pick<GpuCase, 'params' | 'timeout' | 'prepare' | 'smoke' | 'mode'>> = {},
  page = id): GpuCase => ({ id, page: `examples/${page}${page.endsWith('.html') ? '' : '/index.html'}`, backend, ...options });

export const GPU_CASES: readonly GpuCase[] = [
  example('2d', 'both', { params: 'fixture=1' }),
  example('2d-check', 'both', { smoke: true }),
  example('2d-shape-check', 'both', { smoke: true }),
  example('2d-target-check', 'both'),
  example('2d-features-check', 'both'),
  example('menu-check', 'both'),
  example('2d-data-check', 'both', { smoke: true }),
  example('2d-hook-check', 'both', { smoke: true }),
  example('2d-image-check', 'both', { smoke: true }),
  example('2d-bloom-check', 'both'),
  example('2d-worlds', 'both'),
  example('physics2d', 'both', { params: 'replay=1' }),
  example('viewer', 'both', { params: 'scene=materials&tier=high&shot=1' }),
  example('startup-probe-check', 'webgpu'),
  example('dof-check', 'webgpu'),
  example('dof-check-gl', 'webgl2'),
  example('exposure-check', 'webgpu'),
  example('compressed-check', 'both', { params: 'backend=webgpu', prepare: ['bench/gen/compressed-check.ts', 'dist/examples/compressed-check'] }),
  ...['astc', 'etc2', 'fallback'].map(name => example('compressed-' + name, 'both', {
    params: name === 'fallback' ? 'fallback=1' : 'family=' + name,
    prepare: ['bench/gen/compressed-check.ts', 'dist/examples/compressed-check'],
  }, 'compressed-check')),
  example('frame-debugger-check', 'both'),
  example('diagnostic-views-check', 'both'),
  example('compress-check', 'both', { params: 'backend=webgpu' }),
  example('compress-astc', 'both', { params: 'family=astc' }, 'compress-check'),
  example('identical-meshes-check', 'both'),
  example('knobs-check', 'both'),
  example('tone-check', 'both'),
  example('material-presets-check', 'both'),
  example('glass-scale-check', 'both'),
  example('pack-in-browser-check', 'auto', { prepare: ['bench/gen/pack-in-browser-check.ts', 'dist/examples/pack-in-browser-check'] }),
  // Pack workers in the default opaque-origin frame (blob: module workers) and in a frame with its own origin.
  // fetch-pack: with an origin the pack reads in the worker; the default opaque frame refuses it, and the page reads it itself.
  example('fetch-pack-check', 'auto', { mode: 'origin', prepare: ['bench/gen/fetch-pack-check.ts', 'dist/examples/fetch-pack-check'], timeout: 120 }),
  example('fetch-pack-check-refused', 'auto', { prepare: ['bench/gen/fetch-pack-check.ts', 'dist/examples/fetch-pack-check'], timeout: 120 }, 'fetch-pack-check'),
  example('pack-worker-check', 'auto', { prepare: ['bench/gen/pack-in-browser-check.ts', 'dist/examples/pack-worker-check'], timeout: 120 }),
  example('pack-worker-check-origin', 'auto', {
    mode: 'origin', prepare: ['bench/gen/pack-in-browser-check.ts', 'dist/examples/pack-worker-check'], timeout: 120,
  }, 'pack-worker-check'),
  example('stream-check', 'both', { params: 'backend=webgpu', prepare: ['bench/gen/stream-check.ts', 'dist/examples/stream-check'] }),
  example('rooms-check', 'both', { params: 'backend=webgpu', prepare: ['bench/gen/rooms-check.ts', 'dist/examples/rooms-check'] }),
  example('stream-nodes-check', 'both', { params: 'backend=webgpu', prepare: ['bench/gen/platformer-door.ts', 'dist/examples/stream-nodes-check'] }),
  example('stream-stretch-check', 'both', { params: 'backend=webgpu', prepare: ['bench/gen/stream-stretch-check.ts', 'dist/examples/stream-stretch-check'] }),
  example('platformer-room', 'both', { params: 'backend=webgpu', prepare: ['bench/gen/platformer-door.ts', 'dist/examples/platformer-room'] }),
  example('edit-budget', 'both', { params: 'statics=6000' }),
  example('edit-check', 'both'),
  example('hook-check', 'auto'),
  example('hook-render-check', 'both'),
  example('stretch-hook-check', 'both'),
  example('instance-stretch-check', 'both'),
  example('mirror-static-check', 'both'),
  example('parallax-check', 'both'),
  example('tessellation-check', 'both'),
  example('terrain-check', 'both'),
  example('analyze-scene-check', 'both', { timeout: 240 }),
  example('analyze-scene-no-timestamps', 'both', { params: 'timers=0', timeout: 240 }, 'analyze-scene-check'),
  example('profiler-check', 'both'),
  // The checks only: the collection overhead the page can measure is a figure, not a pass condition.
  example('devtools-check', 'both', { params: 'overhead=0' }, 'profiler-check/devtools.html'),
  example('shader-replay', 'both', {}, 'devtools-check'),
  example('profiler-no-timestamps', 'webgpu', { params: 'timers=0' }, 'profiler-check'),
  example('clock-check', 'both', { params: 'verify=1' }),
  example('hook-first-frame', 'auto'),
  example('line-hook-check', 'both'),
  example('material-shader-check', 'both'),
  example('sdr-check', 'webgl2'),
  example('blend-order-check', 'both'),
  example('clearcoat-check', 'both'),
  example('material-states-check', 'both'),
  example('bump-check', 'both'),
  example('coverage-check', 'both'),
  example('depth-bias-check', 'both'),
  example('clip-hook-check', 'both'),
  example('render-states-check', 'both'),
  example('wireframe-check', 'both'),
  example('lobes-check', 'both'),
  example('refraction-check', 'both'),
  example('cutoff-fade-check', 'both'),
  example('shadow-cache-check', 'both'),
  example('shadow-casters-check', 'both'),
  example('hook-shadow-check', 'both'),
  example('thin-shadow-check', 'both'),
  example('shadow-director-check', 'both'),
  example('edit-sources-check', 'both'),
  example('scene-depth-check', 'both'),
  example('soft-particles-check', 'both'),
  example('hook-shared-check', 'both'),
  example('shadow-slots-check', 'both'),
  example('add-volume-check', 'both'),
  example('volume-hook-check', 'both'),
  example('before-volumes-check', 'both'),
  example('history-check', 'both', { timeout: 240 }),
  example('volume-ambient-check', 'both'),
  example('probe-boxes-check', 'both'),
  example('reflection-probes-check', 'both'),
  // Every optional feature in four pairs; all pairs are the page's ?part=k/n.
  example('compose-check', 'both', { params: 'quick=1', timeout: 260 }),
  example('volume-light-check', 'both'),
  example('volume-shadow-check', 'both'),
  example('weather-check', 'both'),
  example('water-check', 'both'),
  example('route-finding-check', 'both'),
  example('exr-environment-check', 'both'),
  example('text-3d-check', 'both'),
  example('confluence-check', 'both'),
  example('flight-temporal', 'both', { params: 'native=1&width=1920', timeout: 120 }, 'flight-check'),
  example('flight-quality', 'both', { params: 'quality=1', timeout: 120 }, 'flight-check'),
  example('flight-panel', 'both', { params: 'panel=1', timeout: 120 }, 'flight-trail-check'),
  example('light-hook-check', 'both'),
  example('cluster-lamps-check', 'both'),
  example('static-centre-check', 'both'),
  example('position-step-check', 'both'),
  example('light-identity-check', 'both'),
  example('attribute-format-check', 'both'),
  example('texture-size-check', 'both'),
  example('surface-output-check', 'both'),
  example('lights-check', 'both', { timeout: 240 }),
  example('screen-hook-check', 'both'),
  example('screen-stack-check', 'both'),
  example('background-check', 'both'),
  example('cube-capture-check', 'both'),
  example('stereo-check', 'both'),
  example('pass-chain-check', 'both'),
  example('pass-feedback-check', 'both'),
  example('compute-volume-check', 'both'),
  example('video-texture-check', 'both'),
  example('readback-check', 'both'),
  example('typed-texture-check', 'both'),
  example('occlusion-check', 'both', { timeout: 240 }),
  example('decals-check', 'both'),
  example('first-person-check', 'both', { timeout: 240 }),
  example('upscale-check', 'both', { timeout: 480 }),
  example('view-mask-check', 'both'),
  example('view-clip-check', 'both'),
  example('view-values-check', 'both'),
  example('view-timing-check', 'both'),
  example('views-check', 'both'),
  example('views-particles-check', 'both', { timeout: 240 }),
  example('particle-lights-check', 'both'),
  example('material-edit-check', 'both'),
  example('shared-geometry-check', 'both'),
  example('snapshot-check', 'both'),
  example('compute-check', 'both'),
  example('anim-throttle-check', 'both'),
  example('marching-cubes-check', 'both'),
  example('culling-check', 'both'),
  example('guides-check', 'both'),
  example('gizmo-check', 'both'),
  example('outline-check', 'both', { timeout: 240 }),
  example('cloth-check', 'both'),
  example('cloth-folds-check', 'both'),
  example('antialias-check', 'both'),
  example('effects-start-check', 'webgpu'),
  example('css3d-check', 'both'),
  example('asset-tracks-check', 'both'),
  example('safe-area-check', 'both', { smoke: true }),
  example('canvas-size-check', 'both'),
  example('labels-check', 'both'),
  example('direct-check', 'webgpu'),
  example('dither-check', 'webgpu'),
  example('impostor-check', 'webgpu'),
  example('impostor-draw-check', 'both'),
  example('taa-check', 'both'),
  example('ssr-check', 'both'),
  example('screen-effects-check', 'both'),
  example('post-check', 'auto'),
  example('volume-check', 'both', { smoke: true }),
  example('weather-map', 'both'),
  example('environment', 'both', { params: 'tier=high&rotation=0.75' }),
  example('anim', 'auto', { params: 'demo=blend&shot=1' }),
  example('audio', 'auto'),
  example('sound-rooms-check', 'auto'),
  example('listeners-check', 'auto'),
  example('input', 'auto', { params: 'script=1' }),
  example('lifecycle', 'auto', { params: 'mode=demo', timeout: 300 }),
  example('lifecycle-teardown', 'both', { params: 'mode=teardown', timeout: 300 }, 'lifecycle'),
  example('2d-target-loss', 'both', { params: 'loss=1' }, '2d-target-check'),
  example('2d-target-churn', 'both', { params: 'churn=1' }, '2d-target-check'),
  example('2d-target-layers', 'both', { params: 'layers=1' }, '2d-target-check'),
  example('2d-hook-disabled', 'both', { params: 'disabled=1' }, '2d-hook-check'),
  example('2d-bloom-sdr', 'webgl2', { params: 'sdr=1' }, '2d-bloom-check'),
  example('2d-worlds-seams', 'both', { params: 'fixture=1' }, '2d-worlds'),
  example('2d-worlds-sandbox', 'both', { params: 'exercise=1' }, '2d-worlds'),
  example('2d-worlds-artillery', 'both', { params: 'world=artillery&exercise=1' }, '2d-worlds'),
  example('weather-map-exercise', 'both', { params: 'exercise=1' }, 'weather-map'),
  example('weather-map-orthographic', 'both', { params: 'exercise=1&projection=orthographic' }, 'weather-map'),
  ...['shadow', 'locals', 'glass', 'fade', 'thin', 'churn', 'taa'].map(flag =>
    example(`volume-${flag}`, 'both', { params: `${flag}=1` }, 'volume-check')),
  example('volume-sdr', 'webgl2', { params: 'sdr=1' }, 'volume-check'),
  example('gi-worker-check', 'both', { mode: 'origin' }),
  example('gpu-rays-check', 'both', { mode: 'origin', timeout: 300 }),
  example('bvh-heat-check', 'webgpu'),
  example('gi-path-check', 'both', { mode: 'origin', timeout: 300 }),
  example('gi-bake-check', 'both', { mode: 'origin', timeout: 300 }),
  example('gi-probe-check', 'both', { mode: 'origin', timeout: 400 }),
  example('authored-scene-check', 'both', { mode: 'origin' }),
  example('door-check', 'both', { timeout: 300 }),
  example('door-check-plain', 'both', { params: 'features=off' }, 'door-check'),
  example('two-rooms-check', 'both', { mode: 'plain' }),
  example('additions-check', 'both'),
  example('variants-check', 'both'),
  example('cluster-gi-check', 'both'),
  example('cluster-motion-check', 'both', { timeout: 120 }),
  example('cluster-stream-check', 'both'),
  example('shadow-lod-check', 'both'),
  example('stretch-glass-check', 'both'),
  { id: 'gi-room', page: 'bench/gi/index.html', backend: 'both', params: 'mode=gi', gi: true },
  { id: 'gi-receiver', page: 'bench/gi/receiver/index.html', backend: 'both', gi: true, smoke: true },
  { id: 'gi-crossing', page: 'bench/gi/crossing/index.html', backend: 'both', gi: true },
  { id: 'gi-response', page: 'bench/gi/response/index.html', backend: 'both', gi: true },
  { id: 'gi-receiver-limited', page: 'bench/gi/receiver/index.html', backend: 'webgl2', params: 'limited=1', gi: true },
];

/** Cases a device profile (device-profiles.ts) cannot pass because the page asks for what it lacks: id to reason. */
export const PROFILE_SKIPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {};

export interface PlannedRun {
  id: string;
  page: string;
  backend: Backend;
  params: string;
  timeout: number;
  prepare?: GpuCase['prepare'];
  mode?: Mode;
  gi?: boolean;
}

export function planGpuPass(only?: readonly string[], smoke = false): PlannedRun[] {
  // A case id takes precedence over a different page with that directory name. A page selected
  // by its own name still includes all its variants, even when one variant has the same id.
  const selectedPages = new Set<string>();
  for (const name of only ?? []) {
    const page = `examples/${name}/index.html`;
    const exact = GPU_CASES.find(entry => entry.id === name);
    if (!exact && !GPU_CASES.some(entry => entry.page === page)) throw new Error(`Unknown GPU case ${name}`);
    if (!exact || exact.page === page) selectedPages.add(page);
  }
  const plan = GPU_CASES.filter(entry => (!smoke || entry.smoke) && (!only || only.includes(entry.id) || selectedPages.has(entry.page)))
    .flatMap(({ id, page, backend, params, timeout = 180, prepare, gi, mode }) =>
      (backend === 'both' ? ['webgpu', 'webgl2'] as const : [backend]).map(backend => {
        const query = new URLSearchParams(params);
        if (backend !== 'auto') query.set('backend', backend);
        return { id, page, backend, params: query.toString(), timeout, prepare, gi, mode };
      }));
  if (!plan.length) throw new Error('No GPU cases match the requested selection');
  return plan;
}
