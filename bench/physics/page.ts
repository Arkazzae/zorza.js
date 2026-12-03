// Physics benchmark page: ?engine=engine|rapier|rapier-simd|havok|jolt|cannon&scene=…&settings={json}
// Loads the engine (download + WebAssembly instantiation counted), runs the
// scene with runner.ts and exposes globalThis.__physics = { done, error, result }.
// All times are performance.now(), i.e. ms since navigation start.

import { analyzeScene, runScene, type PhysicsAdapter, type Settings } from './runner.ts';

const MODULES: Record<string, string> = {
  engine: './adapters/engine.js',
  rapier: '../bundles/physics-rapier.js',
  'rapier-simd': '../bundles/physics-rapier-simd.js',
  havok: '../bundles/physics-havok.js',
  jolt: '../bundles/physics-jolt.js',
  cannon: '../bundles/physics-cannon.js',
};

const state = { done: false, error: null as string | null, result: null as unknown };
(globalThis as unknown as { __physics: typeof state }).__physics = state;

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const engine = params.get('engine') ?? 'engine', scene = params.get('scene') ?? 'pile1000';
  const settings = JSON.parse(params.get('settings') ?? '{}') as Settings;
  const seed = Number(params.get('seed') ?? '1');
  const tStart = performance.now();
  const mod = await import(MODULES[engine]) as { createAdapter(): PhysicsAdapter };
  const adapter = mod.createAdapter();
  const tLoaded = performance.now();
  await adapter.init();
  const tInit = performance.now();
  if (params.get('analyze') === '1') {
    state.result = analyzeScene(adapter, scene, settings, seed);
    state.done = true;
    return;
  }
  const r = runScene(adapter, scene, settings, seed);
  state.result = {
    ...r, pageStartMs: tStart, loadMs: tLoaded - tStart, initMs: tInit - tLoaded,
    // From navigation start: page, engine download and instantiation, scene build, first step.
    timeToFirstStepMs: tInit + r.buildMs + r.firstStepMs,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
  };
  state.done = true;
}

main().catch((e: unknown) => { state.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e); state.done = true; });
