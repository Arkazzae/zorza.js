// The shader inspector (docs/reference/api/devtools.md#shader-inspector): every shader module, pipeline and program the
// engine asks for, when it was built and first used, and which declared material explains each forward variant. While it
// runs, the pipeline cache (gpu/pipeline-cache.ts) and startProgram (gpu/gl.ts) report to it, and the set-pipeline and
// use-program calls of the browser's prototypes are wrapped. Stopped, or never started, the engine runs its own code.
import { fail } from '../core/assert.ts';
import { watchPrograms, type StartedProgram } from '../gpu/gl.ts';
import { watchCompiles } from '../gpu/pipeline-cache.ts';
import type { Engine } from '../engine.ts';
import type { FogSpace } from '../render/fog.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';
import { wrapMethod } from './wrap.ts';
import { differences, webgl2Traits, webgpuTraits, type DeclaredMaterial, type VariantTraits } from './shader-features.ts';

/** The materials a load asks for: what `createScene` takes, and its fog. */
export interface ShaderDeclaration {
  readonly materials?: readonly MaterialDesc[] | Readonly<Record<string, MaterialDesc>>;
  /** `SceneOptions.fog`'s colour space, `null` for a scene without fog; leave out when unknown. */
  readonly fog?: FogSpace | null;
}

/** One shader module, pipeline or program. Times are milliseconds on the inspector's clock. */
export interface ShaderEvent {
  readonly backend: 'webgpu' | 'webgl2';
  readonly kind: 'module' | 'pipeline' | 'program';
  /** The engine's cache key or program label. */
  readonly key: string;
  readonly requestedMs: number;
  /** When its compilation report, pipeline or link check settled; `null` while it has not. */
  builtMs: number | null;
  /** Request to completion. Builds overlap, so these do not add up to the load's time. */
  buildMs: number | null;
  failed: boolean;
  /**
   * WebGPU: made after the first frame outside a scene build, as `stats.lateCompiles` counts it. WebGL 2: started
   * inside a frame; `null` without an attached engine.
   */
  readonly late: boolean | null;
  /** `null` without a way to tell (WebGL 2 without an attached engine). */
  readonly afterFirstFrame: boolean | null;
  /** Names of the `load` calls that were running. */
  readonly loads: readonly string[];
  readonly traits: VariantTraits;
  /**
   * The first draw with it inside a frame of the attached engine: the frame, counted from 1, and whether the draw came
   * from a render bundle the frame executed. `null`: no frame drew with it.
   */
  firstUse: { readonly frame: number; readonly bundle: boolean } | null;
  /** A draw used it outside a frame: during a load, such as a mipmap or an environment bake, or with no engine attached. */
  usedAtLoad: boolean;
}

/** A forward variant with the materials that explain it. */
export interface ShaderVariant {
  readonly event: ShaderEvent;
  /** `declaration/material` of every declared material that asks for it. */
  readonly materials: readonly string[];
  /** When none does: the closest declared material and how the variant differs from it. */
  readonly nearest: { readonly material: string; readonly differences: readonly string[] } | null;
}

/** A variant that should not be there. */
export interface UnexpectedVariant extends ShaderVariant {
  readonly reason: 'late' | 'not-declared' | 'not-expected';
}

/** The inspector's findings. */
export interface ShaderReport {
  readonly events: readonly ShaderEvent[];
  /** Pipelines and programs with their materials. */
  readonly variants: readonly ShaderVariant[];
  /** Keys of the pipelines and programs, sorted: the `expected` list of a later run. */
  readonly keys: readonly string[];
  readonly late: readonly ShaderVariant[];
  readonly unexpected: readonly UnexpectedVariant[];
  /** Pipelines and programs no draw used, in a frame or a load (`firstUse` null, `usedAtLoad` false). */
  readonly unused: readonly ShaderVariant[];
  /**
   * The pipelines and programs requested before the first frame, and the time at least one of them was building.
   * Builds overlap, so `ms` is not the sum of theirs. Without an attached engine, every one counts.
   */
  readonly loadBuilds: { readonly count: number; readonly ms: number };
  /** `declaration/material` of declared materials that no variant answers: unused by every mesh, or not prepared. */
  readonly unprepared: readonly string[];
  /** `stats.lateCompiles` of the attached engine, else `null`. */
  readonly engineLateCompiles: number | null;
  /**
   * The startup rule (ARCHITECTURE.md, section 1): everything is compiled during a load, before the first frame.
   * `incomplete` when the inspector could not see it all, and never a pass.
   */
  readonly coverage: { readonly status: 'pass' | 'fail' | 'incomplete'; readonly reasons: readonly string[] };
}

/** A running shader inspector. */
export interface ShaderInspector {
  /** Counts `engine`'s frames, which tells late from load on WebGL 2 and dates first uses. */
  attach(engine: Engine): void;
  /** Adds materials that variants may come from. A repeated name replaces the earlier declaration. */
  declare(name: string, declaration: ShaderDeclaration): void;
  /** `declare`, then `run` with what it compiles marked as `name`'s. */
  load<T>(name: string, declaration: ShaderDeclaration, run: () => Promise<T>): Promise<T>;
  report(options?: { readonly expected?: readonly string[] }): ShaderReport;
  /** Takes the watches and wrappers out. The report stays readable. A second call does nothing. */
  stop(): void;
}

type Method = (this: object, ...args: unknown[]) => unknown;
let running = false;

/** Start before `createEngine`, or the engine's own pipelines are missed and the coverage is incomplete. */
export function inspectShaders(options: { readonly clock?: () => number } = {}): ShaderInspector {
  if (running) fail('inspectShaders: an inspector is already running');
  running = true;
  const clock = options.clock ?? (() => performance.now());
  const events: ShaderEvent[] = [];
  const declarations = new Map<string, DeclaredMaterial[]>();
  const loads: string[] = [];
  const restore: (() => void)[] = [];
  const pipelines = new Map<string, ShaderEvent>();
  const programs = new WeakMap<object, ShaderEvent>();
  const started = new WeakMap<StartedProgram, ShaderEvent>();
  let engine: Engine | null = null;
  let frames = 0, inFrame = false, firstFrameMs: number | null = null, stopped = false;

  const add = (backend: ShaderEvent['backend'], kind: ShaderEvent['kind'], key: string, late: boolean | null, after: boolean | null): ShaderEvent => {
    const event: ShaderEvent = {
      backend, kind, key, requestedMs: clock(), builtMs: null, buildMs: null, failed: false, late, afterFirstFrame: after,
      loads: [...loads], traits: kind === 'module' ? webgpuTraits(`module.${key}`) : backend === 'webgpu' ? webgpuTraits(key) : webgl2Traits(key),
      firstUse: null, usedAtLoad: false,
    };
    events.push(event);
    return event;
  };
  const built = (event: ShaderEvent, failed: boolean): void => {
    event.builtMs = clock();
    event.buildMs = event.builtMs - event.requestedMs;
    event.failed = failed;
  };
  const used = (event: ShaderEvent, bundle: boolean): void => {
    if (!inFrame) event.usedAtLoad = true;
    else event.firstUse ??= { frame: frames, bundle };
  };

  watchCompiles((cache, key, settled, module) => {
    const event = add('webgpu', module ? 'module' : 'pipeline', key, cache.frozen && cache.loading === 0, cache.frozen);
    if (!module) pipelines.set(key, event);
    settled.then(() => built(event, false), () => built(event, true));
  });
  const unwatchPrograms = watchPrograms((_gl, program, done) => {
    if (done) {
      const event = started.get(program);
      if (event) built(event, false);
      return;
    }
    const known = engine !== null;
    const event = add('webgl2', 'program', program.label, known ? inFrame : null, known ? frames > 0 : null);
    started.set(program, event);
    programs.set(program.program, event);
  });

  const wrap = (owner: object | undefined, name: string, make: (original: Method) => Method): void => {
    if (!owner) return;
    if (typeof (owner as Record<string, unknown>)[name] !== 'function') return;
    // Shared with the frame recorders, so that either tool can stop first (wrap.ts).
    restore.push(wrapMethod(owner, name, make as Parameters<typeof wrapMethod>[2]));
  };
  const globals = globalThis as unknown as Record<string, { prototype: object } | undefined>;
  // What is set on each encoder or context. Setting is no use: a pass or a context may never draw with it.
  const current = new WeakMap<object, ShaderEvent>();
  const set = (on: object, event: ShaderEvent | undefined): void => {
    if (event) current.set(on, event);
    else current.delete(on);
  };
  /** Wraps the draw methods of `proto`: `drew` hears what was set on the object that drew. */
  const draws = (proto: object | undefined, names: readonly string[], drew: (on: object, event: ShaderEvent) => void): void => {
    for (const name of names) {
      wrap(proto, name, original => function (...args) {
        const event = current.get(this);
        if (event) drew(this, event);
        return original.apply(this, args);
      });
    }
  };
  const setPipeline = (proto: object | undefined): void => {
    wrap(proto, 'setPipeline', original => function (...args) {
      set(this, pipelines.get((args[0] as { label: string }).label));
      return original.apply(this, args);
    });
  };
  const PIPELINE_DRAWS = ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'];
  const pass = globals.GPURenderPassEncoder?.prototype, bundleEncoder = globals.GPURenderBundleEncoder?.prototype;
  setPipeline(pass);
  setPipeline(bundleEncoder);
  draws(pass, PIPELINE_DRAWS, (_on, event) => used(event, false));
  // A bundle's draws are only recorded. They count when a pass executes the bundle.
  const recording = new WeakMap<object, Set<ShaderEvent>>(), bundles = new WeakMap<object, ReadonlySet<ShaderEvent>>();
  draws(bundleEncoder, PIPELINE_DRAWS, (on, event) => {
    let found = recording.get(on);
    if (!found) recording.set(on, found = new Set());
    found.add(event);
  });
  wrap(bundleEncoder, 'finish', original => function (...args) {
    const bundle = original.apply(this, args);
    const found = recording.get(this);
    if (found) bundles.set(bundle as object, found);
    return bundle;
  });
  wrap(pass, 'executeBundles', original => function (...args) {
    const list = [...args[0] as Iterable<object>];
    for (const bundle of list) for (const event of bundles.get(bundle) ?? []) used(event, true);
    // executeBundles leaves the pass with nothing set.
    current.delete(this);
    return original.call(this, list);
  });
  const context = globals.WebGL2RenderingContext?.prototype;
  wrap(context, 'useProgram', original => function (...args) {
    set(this, args[0] ? programs.get(args[0] as object) : undefined);
    return original.apply(this, args);
  });
  draws(context, ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced', 'drawRangeElements'],
    (_on, event) => used(event, false));

  const enter = (): void => {
    frames++;
    inFrame = true;
    firstFrameMs ??= clock();
  };
  const framed = (original: Method): Method => function (...args) {
    enter();
    try { return original.apply(this, args); } finally { inFrame = false; }
  };

  const declare = (name: string, declaration: ShaderDeclaration): void => {
    if (typeof name !== 'string' || name === '') fail('shader inspector: a declaration needs a name');
    const list = declaration.materials ?? [];
    const entries: [string, MaterialDesc][] = Array.isArray(list)
      ? (list as readonly MaterialDesc[]).map((m, i) => [m.name ?? String(i), m]) : Object.entries(list);
    declarations.set(name, entries.map(([material, desc]) => ({ name: material, declaration: name, desc, fog: declaration.fog })));
  };

  const id = (m: DeclaredMaterial): string => `${m.declaration}/${m.name}`;
  const trace = (event: ShaderEvent, materials: readonly DeclaredMaterial[]): ShaderVariant => {
    if (event.traits.word === null || materials.length === 0) return { event, materials: [], nearest: null };
    const matching: string[] = [];
    let nearest: ShaderVariant['nearest'] = null;
    for (const material of materials) {
      const found = differences(event.traits, material);
      if (found.length === 0) matching.push(id(material));
      else if (nearest === null || found.length < nearest.differences.length) nearest = { material: id(material), differences: found };
    }
    return { event, materials: matching, nearest: matching.length ? null : nearest };
  };

  return {
    attach(next) {
      if (engine !== null) fail('shader inspector: an engine is already attached');
      if (next.destroyed) fail('shader inspector: the engine was destroyed');
      engine = next;
      wrap(next, 'frame', framed);
      wrap(next, 'frameViews', framed);
      // The loop draws between its update and after callbacks. It skips `after` when the update destroys the scene or
      // stops the loop, so the frame also ends when the animation callback has returned.
      const leave = (): void => { inFrame = false; };
      wrap(next, 'start', original => function (scene, camera, update, after) {
        return original.call(this, scene, camera, (dt: number, time: number) => {
          enter();
          queueMicrotask(leave);
          (update as ((dt: number, time: number) => void) | undefined)?.(dt, time);
        }, () => {
          inFrame = false;
          (after as (() => void) | undefined)?.();
        });
      });
    },
    declare,
    async load(name, declaration, run) {
      declare(name, declaration);
      loads.push(name);
      try { return await run(); } finally { loads.splice(loads.indexOf(name), 1); }
    },
    report(reportOptions = {}) {
      const materials = [...declarations.values()].flat();
      const variants = events.filter(e => e.kind !== 'module').map(e => trace(e, materials));
      const late = variants.filter(v => v.event.late === true);
      const expected = reportOptions.expected ? new Set(reportOptions.expected) : null;
      const unexpected: UnexpectedVariant[] = [];
      for (const v of variants) {
        const reason = v.event.late === true ? 'late'
          : expected !== null && !expected.has(v.event.key) ? 'not-expected'
            : materials.length > 0 && v.event.traits.category === 'forward' && v.materials.length === 0 ? 'not-declared' : null;
        if (reason !== null) unexpected.push({ ...v, reason });
      }
      const answered = new Set(variants.flatMap(v => v.materials));

      const fails: string[] = [], gaps: string[] = [];
      const lateModules = events.filter(e => e.kind === 'module' && e.late === true).length;
      if (late.length + lateModules > 0) fails.push(`${late.length + lateModules} late compiles`);
      const stats = engine !== null && !engine.destroyed ? engine.stats : null;
      if (stats && stats.lateCompiles > 0 && late.length + lateModules === 0) {
        fails.push(`the engine counts ${stats.lateCompiles} late compiles the inspector did not see`);
      }
      const broken = events.filter(e => e.failed).length;
      if (broken > 0) fails.push(`${broken} builds failed`);
      if (engine === null) gaps.push('no engine attached, so no frame was seen');
      else if (frames === 0) gaps.push('no frame was drawn');
      else {
        // A declared load that asked before the first frame has to be built by it. Effects the engine compiles in
        // the background on its own are not part of a load and are left out.
        const unready = events.filter(e => e.loads.length > 0 && e.requestedMs <= firstFrameMs!
          && (e.builtMs === null || e.builtMs > firstFrameMs!)).length;
        if (unready > 0) fails.push(`${unready} builds of a load were still running at the first frame`);
      }
      const seen = events.filter(e => e.kind !== 'module').length;
      if (stats && stats.pipelines > seen) {
        gaps.push(`the engine reports ${stats.pipelines} pipelines, the inspector saw ${seen}: start it before createEngine`);
      }
      if (events.length === 0) gaps.push('nothing was compiled while the inspector ran');
      const status = fails.length > 0 ? 'fail' : gaps.length > 0 ? 'incomplete' : 'pass';
      const startup = events.filter(e => e.kind !== 'module' && (firstFrameMs === null || e.requestedMs <= firstFrameMs));
      // The union of the builds' intervals; they come in request order.
      let ms = 0, until = -Infinity;
      for (const e of startup) {
        const end = e.builtMs ?? e.requestedMs;
        if (end <= until) continue;
        ms += end - Math.max(e.requestedMs, until);
        until = end;
      }
      return {
        unused: variants.filter(v => v.event.firstUse === null && !v.event.usedAtLoad),
        loadBuilds: { count: startup.length, ms },
        events: [...events], variants, keys: variants.map(v => v.event.key).sort(), late, unexpected,
        unprepared: materials.map(id).filter(m => !answered.has(m)),
        engineLateCompiles: stats?.lateCompiles ?? null,
        coverage: { status, reasons: [...fails, ...gaps] },
      };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      running = false;
      watchCompiles(undefined);
      unwatchPrograms();
      for (const undo of restore.reverse()) undo();
    },
  };
}
