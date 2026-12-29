// What a live engine gives the advisor: a repeatable run through its trace, and the switches it can change while a
// scene runs. Everything else (shadow schedules, materials, batching, culling, animation) is the application's to
// offer, so those switches say why they are not here.
import { fail } from '../core/assert.ts';
import type { Engine } from '../engine.ts';
import { attach } from './attach.ts';
import { recorded } from './frame-tap.ts';
import { createTrace } from './trace.ts';
import type { AdvisorCounters, AdvisorRun, AdvisorSwitch } from './advisor.ts';

/** Options of `engineRun`. */
export interface EngineRunOptions {
  /** Puts the application back where the track starts: clocks, seeds, camera, animation, temporal history. */
  reset(): void | Promise<void>;
  /** Draws frame `index` of the track through `engine.frame` or `engine.frameViews`. */
  frame(index: number): void;
  /** Recorded frames of a run, from 30. @default 90 */
  frames?: number;
  /** Frames after the reset that are drawn and not counted. @default 30 */
  warmup?: number;
  /** Waits for the next frame. @default requestAnimationFrame */
  next?(): Promise<unknown>;
}

/** Frames drawn after the track so that its last GPU results arrive. */
const SETTLE = 8;
/** Rows the trace holds for each frame of the track: one per view, and per further engine call `frame` makes. */
const ROWS_PER_FRAME = 32;

/**
 * The render scale dynamic resolution was drawing, read once: the runs and trials that follow are compared at it, and
 * their own frames move what `stats` says.
 */
export interface HeldScale {
  scale: number | null;
}

/**
 * Turns dynamic resolution off at the scale it was drawing, or at `scale`, and returns what puts both fields back. Does
 * nothing while it is off.
 */
function hold(engine: Engine, held: HeldScale, scale?: number): () => void {
  const { dynamicResolution, renderScale } = engine.post;
  if (!dynamicResolution) return () => {};
  const at = scale ?? drawnScale(engine, held);
  engine.post.dynamicResolution = false;
  engine.post.renderScale = at;
  return () => {
    engine.post.renderScale = renderScale;
    engine.post.dynamicResolution = dynamicResolution;
  };
}

/** The scale of `held`, read now when it has none; `post.renderScale` before the first frame. */
function drawnScale(engine: Engine, held: HeldScale): number {
  return held.scale ??= scaleNow(engine);
}

/** What the last frame was drawn at. */
function scaleNow(engine: Engine): number {
  const drawn = engine.stats.renderScale;
  return drawn > 0 ? drawn : engine.post.renderScale;
}

const scaleText = (scale: number): number => Math.round(scale * 1000) / 1000;

export async function runEngine(engine: Engine, options: EngineRunOptions, held: HeldScale, signal?: AbortSignal): Promise<AdvisorRun> {
  const frames = options.frames ?? 90, warmup = options.warmup ?? 30;
  if (!Number.isSafeInteger(frames) || frames < 30) fail('engineRun: frames must be a whole number from 30');
  if (!Number.isSafeInteger(warmup) || warmup < 0) fail('engineRun: warmup must be a whole number from 0');
  // A recorder in the control would be timed as part of the game (the advisor itself refuses the overlay).
  if (recorded(engine)) fail('engineRun: detach the frame debugger and the diagnostics first: they would be timed with the frames');
  const next = options.next ?? (() => new Promise(resolve => requestAnimationFrame(resolve)));
  // A controller that moves the scale would answer each trial for itself.
  const notes = engine.post.dynamicResolution
    ? [`dynamic resolution was on: frames were timed with it off, at the render scale ${scaleText(drawnScale(engine, held))} it was drawing`] : [];
  const release = hold(engine, held);
  let attachment: ReturnType<typeof attach> | null = null;
  try {
    await options.reset();
    const total = warmup + frames;
    // One row per view of a frame, so a ring of `total` rows would lose the start of a track drawn with views.
    const trace = createTrace({ capacity: total * ROWS_PER_FRAME + 1, warmup });
    attachment = attach(engine, trace);
    const numbers = new Float64Array(total * 4), stats = engine.stats;
    for (let i = 0; i < total; i++) {
      signal?.throwIfAborted();
      await next();
      options.frame(i);
      numbers[i * 4] = stats.frame;
      numbers[i * 4 + 1] = stats.shadowViewsUpdated;
      numbers[i * 4 + 2] = stats.shadowStaticRenders;
      numbers[i * 4 + 3] = stats.uploadBytes;
    }
    trace.paused = true;
    // A full ring has dropped rows; harmless only while every one it dropped was a warm-up frame's.
    if (trace.length === trace.capacity && !trace.at(0).warmup) {
      fail(`engineRun: the trace lost frames of the track: frame() draws more than ${ROWS_PER_FRAME} views a frame`);
    }
    const counted = { ...trace.counters };
    for (let i = 0; i < SETTLE; i++) {
      signal?.throwIfAborted();
      await next();
      options.frame(total - 1);
    }
    // The settling frames have no rows, so their results are no loss.
    Object.assign(trace.counters, counted);
    const counters: AdvisorCounters[] = [];
    for (let i = warmup; i < total; i++) {
      counters.push({ frame: numbers[i * 4], shadowViewsUpdated: numbers[i * 4 + 1], shadowStaticRenders: numbers[i * 4 + 2], uploadBytes: numbers[i * 4 + 3] });
    }
    return { rows: trace.frames(), counters, meta: { ...trace.meta }, instrumentation: [...trace.instrumentation], notes };
  } finally {
    attachment?.detach();
    release();
  }
}

/** Options of `engineSwitches`. */
export interface EngineSwitchOptions {
  /** The scene that is drawn, for the shadow switch. */
  scene?: import('../engine.ts').Scene;
  /** The render scale the resolution trial multiplies by, 0 to 1. @default 0.7 */
  scaleFactor?: number;
}

const gone = (why: string, id: string, kind: AdvisorSwitch['kind']): AdvisorSwitch => ({
  id, kind, change: 'none', unavailable: () => why, apply: () => fail(`engineSwitches: ${id} is not available`),
});

/** A switch of one field of `engine.post`. */
function post(engine: Engine, id: string, key: 'bloom' | 'depthOfField' | 'autoExposure' | 'taa', value: number | boolean): AdvisorSwitch {
  return {
    id, kind: 'post', change: `engine.post.${key} = ${String(value)}`,
    unavailable: () => (engine.post[key] === value ? `engine.post.${key} is off` : null),
    apply() {
      const before = engine.post[key];
      (engine.post as unknown as Record<string, unknown>)[key] = value;
      return () => { (engine.post as unknown as Record<string, unknown>)[key] = before; };
    },
  };
}

export function createEngineSwitches(engine: Engine, options: EngineSwitchOptions = {}): AdvisorSwitch[] {
  const factor = options.scaleFactor ?? 0.7;
  if (!(factor > 0 && factor < 1)) fail('engineSwitches: scaleFactor must be between 0 and 1');
  const { scene } = options;
  // Which lights cast is kept by the renderer's light list; a Light has no getter for it.
  const casting = () => {
    const list = (scene!.internal as unknown as { lights: { wantsShadow: Uint8Array; shadowView: Int32Array } }).lights;
    return Object.values(scene!.lights).filter(light => list.wantsShadow[light.index] !== 0 && list.shadowView[light.index] >= 0);
  };
  const held: HeldScale = { scale: null };
  // What the game draws now: under dynamic resolution `post.renderScale` is not read at all. Reading holds nothing: a list
  // may be shown long before it is used, and the controller moves meanwhile. The first trial holds the scale.
  const scale = () => Math.min(engine.post.dynamicResolution ? held.scale ?? scaleNow(engine) : engine.post.renderScale, engine.knobs.maxRenderScale);
  const lower = () => Math.max(engine.knobs.minRenderScale, scale() * factor);
  const switches: AdvisorSwitch[] = [
    scene ? {
      id: 'shadows-off', kind: 'shadows', change: 'castShadows: false on every shadowed light (refresh and sampling both go)', target: 'shadow',
      unavailable: () => (casting().length === 0 ? 'no light casts shadows' : null),
      apply() {
        const lights = casting();
        const restore = () => { for (const light of lights) light.set({ castShadows: true }); };
        try {
          for (const light of lights) light.set({ castShadows: false });
        } catch (error) {
          restore();
          throw error;
        }
        return restore;
      },
    } : gone('give engineSwitches the scene to switch its shadows', 'shadows-off', 'shadows'),
    {
      id: 'resolution', kind: 'resolution',
      get change() {
        return engine.post.dynamicResolution
          ? `engine.post.dynamicResolution = false and engine.post.renderScale = ${scaleText(lower())} (${factor} times the ${scaleText(scale())} dynamic resolution was drawing, not below the tier's bound)`
          : `engine.post.renderScale times ${factor}, not below the tier's bound`;
      },
      unavailable: () => (lower() >= scale() ? 'the render scale is at the tier\'s lower bound' : null),
      apply() {
        if (engine.post.dynamicResolution) drawnScale(engine, held);
        const to = lower(), before = engine.post.renderScale;
        if (engine.post.dynamicResolution) return hold(engine, held, to);
        engine.post.renderScale = to;
        return () => { engine.post.renderScale = before; };
      },
    },
    gone('a simpler material needs its own pipeline: build the variant at load and offer a switch for it', 'material', 'material'),
    gone('the engine cannot turn baked or dynamic GI off while a scene runs', 'gi', 'gi'),
    post(engine, 'bloom-off', 'bloom', 0),
    post(engine, 'depth-of-field-off', 'depthOfField', false),
    post(engine, 'auto-exposure-off', 'autoExposure', false),
    post(engine, 'taa-off', 'taa', false),
    gone('merging and instancing are fixed when a scene is created', 'batching', 'batching'),
    gone('the engine has no live culling setting', 'culling', 'culling'),
    gone('clips and their rates belong to the application: offer a switch for them', 'animation', 'animation'),
  ];
  // A controller left on would draw a different scale with and without the change. Each switch is timed and pictured
  // with it off, and so is the original its picture is compared with.
  return switches.map((sw): AdvisorSwitch => {
    if (sw.id !== 'resolution') {
      const apply = sw.apply.bind(sw);
      sw.apply = () => {
        const release = hold(engine, held);
        try {
          const restore = apply() as () => void;
          return () => { restore(); release(); };
        } catch (error) {
          release();
          throw error;
        }
      };
    }
    return Object.defineProperty(sw, 'baseline', {
      enumerable: true, get: () => (engine.post.dynamicResolution ? () => hold(engine, held) : undefined),
    });
  });
}
