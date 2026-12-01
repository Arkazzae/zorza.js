# Animation

Skeletons, clips, layered state graphs, multi-clip playback, morph target weights, two-bone IK, look-at, spring bones, and joint attachments (`zorzajs/anim`).

The animation module runs on the CPU with zero renderer dependencies and writes 3×4 skinning matrices into the scene's joint buffer.

## Core objects

| Object | Created with | Role |
| --- | --- | --- |
| **Skeleton** | `createSkeleton(await pack.skeleton(i))` | Joint names, parent-first hierarchy, inverse bind matrices, rest pose (shared across instances) |
| **Clip** | `createClip(skeleton, data)` | Sampled (`sampled-f32`) or compressed (`reduced-q16`) animation tracks |
| **Graph** | `compileGraph(desc, skeleton, clips)` | Compiled layered state machine and blend trees (shared across instances) |
| **World** | `createAnimWorld(options?)` | Batched evaluator for all animated instances |
| **Instance** | `world.add(skeleton, { graph, sink: scene })` | One animated character: graph state, local pose, model-space matrices, joint buffer slice |

## From pack to animated character

```ts
import { compileGraph, createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';

const model = content.models.get('hero')!;
const skeleton = createSkeleton(await pack.skeleton(model.skeleton));
const clips = await Promise.all(
  model.clips.map(async (i) =>
    createClip(
      skeleton,
      pack.toc.clips[i].encoding === 'reduced-q16'
        ? await pack.reducedClip(i)
        : await pack.clip(i),
    ),
  ),
);

const graph = compileGraph(
  {
    params: { speed: 'float', wave: 'trigger' },
    layers: [
      {
        states: {
          idle: 'idle',
          walk: { motion: 'walk' },
          greet: { motion: 'wave', loop: false },
        },
        transitions: [
          { from: 'idle', to: 'walk', when: ['speed > 0.1'], duration: 0.3, easing: 'smooth' },
          { from: 'walk', to: 'idle', when: ['speed <= 0.1'], duration: 0.3 },
          { from: '*', to: 'greet', trigger: 'wave', duration: 0.2 },
          { from: 'greet', to: 'idle', exitTime: 0.9, duration: 0.4 },
        ],
      },
    ],
    events: [{ clip: 'walk', time: 0.4, name: 'step' }],
  },
  skeleton,
  clips,
);

const world = createAnimWorld();
const hero = world.add(skeleton, { graph, sink: scene });
const body = scene.spawn(model.meshes[0], { jointOffset: hero.jointOffset });
const speedParam = graph.param('speed');
const waveParam = graph.param('wave');
```

Per frame in `update(dt)`:

```ts
world.setParam(hero, speedParam, moving ? 1 : 0);
if (greetPressed) world.trigger(hero, waveParam);
world.setWorldTransform(hero, x, 0, z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2), 1);
scene.setTransform(body, x, 0, z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2), 1);
world.update(dt);
```

`setWorldTransform` supplies the character's world pose for IK, look-at, and spring targets; `scene.setTransform` positions the rendered mesh. Call `world.update(dt)` inside `update` so updated joints upload before the frame renders.

## State graphs, layers, and events

- **`params`:** `'float'`, `'bool'`, or `'trigger'` (or `{ type, value }`). Look up indices once at load via `graph.param(name)`.
- **`layers`:** Layer 0 is the base. Additional layers set `blend: 'override'` (replaces masked joints) or `'additive'` (adds pose deltas against `reference: 'first' | 'rest' | { clip, time }`), with numeric or parameter-driven `weight` and `mask` (`['spine']` or `createMask(skeleton, [...])`).
- **`states`:** Clip name, `{ motion, speed, loop }`, 1D blend tree `{ blend1d: 'speed', points: [{ at, motion }] }`, or weighted blend `{ blend: [{ weight, motion }] }` (children share phase).
- **`transitions`:** `from` (state, list, or `'*'`), `to`, `duration` (default `0.25 s`), `easing` (`'linear'`, `'smooth'`, `'in'`, `'out'`, `'in-out'`), `when` conditions (`'flag'`, `'!flag'`, `'speed > 0.5'`), `trigger`, `exitTime`, `offset`, `interruptible`.
- **`rootMotion`:** `{ joint, axes: 'xz' | 'xyz' }`, read via `world.rootMotionWorld(inst, out)`.
- **Imperative control:** `world.crossfade(inst, layerIdx, stateIdx, seconds, easing?)` and `world.setVisible(inst, false)` (hidden instances keep advancing graph time/events without evaluating poses or skinning).
- **Events:** Read from the preallocated `world.events` queue right after `world.update(dt)`:

```ts
const q = world.events;
for (let i = 0; i < q.count; i++) {
  if (q.kind[i] !== EVENT_CLIP) continue; // also EVENT_STATE_ENTER, EVENT_STATE_EXIT
  const g = world.get(q.instance[i])?.graph?.graph;
  if (g?.eventNames[q.id[i]] === 'step') playFootstep(q.time[i]);
}
```

### Playing multiple clips together (`clipMask`)

When a glTF file stores separate clips per sub-object, layer them using `clipMask(skeleton, clip)` so each override layer only affects joints driven by that clip:

```ts
import { clipMask } from 'zorzajs/anim';

const [first, ...rest] = clips;
const combined = compileGraph(
  {
    layers: [
      { name: first.name, states: { play: first.name } },
      ...rest.map((clip) => ({
        name: clip.name,
        blend: 'override' as const,
        mask: clipMask(skeleton, clip),
        states: { play: clip.name },
      })),
    ],
  },
  skeleton,
  clips,
);
```

## Morph targets

Clips with glTF `weights` channels evaluate into `Pose.w` alongside joint transforms. Bind a morphed scene instance once at load so `world.update(dt)` forwards changed weights automatically:

```ts
const tocModel = pack.toc.models[pack.modelIndex('face')];
const morph = pack.toc.meshes[tocModel.meshes[0]].morph;
if (morph && morph.skeleton >= 0) {
  const skel = createSkeleton(await pack.skeleton(morph.skeleton));
  const morphClips = await Promise.all(
    tocModel.clips
      .filter((i) => pack.toc.clips[i].skeleton === morph.skeleton)
      .map(async (i) => createClip(skel, await pack.clip(i))),
  );
  const g = compileGraph({ layers: [{ states: { play: morphClips[0].name } }] }, skel, morphClips);
  const animInst = world.add(skel, { graph: g, sink: scene });
  const handle = scene.spawn(content.models.get('face')!.meshes[0]); // add jointOffset if also skinned
  world.bindMorph(animInst, handle, morph.firstWeight);
}
```

## Procedural layers: IK, look-at, and spring bones

Added per instance and evaluated in registration order after the graph. All targets are world-space `Float32Array`s mutated in place:

```ts
const arm = world.addTwoBoneIK(hero, { root: 'upper_arm.R', mid: 'forearm.R', end: 'hand.R' });
arm.target.set([tx, ty, tz]);
arm.pole.set([px, py, pz]); // elbow bend direction
arm.weight = 1;

const head = world.addLookAt(hero, {
  chain: [{ joint: 'neck', weight: 1 }, { joint: 'head', weight: 2 }],
  maxYaw: 1.2,
  maxPitch: 0.6,
  smoothing: 8,
});
head.target.set([tx, ty, tz]);

world.addSpringChain(hero, {
  joints: ['ponytail.0', 'ponytail.1', 'ponytail.2'],
  stiffness: 60,
  damping: 4,
  radius: 0.015,
  colliders: [{ joint: 'head', radius: 0.12 }],
});
```

- `addTwoBoneIK`: `root`, `mid`, `end`, `weight` (1), `maxReach` (0.999); runtime `target`, `pole`, `endRotation`, `weight`, `enabled`.
- `addLookAt`: `chain`, `forward` (`+Z`), `up` (`+Y`), `eyeOffset`, `maxYaw` (`70°`), `maxPitch` (`40°`), `smoothing` (`8` 1/s), `weight`, `enabled`.
- `addSpringChain`: `joints`, `tailLength`, `stiffness` (`80`), `damping` (`5`), `gravity` (`[0, -9.81, 0]`), `radius` (`0.02` m), `colliders` (spheres/capsules), `substep` (`1/120`), `maxSubsteps` (`8`), `weight`.

## Attaching to joints and removal

To attach a prop to a joint (sword in hand, lamp on a node-animated wheel), pass `joint: { source: hero, index: handIndex }` to `scene.attach()` ([Attachments](attachments-and-anchors.md#attaching-to-skeleton-joints)).

To remove an animated character, call both `scene.despawn(body)` and `world.remove(hero)` (which frees its joint buffer slice).

## Stats and tuning

- `world.stats` reports `instances`, `evaluated`, `invisible`, `unchanged`, `jointsWritten`, `events`, `eventsDropped`, and per-stage `ms` / 240-frame `mean`.
- `createAnimWorld({ trackChanges: true })` uploads only changed joint ranges; `{ timings: false }` disables `performance.now()` calls (recommended under Node).
- `compressClip()` (`src/anim/compress.ts`) compresses runtime-generated clips into `reduced-q16`.

See `examples/anim/index.html?demo=clips|blend|ik|lookat|springs|crowd`.
